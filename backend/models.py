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


# ============================================================================
# AI Clinical & Pharmacy Assistant Models
# ============================================================================

class PatientSafetyRequest(BaseModel):
    patient_age: int = Field(..., ge=0, le=120, description="Patient age in years")
    patient_name: str = Field(default="", max_length=100)
    contact_email: str = Field(default="", max_length=200, description="Isolate analysis to this patient email")
    active_only: bool = Field(
        default=True,
        description="Analyze only active/non-expired medicines for drug interactions and dosage",
    )


class DrugInteractionItem(BaseModel):
    medicine_a: str
    medicine_b: str
    severity: Literal["HIGH", "MODERATE", "LOW"] = "MODERATE"
    explanation: str
    recommendation: str


class AgeDosageItem(BaseModel):
    tablet_name: str
    expiry_status: str = "SAFE"
    age_suitability: Literal["SUITABLE", "CAUTION", "AVOID"] = "CAUTION"
    typical_dose_guidance: str
    timing_and_food: str
    max_daily_note: str
    special_warning: str = ""


class PatientSafetyResponse(BaseModel):
    patient_age: int
    age_group: str
    patient_email: str = ""
    medicines_analyzed: int
    expired_excluded_count: int = 0
    overall_risk: Literal["LOW", "MODERATE", "HIGH"] = "LOW"
    summary: str
    interactions: list[DrugInteractionItem] = Field(default_factory=list)
    duplicate_ingredients: list[str] = Field(default_factory=list)
    age_dosage_guide: list[AgeDosageItem] = Field(default_factory=list)
    disclaimer: str = (
        "AI-generated educational guidance only. Always confirm exact dosages and drug interactions "
        "with a licensed doctor or pharmacist before taking any medicine."
    )


class FefoActionItem(BaseModel):
    tablet_name: str
    batch_number: str = ""
    expiry_date: str = ""
    days_remaining: int = 0
    priority: Literal["IMMEDIATE_QUARANTINE", "SUPPLIER_RETURN", "CLEARANCE_DISCOUNT", "MONITOR"] = "MONITOR"
    suggested_action: str
    suggested_discount: str = ""


class SupplierReturnEmailDraft(BaseModel):
    subject: str
    body: str


class ShopkeeperFefoPlanResponse(BaseModel):
    shopkeeper_email: str = ""
    batches_analyzed: int
    expired_batches: int
    critical_10d_batches: int
    reminder_30d_batches: int
    executive_summary: str
    action_items: list[FefoActionItem] = Field(default_factory=list)
    supplier_return_email: SupplierReturnEmailDraft


class SendSupplierEmailRequest(BaseModel):
    supplier_email: str = Field(..., min_length=5, max_length=200)
    subject: str = Field(..., min_length=3, max_length=240)
    body: str = Field(..., min_length=10, max_length=10000)


class SendSupplierEmailResponse(BaseModel):
    sent: bool
    recipient: str
    detail: str
