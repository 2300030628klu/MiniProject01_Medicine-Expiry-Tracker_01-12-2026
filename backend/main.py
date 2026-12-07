import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import BackgroundTasks, FastAPI, File, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from config import Settings, get_settings
from models import (
    AlertResponse,
    AlertsSummaryResponse,
    DailyCheckResponse,
    ExpiryStatusType,
    MedicineCreate,
    MedicineRecord,
    PatientSafetyRequest,
    PatientSafetyResponse,
    RoleType,
    ScanResponse,
    SendSupplierEmailRequest,
    SendSupplierEmailResponse,
    ShopkeeperFefoPlanResponse,
)
from services.ai_assistant import (
    analyze_patient_safety_and_dosage,
    generate_shopkeeper_fefo_plan,
)
from services.alerts import dispatch_medicine_alert, send_custom_email
from services.database import MedicineRepository
from services.gemini_vision import scan_medicine_image
from services.scheduler import (
    create_daily_scheduler,
    run_critical_expiry_check,
    run_daily_expiry_check,
    run_reminder_expiry_check,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)
logger = logging.getLogger("medtrack.api")


def create_app(custom_settings: Optional[Settings] = None) -> FastAPI:
    settings = custom_settings or get_settings()
    repo = MedicineRepository(settings)
    scheduler = create_daily_scheduler(repo, settings) if settings.enable_scheduler else None

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if scheduler is not None:
            scheduler.start()
            logger.info(
                "Daily alert scheduler started (runs daily at %02d:%02d).",
                settings.alert_cron_hour,
                settings.alert_cron_minute,
            )
        try:
            yield
        finally:
            if scheduler is not None and scheduler.running:
                scheduler.shutdown(wait=False)
                logger.info("Daily alert scheduler stopped.")

    app = FastAPI(
        title="MedTrack AI API",
        description="Tier 2 REST API & Gemini Vision AI Engine for Medical Expiry & Manufacturing Code Tracking",
        version="1.0.0",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # Expose internals for diagnostics & testing
    app.state.settings = settings
    app.state.repo = repo
    app.state.scheduler = scheduler

    @app.get("/api/health")
    def health_check():
        live_settings = custom_settings or get_settings()
        next_run = None
        if scheduler is not None:
            job = scheduler.get_job("medtrack_daily_expiry_alerts")
            if job and job.next_run_time:
                next_run = job.next_run_time.isoformat()

        return {
            "status": "ok",
            "service": "MedTrack AI API",
            "database_mode": repo.mode,
            "integrations": {
                "gemini_vision": live_settings.has_gemini,
                "supabase_postgres": live_settings.has_supabase,
                "brevo_http_email": live_settings.has_brevo,
                "gmail_smtp": live_settings.has_gmail,
                "twilio_messaging": live_settings.has_twilio,
            },
            "sender_email": live_settings.effective_brevo_sender or live_settings.gmail_address or "",
            "expiry_warning_days": live_settings.expiry_warning_days,
            "scheduler": {
                "enabled": scheduler is not None,
                "schedule": f"{live_settings.alert_cron_hour:02d}:{live_settings.alert_cron_minute:02d} daily",
                "next_run_time": next_run,
            },
        }

    @app.post("/api/scan", response_model=ScanResponse)
    async def scan_tablet_packet(file: UploadFile = File(...)):
        """Accepts a camera capture or uploaded image and extracts medicine details via Gemini Vision AI."""
        image_bytes = await file.read()
        if not image_bytes:
            raise HTTPException(status_code=400, detail="Uploaded image file is empty.")
        if len(image_bytes) > 12 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="Image exceeds 12 MB size limit.")
        return scan_medicine_image(image_bytes, settings)

    @app.get("/api/records", response_model=list[MedicineRecord])
    def list_records(
        role: Optional[RoleType] = Query(default=None, description="Filter by 'shopkeeper' or 'patient'"),
        status: Optional[ExpiryStatusType] = Query(
            default=None, description="Filter by SAFE, EXPIRING_SOON, or EXPIRED"
        ),
        contact_email: Optional[str] = Query(
            default=None, description="Isolate records to a specific shopkeeper or patient email"
        ),
        x_user_email: Optional[str] = Header(
            default=None, description="Optional authenticated Supabase user email for automatic isolation"
        ),
    ):
        """Returns medicines sorted by earliest expiry date (FEFO), optionally isolated by email."""
        effective_email = contact_email or x_user_email
        records = repo.list_records(role=role, contact_email=effective_email)
        if status:
            records = [r for r in records if r.status == status]
        return records

    @app.post("/api/records", response_model=MedicineRecord, status_code=201)
    def create_record(payload: MedicineCreate, background_tasks: BackgroundTasks):
        """
        Saves a medicine record to Supabase PostgreSQL.
        - If <=30 days to expiry (including <=10 days critical or already expired) for EITHER
          Shopkeeper or Patient Box, immediately dispatches an automated reminder/urgent email
          and returns live delivery status.
        - If 31..60 days to expiry, queues an automated background alert.
        """
        live_settings = custom_settings or get_settings()
        record = repo.create_record(payload)
        has_contact = bool(record.contact_email or record.contact_phone)

        if payload.auto_alert and has_contact:
            if record.days_remaining <= live_settings.reminder_alert_days:
                alert_result = dispatch_medicine_alert(record, live_settings)
                record.auto_alert_sent = alert_result.any_sent
                record.auto_alert_message = alert_result.message
            elif record.requires_alert:
                background_tasks.add_task(dispatch_medicine_alert, record, live_settings)
                record.auto_alert_sent = True
                record.auto_alert_message = "Automated 60-day expiry alert queued."

        return record

    @app.delete("/api/records/{record_id}")
    def delete_record(record_id: str):
        """Deletes a medicine record by UUID."""
        deleted = repo.delete_record(record_id)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"Medicine record '{record_id}' not found.")
        return {"deleted": True, "id": record_id}

    @app.post("/api/send-alert/{record_id}", response_model=AlertResponse)
    def send_alert(record_id: str):
        """Sends Gmail SMTP email and Twilio WhatsApp/SMS notifications for a specific medicine record."""
        record = repo.get_record(record_id)
        if not record:
            raise HTTPException(status_code=404, detail=f"Medicine record '{record_id}' not found.")
        live_settings = custom_settings or get_settings()
        return dispatch_medicine_alert(record, live_settings)

    @app.get("/api/alerts/summary", response_model=AlertsSummaryResponse)
    def alerts_summary(role: Optional[RoleType] = Query(default=None)):
        """Returns real-time expiry alert counters and urgent records for the live top-nav badge."""
        records = repo.list_records(role=role)
        expired = [r for r in records if r.status == "EXPIRED"]
        expiring_soon = [r for r in records if r.status == "EXPIRING_SOON"]
        safe = [r for r in records if r.status == "SAFE"]
        urgent = [*expired, *expiring_soon]
        return AlertsSummaryResponse(
            total_records=len(records),
            expired_count=len(expired),
            expiring_soon_count=len(expiring_soon),
            safe_count=len(safe),
            urgent_count=len(urgent),
            urgent_records=urgent,
        )

    @app.post("/api/alerts/run-daily-check", response_model=DailyCheckResponse)
    def trigger_daily_check():
        """Manually executes the daily expiry alert job across all records (<=60 days & expired)."""
        live_settings = custom_settings or get_settings()
        return run_daily_expiry_check(repo, live_settings)

    @app.post("/api/alerts/run-critical-check", response_model=DailyCheckResponse)
    def trigger_critical_check():
        """Sends urgent automated emails for all medicines expiring within <=10 days across Shopkeeper & Patient Box."""
        live_settings = custom_settings or get_settings()
        return run_critical_expiry_check(repo, live_settings, deduplicate_today=False)

    @app.post("/api/alerts/run-reminder-check", response_model=DailyCheckResponse)
    def trigger_reminder_check():
        """Sends automated reminder emails for all medicines expiring within <=30 days across Shopkeeper & Patient Box."""
        live_settings = custom_settings or get_settings()
        return run_reminder_expiry_check(repo, live_settings, deduplicate_today=False)

    @app.post("/api/ai/patient-safety", response_model=PatientSafetyResponse)
    def ai_patient_safety_check(
        payload: PatientSafetyRequest,
        x_user_email: Optional[str] = Header(default=None),
    ):
        """Runs Gemini AI drug-interaction check and age-appropriate dosage guidance for a specific patient's active medicines."""
        live_settings = custom_settings or get_settings()
        target_email = (payload.contact_email or x_user_email or "").strip()
        if target_email.upper() == "ALL":
            target_email = ""
        patient_records = repo.list_records(role="patient", contact_email=target_email or None)
        return analyze_patient_safety_and_dosage(
            records=patient_records,
            patient_age=payload.patient_age,
            settings=live_settings,
            patient_email=target_email,
            active_only=payload.active_only,
        )

    @app.post("/api/ai/shopkeeper-fefo-plan", response_model=ShopkeeperFefoPlanResponse)
    def ai_shopkeeper_fefo_plan(
        pharmacy_name: str = Query(default="MedTrack Pharmacy", max_length=120),
        contact_email: Optional[str] = Query(
            default=None, description="Isolate FEFO action plan to a specific shopkeeper email"
        ),
        x_user_email: Optional[str] = Header(default=None),
    ):
        """Generates a Gemini AI FEFO clearance/return action plan and auto-drafted supplier return email for the selected shopkeeper."""
        live_settings = custom_settings or get_settings()
        target_email = (contact_email or x_user_email or "").strip()
        if target_email.upper() == "ALL":
            target_email = ""
        shop_records = repo.list_records(role="shopkeeper", contact_email=target_email or None)
        return generate_shopkeeper_fefo_plan(
            records=shop_records,
            pharmacy_name=pharmacy_name,
            settings=live_settings,
            shopkeeper_email=target_email,
        )

    @app.post("/api/ai/send-supplier-email", response_model=SendSupplierEmailResponse)
    def ai_send_supplier_email(payload: SendSupplierEmailRequest):
        """Sends the AI-drafted supplier return email via Brevo HTTPS or Gmail SMTP."""
        live_settings = custom_settings or get_settings()
        sent, detail = send_custom_email(
            recipient=payload.supplier_email,
            subject=payload.subject,
            plain_body=payload.body,
            settings=live_settings,
        )
        return SendSupplierEmailResponse(
            sent=sent,
            recipient=payload.supplier_email,
            detail=detail,
        )

    # Serve built React SPA (frontend/dist) in production so UI + API share one HTTPS origin
    frontend_dist = (Path(__file__).resolve().parent.parent / "frontend" / "dist").resolve()
    if frontend_dist.is_dir() and (frontend_dist / "index.html").is_file():
        assets_dir = frontend_dist / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

        @app.get("/", include_in_schema=False)
        def serve_spa_root():
            return FileResponse(frontend_dist / "index.html")

        @app.get("/{full_path:path}", include_in_schema=False)
        def serve_spa_fallback(full_path: str):
            if full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="API endpoint not found.")
            candidate = (frontend_dist / full_path).resolve()
            if candidate.is_file() and frontend_dist in candidate.parents:
                return FileResponse(candidate)
            return FileResponse(frontend_dist / "index.html")

    return app


app = create_app()
