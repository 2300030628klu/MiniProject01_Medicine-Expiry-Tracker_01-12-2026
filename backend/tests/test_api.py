import asyncio
import io
from datetime import date, timedelta
from unittest.mock import patch

import httpx
from PIL import Image

from config import Settings
from main import create_app
from models import ScanResponse
from services.expiry import evaluate_expiry, normalize_expiry_date


def _make_test_app(tmp_path):
    settings = Settings(
        gemini_api_key="test-key",
        supabase_url="",
        supabase_key="",
        local_sqlite_path=str(tmp_path / "test_medtrack.db"),
        gmail_address="",
        gmail_app_password="",
        twilio_account_sid="",
        twilio_auth_token="",
        twilio_whatsapp_from="",
        twilio_sms_from="",
        enable_scheduler=False,
    )
    return create_app(settings)


def test_normalize_expiry_formats():
    assert normalize_expiry_date("2027-08-15") == "2027-08-15"
    assert normalize_expiry_date("08/2027") == "2027-08-31"
    assert normalize_expiry_date("EXP: FEB 2028") == "2028-02-29"
    assert normalize_expiry_date("15/06/2027") == "2027-06-15"
    assert normalize_expiry_date("12/26") == "2026-12-31"


def test_evaluate_expiry_statuses():
    ref = date(2026, 6, 1)

    expired = evaluate_expiry("2026-05-20", warning_days=60, today=ref)
    assert expired.status == "EXPIRED"
    assert expired.days_remaining == -12
    assert expired.requires_alert is True

    soon = evaluate_expiry("2026-07-15", warning_days=60, today=ref)
    assert soon.status == "EXPIRING_SOON"
    assert soon.days_remaining == 44
    assert soon.requires_alert is True

    safe = evaluate_expiry("2026-12-01", warning_days=60, today=ref)
    assert safe.status == "SAFE"
    assert safe.days_remaining == 183
    assert safe.requires_alert is False


def test_crud_fefo_sorting_and_alerts(tmp_path):
    app = _make_test_app(tmp_path)
    today = date.today()
    expired_date = (today - timedelta(days=10)).isoformat()
    soon_date = (today + timedelta(days=25)).isoformat()
    safe_date = (today + timedelta(days=180)).isoformat()

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Health check
            health = await client.get("/api/health")
            assert health.status_code == 200
            assert health.json()["status"] == "ok"

            # Insert out of chronological order
            r_safe = await client.post(
                "/api/records",
                json={
                    "role": "shopkeeper",
                    "tablet_name": "SafeMed 500mg",
                    "batch_number": "B-SAFE-01",
                    "qr_or_serial_text": "SN-9001",
                    "expiry_date": safe_date,
                    "contact_email": "owner@pharmacy.test",
                    "contact_phone": "+15550001111",
                    "auto_alert": False,
                },
            )
            assert r_safe.status_code == 201

            r_exp = await client.post(
                "/api/records",
                json={
                    "role": "shopkeeper",
                    "tablet_name": "ExpiredTab 250mg",
                    "batch_number": "B-EXP-02",
                    "qr_or_serial_text": "SN-9002",
                    "expiry_date": expired_date,
                    "contact_email": "owner@pharmacy.test",
                    "contact_phone": "+15550001111",
                    "auto_alert": False,
                },
            )
            assert r_exp.status_code == 201
            exp_id = r_exp.json()["id"]

            r_soon = await client.post(
                "/api/records",
                json={
                    "role": "patient",
                    "tablet_name": "SoonCare 10mg",
                    "batch_number": "B-SOON-03",
                    "qr_or_serial_text": "SN-9003",
                    "expiry_date": soon_date,
                    "contact_email": "patient@home.test",
                    "contact_phone": "+15550002222",
                    "auto_alert": False,
                },
            )
            assert r_soon.status_code == 201

            # Verify FEFO sorting (earliest expiry first)
            all_recs = (await client.get("/api/records")).json()
            assert [r["tablet_name"] for r in all_recs] == [
                "ExpiredTab 250mg",
                "SoonCare 10mg",
                "SafeMed 500mg",
            ]
            assert [r["status"] for r in all_recs] == ["EXPIRED", "EXPIRING_SOON", "SAFE"]

            # Verify role filter
            shop_recs = (await client.get("/api/records?role=shopkeeper")).json()
            assert len(shop_recs) == 2

            # Verify alerts summary
            summary = (await client.get("/api/alerts/summary")).json()
            assert summary["expired_count"] == 1
            assert summary["expiring_soon_count"] == 1
            assert summary["safe_count"] == 1
            assert summary["urgent_count"] == 2

            # Verify manual alert endpoint returns structured channel results
            alert_resp = await client.post(f"/api/send-alert/{exp_id}")
            assert alert_resp.status_code == 200
            alert_body = alert_resp.json()
            assert alert_body["expiry_status"] == "EXPIRED"
            assert {c["channel"] for c in alert_body["channels"]} == {"email", "whatsapp", "sms"}

            # Verify daily check endpoint
            daily_resp = await client.post("/api/alerts/run-daily-check")
            assert daily_resp.status_code == 200
            assert daily_resp.json()["eligible_alerts"] == 2

            # Verify delete
            del_resp = await client.delete(f"/api/records/{exp_id}")
            assert del_resp.status_code == 200
            assert del_resp.json()["deleted"] is True

            # Missing delete returns 404
            assert (await client.delete(f"/api/records/{exp_id}")).status_code == 404

    asyncio.run(_run())


