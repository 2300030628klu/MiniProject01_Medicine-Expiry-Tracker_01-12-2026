from typing import Literal, Optional
from pydantic import BaseModel, Field, field_validator


RoleType = Literal["shopkeeper", "patient"]
ExpiryStatusType = Literal["SAFE", "EXPIRING_SOON", "EXPIRED"]
ScanExpiryStatusType = Literal["SAFE", "EXPIRING_SOON", "EXPIRED", "UNKNOWN"]


class ScanResponse(BaseModel):
    tablet_name: str = ""
    batch_number: str = ""
    qr_or_serial_text: str = ""
    expiry_date: Optional[str] = None
    raw_expiry_text: Optional[str] = None
    status: ScanExpiryStatusType = "UNKNOWN"
    days_remaining: Optional[int] = None
    status_message: str = ""
    requires_alert: bool = False
    is_reminder: bool = False
    is_critical: bool = False
    confidence: str = "medium"
    extraction_notes: str = ""


class MedicineCreate(BaseModel):
    role: RoleType
    tablet_name: str = Field(..., min_length=1, max_length=200)
    batch_number: str = Field(default="", max_length=120)
    qr_or_serial_text: str = Field(default="", max_length=250)
    expiry_date: str = Field(..., description="Expiry date in YYYY-MM-DD format")
    contact_email: str = Field(default="", max_length=200)
    contact_phone: str = Field(default="", max_length=40)
    auto_alert: bool = Field(
        default=True,
        description="Automatically dispatch alerts when saving an expired or near-expiry medicine",
    )

    @field_validator("tablet_name", "batch_number", "qr_or_serial_text", "contact_email", "contact_phone")
    @classmethod
    def strip_strings(cls, v: str) -> str:
        return v.strip()


class MedicineRecord(BaseModel):
    id: str
    role: RoleType
    tablet_name: str
    batch_number: str = ""
    qr_or_serial_text: str = ""
    expiry_date: str
    contact_email: str = ""
    contact_phone: str = ""
    created_at: str
    status: ExpiryStatusType
    days_remaining: int
    status_message: str
    requires_alert: bool
    is_reminder: bool = False
    is_critical: bool = False
    auto_alert_sent: Optional[bool] = None
    auto_alert_message: Optional[str] = None


class ChannelDeliveryResult(BaseModel):
    channel: Literal["email", "whatsapp", "sms"]
    status: Literal["sent", "skipped", "error"]
    recipient: str = ""
    detail: str = ""


class AlertResponse(BaseModel):
    record_id: str
    tablet_name: str
    role: RoleType
    expiry_date: str
    expiry_status: ExpiryStatusType
    days_remaining: int
    channels: list[ChannelDeliveryResult]
    any_sent: bool
    message: str


class DailyCheckResponse(BaseModel):
    checked_at: str
    total_records: int
    eligible_alerts: int
    alerts_dispatched: int
    results: list[AlertResponse]


class AlertsSummaryResponse(BaseModel):
    total_records: int
    expired_count: int
    expiring_soon_count: int
    safe_count: int
    urgent_count: int
    urgent_records: list[MedicineRecord]
