import base64
import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parent
load_dotenv(BACKEND_DIR / ".env")


def _parse_bool(value: str | None, default: bool = False) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _is_configured(value: str) -> bool:
    v = value.strip()
    if not v:
        return False
    lower = v.lower()
    placeholders = (
        "your_",
        "https://your-",
        "xxxx",
        "acxxxxxxxx",
        "change_me",
    )
    return not any(lower.startswith(p) for p in placeholders)


def _normalize_supabase_url(url: str) -> str:
    cleaned = url.strip().rstrip("/")
    for suffix in ("/rest/v1", "/rest/v1/"):
        if cleaned.lower().endswith(suffix):
            cleaned = cleaned[: -len(suffix)].rstrip("/")
    return cleaned


def _normalize_brevo_api_key(raw_key: str) -> str:
    """Accepts either a raw Brevo 'xkeysib-...' key or a Brevo MCP base64 JSON token."""
    cleaned = raw_key.strip().strip('"').strip("'")
    if not cleaned or cleaned.startswith("xkeysib-"):
        return cleaned
    try:
        decoded = json.loads(base64.b64decode(cleaned).decode("utf-8"))
        if isinstance(decoded, dict) and isinstance(decoded.get("api_key"), str):
            return decoded["api_key"].strip()
    except Exception:
        pass
    return cleaned


@dataclass(frozen=True)
class Settings:
    # Tier 2: Gemini Vision AI
    gemini_api_key: str = os.getenv("GEMINI_API_KEY", "").strip()
    gemini_model: str = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()

    # Tier 3: Supabase PostgreSQL
    supabase_url: str = _normalize_supabase_url(os.getenv("SUPABASE_URL", ""))
    supabase_key: str = os.getenv("SUPABASE_KEY", "").strip()
    local_sqlite_path: str = os.getenv(
        "LOCAL_SQLITE_PATH", str(BACKEND_DIR / "medtrack_local.db")
    ).strip()

    # Gmail SMTP Alert Configuration
    gmail_address: str = os.getenv("GMAIL_ADDRESS", "").strip()
    gmail_app_password: str = os.getenv("GMAIL_APP_PASSWORD", "").strip()
    smtp_host: str = os.getenv("SMTP_HOST", "smtp.gmail.com").strip()
    smtp_port: int = int(os.getenv("SMTP_PORT", "587"))

    # Brevo HTTPS Email API (port 443 — works on Render Free Tier where SMTP ports are blocked)
    brevo_api_key: str = _normalize_brevo_api_key(
        os.getenv("BREVO_API_KEY", "") or os.getenv("BREVO_KEY", "")
    )
    brevo_sender_email: str = os.getenv("BREVO_SENDER_EMAIL", "").strip()

    # Twilio WhatsApp & SMS Alert Configuration
    twilio_account_sid: str = os.getenv("TWILIO_ACCOUNT_SID", "").strip()
    twilio_auth_token: str = os.getenv("TWILIO_AUTH_TOKEN", "").strip()
    twilio_whatsapp_from: str = os.getenv("TWILIO_WHATSAPP_FROM", "").strip()
    twilio_sms_from: str = os.getenv("TWILIO_SMS_FROM", "").strip()

    # Expiry & Scheduler Rules
    expiry_warning_days: int = int(os.getenv("EXPIRY_WARNING_DAYS", "60"))
    reminder_alert_days: int = int(os.getenv("REMINDER_ALERT_DAYS", "30"))
    critical_alert_days: int = int(os.getenv("CRITICAL_ALERT_DAYS", "10"))
    alert_cron_hour: int = int(os.getenv("ALERT_CRON_HOUR", "8"))
    alert_cron_minute: int = int(os.getenv("ALERT_CRON_MINUTE", "0"))
    enable_scheduler: bool = _parse_bool(os.getenv("ENABLE_SCHEDULER"), default=True)

    # CORS
    cors_origins: list[str] = field(
        default_factory=lambda: [
            origin.strip()
            for origin in os.getenv(
                "CORS_ORIGINS",
                "http://localhost:5173,http://127.0.0.1:5173,http://localhost:3000",
            ).split(",")
            if origin.strip()
        ]
    )

    @property
    def has_supabase(self) -> bool:
        return _is_configured(self.supabase_url) and _is_configured(self.supabase_key)

    @property
    def has_gemini(self) -> bool:
        return _is_configured(self.gemini_api_key)

    @property
    def has_gmail(self) -> bool:
        return _is_configured(self.gmail_address) and _is_configured(self.gmail_app_password)

    @property
    def effective_brevo_sender(self) -> str:
        if _is_configured(self.brevo_sender_email):
            return self.brevo_sender_email
        if _is_configured(self.gmail_address):
            return self.gmail_address
        return ""

    @property
    def has_brevo(self) -> bool:
        return _is_configured(self.brevo_api_key) and bool(self.effective_brevo_sender)

    @property
    def has_twilio(self) -> bool:
        return (
            _is_configured(self.twilio_account_sid)
            and _is_configured(self.twilio_auth_token)
            and (_is_configured(self.twilio_whatsapp_from) or _is_configured(self.twilio_sms_from))
        )


def get_settings() -> Settings:
    load_dotenv(BACKEND_DIR / ".env", override=True)
    return Settings(
        gemini_api_key=os.getenv("GEMINI_API_KEY", "").strip(),
        gemini_model=os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip(),
        supabase_url=_normalize_supabase_url(os.getenv("SUPABASE_URL", "")),
        supabase_key=os.getenv("SUPABASE_KEY", "").strip(),
        local_sqlite_path=os.getenv(
            "LOCAL_SQLITE_PATH", str(BACKEND_DIR / "medtrack_local.db")
        ).strip(),
        gmail_address=os.getenv("GMAIL_ADDRESS", "").strip(),
        gmail_app_password=os.getenv("GMAIL_APP_PASSWORD", "").strip(),
        smtp_host=os.getenv("SMTP_HOST", "smtp.gmail.com").strip(),
        smtp_port=int(os.getenv("SMTP_PORT", "587")),
        brevo_api_key=_normalize_brevo_api_key(
            os.getenv("BREVO_API_KEY", "") or os.getenv("BREVO_KEY", "")
        ),
        brevo_sender_email=os.getenv("BREVO_SENDER_EMAIL", "").strip(),
        twilio_account_sid=os.getenv("TWILIO_ACCOUNT_SID", "").strip(),
        twilio_auth_token=os.getenv("TWILIO_AUTH_TOKEN", "").strip(),
        twilio_whatsapp_from=os.getenv("TWILIO_WHATSAPP_FROM", "").strip(),
        twilio_sms_from=os.getenv("TWILIO_SMS_FROM", "").strip(),
        expiry_warning_days=int(os.getenv("EXPIRY_WARNING_DAYS", "60")),
        reminder_alert_days=int(os.getenv("REMINDER_ALERT_DAYS", "30")),
        critical_alert_days=int(os.getenv("CRITICAL_ALERT_DAYS", "10")),
        alert_cron_hour=int(os.getenv("ALERT_CRON_HOUR", "8")),
        alert_cron_minute=int(os.getenv("ALERT_CRON_MINUTE", "0")),
        enable_scheduler=_parse_bool(os.getenv("ENABLE_SCHEDULER"), default=True),
    )