def test_scan_endpoint_with_mocked_vision(tmp_path):
    app = _make_test_app(tmp_path)
    buf = io.BytesIO()
    Image.new("RGB", (320, 200), color=(240, 245, 250)).save(buf, format="JPEG")
    buf.seek(0)

    mocked = ScanResponse(
        tablet_name="Dolo 650mg",
        batch_number="DL24089",
        qr_or_serial_text="GTIN-8901234567890",
        expiry_date="2025-01-31",
        raw_expiry_text="EXP 01/2025",
        status="EXPIRED",
        days_remaining=-400,
        status_message="EXPIRED 400 days ago (2025-01-31). Do NOT sell or consume.",
        requires_alert=True,
        confidence="high",
        extraction_notes="Clearly printed blister strip.",
    )

    async def _run():
        transport = httpx.ASGITransport(app=app)
        with patch("main.scan_medicine_image", return_value=mocked):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.post(
                    "/api/scan",
                    files={"file": ("strip.jpg", buf.getvalue(), "image/jpeg")},
                )
                assert resp.status_code == 200
                data = resp.json()
                assert data["tablet_name"] == "Dolo 650mg"
                assert data["status"] == "EXPIRED"
                assert data["requires_alert"] is True

    asyncio.run(_run())


def test_scheduler_lifespan(tmp_path):
    settings = Settings(
        gemini_api_key="",
        supabase_url="",
        supabase_key="",
        local_sqlite_path=str(tmp_path / "scheduler_medtrack.db"),
        enable_scheduler=True,
        alert_cron_hour=8,
        alert_cron_minute=30,
    )
    app = create_app(settings)

    async def _run():
        async with app.router.lifespan_context(app):
            job = app.state.scheduler.get_job("medtrack_daily_expiry_alerts")
            assert job is not None
            assert job.next_run_time is not None

            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                health = await client.get("/api/health")
                assert health.status_code == 200
                body = health.json()
                assert body["scheduler"]["enabled"] is True
                assert body["scheduler"]["schedule"] == "08:30 daily"
                assert body["scheduler"]["next_run_time"] is not None

    asyncio.run(_run())


def test_critical_10_day_auto_email_both_portals(tmp_path):
    """Verifies <=10 days tablets auto-dispatch urgent emails on save for BOTH Shopkeeper and Patient Box."""
    app = _make_test_app(tmp_path)
    critical_date = (date.today() + timedelta(days=7)).isoformat()

    sent_records = []

    def _fake_dispatch(record, _settings):
        sent_records.append((record.role, record.tablet_name, record.days_remaining))
        from models import AlertResponse, ChannelDeliveryResult

        return AlertResponse(
            record_id=record.id,
            tablet_name=record.tablet_name,
            role=record.role,
            expiry_date=record.expiry_date,
            expiry_status=record.status,
            days_remaining=record.days_remaining,
            channels=[
                ChannelDeliveryResult(
                    channel="email",
                    status="sent",
                    recipient=record.contact_email,
                    detail="Mock email sent.",
                )
            ],
            any_sent=True,
            message=f"Alert email sent to {record.contact_email}!",
        )

    async def _run():
        transport = httpx.ASGITransport(app=app)
        with patch("main.dispatch_medicine_alert", side_effect=_fake_dispatch):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                for role in ("shopkeeper", "patient"):
                    resp = await client.post(
                        "/api/records",
                        json={
                            "role": role,
                            "tablet_name": f"CriticalMed-{role}",
                            "batch_number": "CRIT-10",
                            "expiry_date": critical_date,
                            "contact_email": "alerts@example.com",
                            "auto_alert": True,
                        },
                    )
                    assert resp.status_code == 201
                    body = resp.json()
                    assert body["is_critical"] is True
                    assert body["auto_alert_sent"] is True
                    assert "Alert email sent to alerts@example.com!" in body["auto_alert_message"]

                assert len(sent_records) == 2
                assert {r[0] for r in sent_records} == {"shopkeeper", "patient"}

        with patch("services.scheduler.dispatch_medicine_alert", side_effect=_fake_dispatch):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                crit_resp = await client.post("/api/alerts/run-critical-check")
                assert crit_resp.status_code == 200
                assert crit_resp.json()["eligible_alerts"] == 2
                assert crit_resp.json()["alerts_dispatched"] == 2

    asyncio.run(_run())


