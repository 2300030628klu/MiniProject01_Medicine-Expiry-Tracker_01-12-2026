import logging
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import HTTPException

from config import Settings
from models import MedicineCreate, MedicineRecord, RoleType
from services.expiry import evaluate_expiry, normalize_expiry_date

logger = logging.getLogger(__name__)


class MedicineRepository:
    """
    Tier 3 data access layer for the `medicines` table.
    - Primary backend: Supabase PostgreSQL (`supabase-py`) when SUPABASE_URL & SUPABASE_KEY are configured.
    - Local fallback: SQLite mirroring the exact same schema and FEFO sorting so local dev/tests run out-of-the-box.
    """

    def __init__(self, settings: Settings):
        self.settings = settings
        self.mode: str = "supabase" if settings.has_supabase else "local_sqlite_fallback"
        self._supabase = None
        self._sqlite_path = Path(settings.local_sqlite_path)

        if self.mode == "supabase":
            from supabase import create_client

            self._supabase = create_client(settings.supabase_url, settings.supabase_key)
            logger.info("Connected to Supabase PostgreSQL (%s)", settings.supabase_url)
        else:
            self._init_sqlite()
            logger.warning(
                "SUPABASE_URL/SUPABASE_KEY not set — using local SQLite fallback at %s",
                self._sqlite_path,
            )

    def _init_sqlite(self) -> None:
        self._sqlite_path.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(self._sqlite_path) as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS medicines (
                    id TEXT PRIMARY KEY,
                    role TEXT NOT NULL CHECK (role IN ('shopkeeper', 'patient')),
                    tablet_name TEXT NOT NULL,
                    batch_number TEXT DEFAULT '',
                    qr_or_serial_text TEXT DEFAULT '',
                    expiry_date TEXT NOT NULL,
                    contact_email TEXT DEFAULT '',
                    contact_phone TEXT DEFAULT '',
                    created_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_medicines_expiry_date_fefo ON medicines (expiry_date ASC)"
            )
            conn.commit()

    def _enrich_row(self, row: dict) -> MedicineRecord:
        evaluation = evaluate_expiry(
            row.get("expiry_date"),
            warning_days=self.settings.expiry_warning_days,
            reminder_days=self.settings.reminder_alert_days,
            critical_days=self.settings.critical_alert_days,
        )
        # Fallback if a corrupted date somehow exists in DB
        status = evaluation.status if evaluation.status != "UNKNOWN" else "EXPIRED"
        days_remaining = evaluation.days_remaining if evaluation.days_remaining is not None else -1
        return MedicineRecord(
            id=str(row["id"]),
            role=row["role"],
            tablet_name=row.get("tablet_name") or "",
            batch_number=row.get("batch_number") or "",
            qr_or_serial_text=row.get("qr_or_serial_text") or "",
            expiry_date=evaluation.expiry_date or str(row.get("expiry_date") or ""),
            contact_email=row.get("contact_email") or "",
            contact_phone=row.get("contact_phone") or "",
            created_at=str(row.get("created_at") or ""),
            status=status,
            days_remaining=days_remaining,
            status_message=evaluation.status_message,
            requires_alert=evaluation.requires_alert,
            is_reminder=evaluation.is_reminder,
            is_critical=evaluation.is_critical,
        )

    def _handle_supabase_error(self, action: str, exc: Exception) -> None:
        logger.exception("Supabase %s failed", action)
        err_text = str(exc)
        if "PGRST204" in err_text or "schema cache" in err_text.lower():
            raise HTTPException(
                status_code=500,
                detail=(
                    f"Supabase schema mismatch during {action}: {err_text}. "
                    "Run the MedTrack AI SQL script (DROP + CREATE public.medicines + NOTIFY pgrst, 'reload schema') "
                    "in Supabase SQL Editor so all required columns exist."
                ),
            ) from exc
        raise HTTPException(
            status_code=500,
            detail=f"Supabase {action} error: {err_text}",
        ) from exc

    def list_records(
        self,
        role: Optional[RoleType] = None,
        contact_email: Optional[str] = None,
    ) -> list[MedicineRecord]:
        """Returns medicine records sorted by earliest expiry date (FEFO), optionally isolated by role & email."""
        cleaned_email = (contact_email or "").strip()
        if cleaned_email.upper() == "ALL":
            cleaned_email = ""

        if self.mode == "supabase":
            try:
                query = (
                    self._supabase.table("medicines")
                    .select("*")
                    .order("expiry_date", desc=False)
                    .order("created_at", desc=False)
                )
                if role:
                    query = query.eq("role", role)
                if cleaned_email:
                    query = query.ilike("contact_email", cleaned_email)
                response = query.execute()
                rows = response.data or []
                return [self._enrich_row(r) for r in rows]
            except Exception as exc:
                self._handle_supabase_error("list_records", exc)

        with sqlite3.connect(self._sqlite_path) as conn:
            conn.row_factory = sqlite3.Row
            clauses: list[str] = []
            params: list[str] = []
            if role:
                clauses.append("role = ?")
                params.append(role)
            if cleaned_email:
                clauses.append("LOWER(TRIM(contact_email)) = LOWER(?)")
                params.append(cleaned_email)
            where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            cursor = conn.execute(
                f"SELECT * FROM medicines {where_sql} ORDER BY expiry_date ASC, created_at ASC",
                tuple(params),
            )
            rows = [dict(r) for r in cursor.fetchall()]
        return [self._enrich_row(r) for r in rows]

    def get_record(self, record_id: str) -> Optional[MedicineRecord]:
        if self.mode == "supabase":
            response = (
                self._supabase.table("medicines")
                .select("*")
                .eq("id", record_id)
                .limit(1)
                .execute()
            )
            rows = response.data or []
            return self._enrich_row(rows[0]) if rows else None

        with sqlite3.connect(self._sqlite_path) as conn:
            conn.row_factory = sqlite3.Row
            cursor = conn.execute("SELECT * FROM medicines WHERE id = ?", (record_id,))
            row = cursor.fetchone()
            return self._enrich_row(dict(row)) if row else None

    def create_record(self, payload: MedicineCreate) -> MedicineRecord:
        normalized_date = normalize_expiry_date(payload.expiry_date)
        if not normalized_date:
            raise HTTPException(
                status_code=422,
                detail=f"Invalid expiry_date '{payload.expiry_date}'. Use YYYY-MM-DD or MM/YYYY format.",
            )

        if self.mode == "supabase":
            insert_data = {
                "role": payload.role,
                "tablet_name": payload.tablet_name,
                "batch_number": payload.batch_number,
                "qr_or_serial_text": payload.qr_or_serial_text,
                "expiry_date": normalized_date,
                "contact_email": payload.contact_email,
                "contact_phone": payload.contact_phone,
            }
            try:
                response = self._supabase.table("medicines").insert(insert_data).execute()
            except Exception as exc:
                self._handle_supabase_error("create_record", exc)
            rows = response.data or []
            if not rows:
                raise HTTPException(status_code=500, detail="Supabase insert returned no record.")
            return self._enrich_row(rows[0])

        record_id = str(uuid.uuid4())
        created_at = datetime.now(timezone.utc).isoformat()
        row = {
            "id": record_id,
            "role": payload.role,
            "tablet_name": payload.tablet_name,
            "batch_number": payload.batch_number,
            "qr_or_serial_text": payload.qr_or_serial_text,
            "expiry_date": normalized_date,
            "contact_email": payload.contact_email,
            "contact_phone": payload.contact_phone,
            "created_at": created_at,
        }
        with sqlite3.connect(self._sqlite_path) as conn:
            conn.execute(
                """
                INSERT INTO medicines (
                    id, role, tablet_name, batch_number, qr_or_serial_text,
                    expiry_date, contact_email, contact_phone, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    row["id"],
                    row["role"],
                    row["tablet_name"],
                    row["batch_number"],
                    row["qr_or_serial_text"],
                    row["expiry_date"],
                    row["contact_email"],
                    row["contact_phone"],
                    row["created_at"],
                ),
            )
            conn.commit()
        return self._enrich_row(row)

    def delete_record(self, record_id: str) -> bool:
        if self.mode == "supabase":
            try:
                existing = self.get_record(record_id)
                if not existing:
                    return False
                self._supabase.table("medicines").delete().eq("id", record_id).execute()
                return True
            except Exception as exc:
                self._handle_supabase_error("delete_record", exc)

        with sqlite3.connect(self._sqlite_path) as conn:
            cursor = conn.execute("DELETE FROM medicines WHERE id = ?", (record_id,))
            conn.commit()
            return cursor.rowcount > 0