def test_reminder_30_day_auto_email_both_portals(tmp_path):
    """Verifies <=30 days (e.g. 20d left) tablets auto-dispatch reminder emails for BOTH Shopkeeper and Patient Box."""
    app = _make_test_app(tmp_path)
    reminder_date = (date.today() + timedelta(days=20)).isoformat()

    sent_records = []

    def _fake_dispatch(record, _settings):
        sent_records.append((record.role, record.tablet_name, record.days_remaining))
        from models import AlertResponse, ChannelDeliveryResult

        return AlertResponse(
            record_id=record.id,
            tablet_name=record.tablet_name,
            role=record.role,
            expiry_date=record.expiry_date,
            expiry_status=record.status,
            days_remaining=record.days_remaining,
            channels=[
                ChannelDeliveryResult(
                    channel="email",
                    status="sent",
                    recipient=record.contact_email,
                    detail="Mock 30-day reminder email sent.",
                )
            ],
            any_sent=True,
            message=f"Alert email sent to {record.contact_email}!",
        )

    async def _run():
        transport = httpx.ASGITransport(app=app)
        with patch("main.dispatch_medicine_alert", side_effect=_fake_dispatch):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                for role in ("shopkeeper", "patient"):
                    resp = await client.post(
                        "/api/records",
                        json={
                            "role": role,
                            "tablet_name": f"ReminderMed-{role}",
                            "batch_number": "REM-30",
                            "expiry_date": reminder_date,
                            "contact_email": "reminder@example.com",
                            "auto_alert": True,
                        },
                    )
                    assert resp.status_code == 201
                    body = resp.json()
                    assert body["is_reminder"] is True
                    assert body["is_critical"] is False
                    assert body["auto_alert_sent"] is True
                    assert "Alert email sent to reminder@example.com!" in body["auto_alert_message"]

                assert len(sent_records) == 2
                assert {r[0] for r in sent_records} == {"shopkeeper", "patient"}

        with patch("services.scheduler.dispatch_medicine_alert", side_effect=_fake_dispatch):
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                rem_resp = await client.post("/api/alerts/run-reminder-check")
                assert rem_resp.status_code == 200
                assert rem_resp.json()["eligible_alerts"] == 2
                assert rem_resp.json()["alerts_dispatched"] == 2

    asyncio.run(_run())


def test_spa_serving_when_dist_exists(tmp_path):
    """Verifies FastAPI serves the built React SPA at '/' without breaking '/api/*' routes."""
    from pathlib import Path

    dist_index = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist" / "index.html"
    app = _make_test_app(tmp_path)

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            health = await client.get("/api/health")
            assert health.status_code == 200
            assert health.json()["status"] == "ok"

            if dist_index.is_file():
                root = await client.get("/")
                assert root.status_code == 200
                assert "MedTrack AI" in root.text

            missing_api = await client.get("/api/does-not-exist")
            assert missing_api.status_code == 404

    asyncio.run(_run())


def test_brevo_http_email_dispatch():
    """Verifies Brevo HTTPS API (port 443) is used when BREVO_API_KEY is configured."""
    from models import MedicineRecord
    from services.alerts import dispatch_medicine_alert

    settings = Settings(
        brevo_api_key="xkeysib-test-token",
        brevo_sender_email="sender@example.com",
        gmail_address="",
        gmail_app_password="",
        twilio_account_sid="",
        twilio_auth_token="",
        twilio_whatsapp_from="",
        twilio_sms_from="",
        enable_scheduler=False,
    )
    record = MedicineRecord(
        id="rec-brevo-1",
        role="patient",
        tablet_name="Ibuprofen 400mg",
        batch_number="IBU-400",
        qr_or_serial_text="",
        expiry_date="2026-12-20",
        contact_email="patient@example.com",
        contact_phone="",
        created_at="2026-12-01T00:00:00Z",
        status="EXPIRING_SOON",
        days_remaining=18,
        status_message="Expiring in 18 days",
        requires_alert=True,
        is_reminder=True,
        is_critical=False,
    )

    class _FakeResponse:
        status_code = 201
        text = '{"messageId":"<brevo-123>"}'

    captured = {}

    def _fake_post(url, json, headers, timeout):
        captured["url"] = url
        captured["json"] = json
        captured["headers"] = headers
        return _FakeResponse()

    with patch("services.alerts.httpx.post", side_effect=_fake_post):
        result = dispatch_medicine_alert(record, settings)

    assert result.any_sent is True
    assert captured["url"] == "https://api.brevo.com/v3/smtp/email"
    assert captured["headers"]["api-key"] == "xkeysib-test-token"
    assert captured["json"]["sender"]["email"] == "sender@example.com"
    assert captured["json"]["to"] == [{"email": "patient@example.com"}]
    assert "30-DAY EXPIRY REMINDER" in captured["json"]["subject"]


def test_ai_patient_safety_and_shopkeeper_fefo_endpoints(tmp_path):
    """Verifies AI Drug-Interaction + Age Dosage Checker, Shopkeeper AI FEFO Plan, and Supplier Email endpoints."""
    app = _make_test_app(tmp_path)
    soon_date = (date.today() + timedelta(days=8)).isoformat()

    fake_patient_ai = {
        "overall_risk": "MODERATE",
        "summary": "Check pediatric ibuprofen dosing carefully for an 8-year-old child.",
        "interactions": [
            {
                "medicine_a": "Ibuprofen 400mg",
                "medicine_b": "Aspirin 75mg",
                "severity": "HIGH",
                "explanation": "Combined NSAIDs increase gastrointestinal bleeding risk.",
                "recommendation": "Avoid combining without physician approval.",
            }
        ],
        "duplicate_ingredients": [],
        "age_dosage_guide": [
            {
                "tablet_name": "Ibuprofen 400mg",
                "expiry_status": "EXPIRING_SOON",
                "age_suitability": "CAUTION",
                "typical_dose_guidance": "Adult 400mg tablet is too high for age 8; use pediatric weight-based suspension.",
                "timing_and_food": "Take after food",
                "max_daily_note": "Consult pediatrician for child weight-based daily max.",
                "special_warning": "Do not split high-strength adult tablets without doctor guidance.",
            }
        ],
    }

    fake_shop_ai = {
        "executive_summary": "1 batch expires within 10 days; initiate immediate distributor return.",
        "action_items": [
            {
                "tablet_name": "Cetirizine 10mg",
                "batch_number": "CTZ-10",
                "expiry_date": soon_date,
                "days_remaining": 8,
                "priority": "SUPPLIER_RETURN",
                "suggested_action": "Initiate credit-note return or 25% clearance immediately.",
                "suggested_discount": "25% clearance / Return",
            }
        ],
        "supplier_return_email": {
            "subject": "Urgent Near-Expiry Batch Return Request — MedTrack Pharmacy",
            "body": "Dear Distributor,\nPlease arrange pickup for Cetirizine 10mg (Batch CTZ-10).",
        },
    }

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            await client.post(
                "/api/records",
                json={
                    "role": "patient",
                    "tablet_name": "Ibuprofen 400mg",
                    "batch_number": "IBU-1",
                    "expiry_date": soon_date,
                    "auto_alert": False,
                },
            )
            await client.post(
                "/api/records",
                json={
                    "role": "shopkeeper",
                    "tablet_name": "Cetirizine 10mg",
                    "batch_number": "CTZ-10",
                    "expiry_date": soon_date,
                    "auto_alert": False,
                },
            )

            with patch("services.ai_assistant._call_gemini_json", return_value=fake_patient_ai):
                p_resp = await client.post("/api/ai/patient-safety", json={"patient_age": 8})
                assert p_resp.status_code == 200
                p_body = p_resp.json()
                assert p_body["patient_age"] == 8
                assert "Child" in p_body["age_group"]
                assert len(p_body["interactions"]) == 1
                assert p_body["age_dosage_guide"][0]["age_suitability"] == "CAUTION"

            with patch("services.ai_assistant._call_gemini_json", return_value=fake_shop_ai):
                s_resp = await client.post("/api/ai/shopkeeper-fefo-plan?pharmacy_name=MedTrack%20Pharmacy")
                assert s_resp.status_code == 200
                s_body = s_resp.json()
                assert s_body["batches_analyzed"] == 1
                assert s_body["action_items"][0]["priority"] == "SUPPLIER_RETURN"
                assert "CTZ-10" in s_body["supplier_return_email"]["body"]

            with patch("main.send_custom_email", return_value=(True, "Sent to distributor@test.com")):
                mail_resp = await client.post(
                    "/api/ai/send-supplier-email",
                    json={
                        "supplier_email": "distributor@test.com",
                        "subject": "Return Request",
                        "body": "Please process return for Batch CTZ-10.",
                    },
                )
                assert mail_resp.status_code == 200
                assert mail_resp.json()["sent"] is True

    asyncio.run(_run())


def test_per_email_isolation_shopkeeper_and_patient(tmp_path):
    """Verifies Shopkeeper Portal & Patient Box data and AI reports are strictly isolated by contact_email."""
    app = _make_test_app(tmp_path)
    active_date = (date.today() + timedelta(days=40)).isoformat()
    expired_date = (date.today() - timedelta(days=15)).isoformat()

    captured_prompts = []

    def _fake_gemini(prompt, _settings):
        captured_prompts.append(prompt)
        if "Patient Box" in prompt:
            return {
                "overall_risk": "LOW",
                "summary": "Safe active medicines for patient A.",
                "interactions": [],
                "duplicate_ingredients": [],
                "age_dosage_guide": [],
            }
        return {
            "executive_summary": "FEFO plan for Shopkeeper A only.",
            "action_items": [],
            "supplier_return_email": {"subject": "Return A", "body": "Batch A only."},
        }

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Two different shopkeepers
            await client.post(
                "/api/records",
                json={
                    "role": "shopkeeper",
                    "tablet_name": "ShopA-Cetirizine",
                    "batch_number": "SA-01",
                    "expiry_date": active_date,
                    "contact_email": "shopA@pharmacy.com",
                    "auto_alert": False,
                },
            )
            await client.post(
                "/api/records",
                json={
                    "role": "shopkeeper",
                    "tablet_name": "ShopB-Metformin",
                    "batch_number": "SB-02",
                    "expiry_date": active_date,
                    "contact_email": "shopB@pharmacy.com",
                    "auto_alert": False,
                },
            )

            # Two different patients (Patient A has 1 active + 1 expired; Patient B has 1 active)
            await client.post(
                "/api/records",
                json={
                    "role": "patient",
                    "tablet_name": "PatientA-ActiveTab",
                    "expiry_date": active_date,
                    "contact_email": "patientA@home.com",
                    "auto_alert": False,
                },
            )
            await client.post(
                "/api/records",
                json={
                    "role": "patient",
                    "tablet_name": "PatientA-ExpiredTab",
                    "expiry_date": expired_date,
                    "contact_email": "patientA@home.com",
                    "auto_alert": False,
                },
            )
            await client.post(
                "/api/records",
                json={
                    "role": "patient",
                    "tablet_name": "PatientB-OtherTab",
                    "expiry_date": active_date,
                    "contact_email": "patientB@home.com",
                    "auto_alert": False,
                },
            )

            # Query isolation by contact_email and X-User-Email header
            shop_a = (await client.get("/api/records?role=shopkeeper&contact_email=shopA@pharmacy.com")).json()
            assert [r["tablet_name"] for r in shop_a] == ["ShopA-Cetirizine"]

            header_b = (await client.get("/api/records?role=patient", headers={"X-User-Email": "patientB@home.com"})).json()
            assert [r["tablet_name"] for r in header_b] == ["PatientB-OtherTab"]

            with patch("services.ai_assistant._call_gemini_json", side_effect=_fake_gemini):
                # Shopkeeper AI FEFO plan strictly for shopA@pharmacy.com
                sf = await client.post("/api/ai/shopkeeper-fefo-plan?contact_email=shopA@pharmacy.com")
                assert sf.status_code == 200
                sf_body = sf.json()
                assert sf_body["batches_analyzed"] == 1
                assert sf_body["shopkeeper_email"] == "shopA@pharmacy.com"
                assert "ShopA-Cetirizine" in captured_prompts[-1]
                assert "ShopB-Metformin" not in captured_prompts[-1]

                # Patient AI Safety check strictly for patientA@home.com (active-only: excludes expired & Patient B!)
                ps = await client.post(
                    "/api/ai/patient-safety",
                    json={"patient_age": 35, "contact_email": "patientA@home.com", "active_only": True},
                )
                assert ps.status_code == 200
                ps_body = ps.json()
                assert ps_body["patient_email"] == "patientA@home.com"
                assert ps_body["medicines_analyzed"] == 1
                assert ps_body["expired_excluded_count"] == 1
                assert "PatientA-ActiveTab" in captured_prompts[-1]
                assert "PatientA-ExpiredTab" not in captured_prompts[-1]
                assert "PatientB-OtherTab" not in captured_prompts[-1]

    asyncio.run(_run())
