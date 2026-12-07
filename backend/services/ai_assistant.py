import json
import logging
import re
from typing import Any

from fastapi import HTTPException

from config import Settings
from models import (
    AgeDosageItem,
    DrugInteractionItem,
    FefoActionItem,
    MedicineRecord,
    PatientSafetyResponse,
    ShopkeeperFefoPlanResponse,
    SupplierReturnEmailDraft,
)

logger = logging.getLogger(__name__)

FALLBACK_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.8-flash",
    "gemini-3.5-flash",
]


def _classify_age_group(age: int) -> str:
    if age < 2:
        return "Infant (<2 yrs)"
    if age < 12:
        return f"Child ({age} yrs)"
    if age < 18:
        return f"Adolescent ({age} yrs)"
    if age < 65:
        return f"Adult ({age} yrs)"
    return f"Senior ({age} yrs)"


def _parse_json_object(raw_text: str) -> dict[str, Any]:
    cleaned = raw_text.strip()
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
        if match:
            try:
                parsed = json.loads(match.group(0))
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                pass
    raise ValueError(f"Non-JSON AI response: {cleaned[:200]}")


def _call_gemini_json(prompt: str, settings: Settings) -> dict[str, Any]:
    if not settings.has_gemini:
        raise HTTPException(
            status_code=503,
            detail="GEMINI_API_KEY is not configured. Add it in backend/.env or Render Environment.",
        )

    candidate_models: list[str] = []
    for m in [settings.gemini_model, *FALLBACK_MODELS]:
        if m and m not in candidate_models:
            candidate_models.append(m)

    raw_text = ""
    last_exc: Exception | None = None
    try:
        from google import genai
        from google.genai import types

        client = genai.Client(api_key=settings.gemini_api_key)
        for model_name in candidate_models:
            try:
                response = client.models.generate_content(
                    model=model_name,
                    contents=prompt,
                    config=types.GenerateContentConfig(
                        temperature=0.2,
                        response_mime_type="application/json",
                    ),
                )
                raw_text = response.text or ""
                if raw_text.strip():
                    break
            except Exception as exc:
                last_exc = exc
                err_str = str(exc)
                if any(code in err_str for code in ("404", "503", "429", "NOT_FOUND", "UNAVAILABLE")):
                    logger.warning("AI assistant model '%s' unavailable; trying next fallback...", model_name)
                    continue
                raise
        else:
            if last_exc is not None:
                raise last_exc
    except Exception as exc:
        logger.exception("Gemini AI assistant request failed")
        raise HTTPException(status_code=502, detail=f"Gemini AI request failed: {exc}") from exc

    try:
        return _parse_json_object(raw_text)
    except ValueError as exc:
        raise HTTPException(status_code=502, detail=f"Could not parse AI response: {exc}") from exc


def analyze_patient_safety_and_dosage(
    records: list[MedicineRecord],
    patient_age: int,
    settings: Settings,
    patient_email: str = "",
    active_only: bool = True,
) -> PatientSafetyResponse:
    """
    Runs Gemini clinical safety analysis on a specific patient's medicines:
    - Drug-drug interactions (strictly on active/non-expired medicines when active_only=True)
    - Duplicate active ingredients
    - Age-appropriate dosage guidance & limits based on patient_age
    """
    age_group = _classify_age_group(patient_age)
    expired_records = [r for r in records if r.status == "EXPIRED"]
    active_records = [r for r in records if r.status != "EXPIRED"] if active_only else list(records)
    expired_excluded = len(expired_records) if active_only else 0
    who_label = f" ({patient_email})" if patient_email else ""

    if not records:
        return PatientSafetyResponse(
            patient_age=patient_age,
            age_group=age_group,
            patient_email=patient_email,
            medicines_analyzed=0,
            expired_excluded_count=0,
            overall_risk="LOW",
            summary=f"No medicines are currently saved in this Patient Box{who_label}. Scan or add medicines to run an AI interaction and age-dosage check.",
            interactions=[],
            duplicate_ingredients=[],
            age_dosage_guide=[],
        )

    if active_only and not active_records:
        return PatientSafetyResponse(
            patient_age=patient_age,
            age_group=age_group,
            patient_email=patient_email,
            medicines_analyzed=0,
            expired_excluded_count=expired_excluded,
            overall_risk="HIGH",
            summary=(
                f"All {expired_excluded} medicine(s) saved for{who_label or ' this patient'} are EXPIRED "
                "and were excluded from dosage guidance. Do NOT consume expired tablets — discard safely "
                "and consult a doctor or pharmacist for fresh replacements."
            ),
            interactions=[],
            duplicate_ingredients=[],
            age_dosage_guide=[],
        )

    med_list_text = "\n".join(
        f"- {r.tablet_name} | Expiry: {r.expiry_date} ({r.status}, {r.days_remaining} days remaining) | Batch: {r.batch_number or 'N/A'}"
        for r in active_records
    )

    prompt = f"""You are MedTrack AI, a clinical pharmacist decision-support assistant.
Analyze ONLY the active (non-expired) medicines in the home Patient Box for patient{who_label} aged {patient_age} years ({age_group}).

Active Medicines for this Patient:
{med_list_text}

Perform THREE checks carefully:
1. Drug-Drug Interactions: Check every pair of medicines for known pharmacological interactions (e.g., additive NSAID toxicity, sedation, blood sugar interactions, antibiotic interactions). Only list real, clinically meaningful interactions (return empty list if none).
2. Duplicate Active Ingredients: Flag if two entries share the same active salt (e.g., two Paracetamol brands or duplicate Metformin).
3. Age-Based Dosage & Suitability Guide: For EVERY medicine in the list, provide clear, conservative, age-appropriate reference dosage limits for age {patient_age} ({age_group}):
   - IMPORTANT: If a medicine is EXPIRED, set age_suitability="AVOID" and warn NOT to consume expired tablets!
   - IMPORTANT: If a medicine strength or formulation (e.g. adult 500mg sustained-release tablet, adult NSAID dose, etc.) is unsuitable or requires pediatric/geriatric weight-based doctor adjustment for age {patient_age}, mark age_suitability="AVOID" or "CAUTION" and explain clearly.
   - Include typical reference dosage frequency, before/after food timing, max daily limit note, and special warnings.

Return ONLY valid JSON matching this exact schema:
{{
  "overall_risk": "LOW | MODERATE | HIGH",
  "summary": "2-sentence plain-English safety summary for this {patient_age}-year-old patient.",
  "interactions": [
    {{
      "medicine_a": "string",
      "medicine_b": "string",
      "severity": "HIGH | MODERATE | LOW",
      "explanation": "string",
      "recommendation": "string"
    }}
  ],
  "duplicate_ingredients": ["string"],
  "age_dosage_guide": [
    {{
      "tablet_name": "string",
      "expiry_status": "EXPIRED | EXPIRING_SOON | SAFE",
      "age_suitability": "SUITABLE | CAUTION | AVOID",
      "typical_dose_guidance": "string (e.g., '1 tablet (400mg) every 6-8 hours as needed' or 'Consult pediatrician for weight-based syrup dose')",
      "timing_and_food": "string (e.g., 'Take after food with water')",
      "max_daily_note": "string (e.g., 'Max 1200mg/day OTC without doctor supervision')",
      "special_warning": "string"
    }}
  ]
}}
No markdown fences. Be concise, accurate, and conservative on safety."""

    data = _call_gemini_json(prompt, settings)

    raw_risk = str(data.get("overall_risk") or "MODERATE").upper()
    if raw_risk not in {"LOW", "MODERATE", "HIGH"}:
        raw_risk = "MODERATE"
    if any(r.status == "EXPIRED" for r in active_records):
        raw_risk = "HIGH"

    interactions: list[DrugInteractionItem] = []
    for item in data.get("interactions") or []:
        if not isinstance(item, dict):
            continue
        sev = str(item.get("severity") or "MODERATE").upper()
        if sev not in {"HIGH", "MODERATE", "LOW"}:
            sev = "MODERATE"
        interactions.append(
            DrugInteractionItem(
                medicine_a=str(item.get("medicine_a") or "").strip(),
                medicine_b=str(item.get("medicine_b") or "").strip(),
                severity=sev,
                explanation=str(item.get("explanation") or "").strip(),
                recommendation=str(item.get("recommendation") or "").strip(),
            )
        )

    dosage_items: list[AgeDosageItem] = []
    for item in data.get("age_dosage_guide") or []:
        if not isinstance(item, dict):
            continue
        suit = str(item.get("age_suitability") or "CAUTION").upper()
        if suit not in {"SUITABLE", "CAUTION", "AVOID"}:
            suit = "CAUTION"
        dosage_items.append(
            AgeDosageItem(
                tablet_name=str(item.get("tablet_name") or "").strip(),
                expiry_status=str(item.get("expiry_status") or "SAFE").upper(),
                age_suitability=suit,
                typical_dose_guidance=str(item.get("typical_dose_guidance") or "").strip(),
                timing_and_food=str(item.get("timing_and_food") or "").strip(),
                max_daily_note=str(item.get("max_daily_note") or "").strip(),
                special_warning=str(item.get("special_warning") or "").strip(),
            )
        )

    duplicates = [str(d).strip() for d in (data.get("duplicate_ingredients") or []) if str(d).strip()]

    return PatientSafetyResponse(
        patient_age=patient_age,
        age_group=age_group,
        patient_email=patient_email,
        medicines_analyzed=len(active_records),
        expired_excluded_count=expired_excluded,
        overall_risk=raw_risk,
        summary=str(data.get("summary") or "AI safety and age-dosage analysis completed.").strip(),
        interactions=interactions,
        duplicate_ingredients=duplicates,
        age_dosage_guide=dosage_items,
    )


def generate_shopkeeper_fefo_plan(
    records: list[MedicineRecord],
    pharmacy_name: str,
    settings: Settings,
    shopkeeper_email: str = "",
) -> ShopkeeperFefoPlanResponse:
    """
    Generates an AI-driven FEFO (First-Expired, First-Out) inventory action plan
    plus a ready-to-send Supplier Return / Credit-Note email draft for the selected shopkeeper.
    """
    expired = [r for r in records if r.status == "EXPIRED"]
    crit_10 = [r for r in records if r.status == "EXPIRING_SOON" and r.days_remaining <= 10]
    rem_30 = [r for r in records if r.status == "EXPIRING_SOON" and 10 < r.days_remaining <= 30]

    if not records:
        return ShopkeeperFefoPlanResponse(
            shopkeeper_email=shopkeeper_email,
            batches_analyzed=0,
            expired_batches=0,
            critical_10d_batches=0,
            reminder_30d_batches=0,
            executive_summary="No inventory batches are currently stored for this shopkeeper. Scan medicine stock to generate an AI FEFO action plan.",
            action_items=[],
            supplier_return_email=SupplierReturnEmailDraft(
                subject="Supplier Return Request — No Urgent Batches",
                body="There are currently no expired or near-expiry batches to return.",
            ),
        )

    stock_lines = "\n".join(
        f"- {r.tablet_name} | Batch: {r.batch_number or 'N/A'} | Serial/QR: {r.qr_or_serial_text or 'N/A'} | Expiry: {r.expiry_date} ({r.status}, {r.days_remaining} days)"
        for r in records
    )
    sender_org = shopkeeper_email.strip() or pharmacy_name.strip() or "MedTrack Pharmacy"

    prompt = f"""You are MedTrack AI, an expert retail pharmacy FEFO (First-Expired, First-Out) inventory strategist.
Analyze this pharmacy inventory for "{sender_org}":

{stock_lines}

Produce:
1. executive_summary: Crisp 2-sentence business summary highlighting immediate expiry loss risks and recommended priority order.
2. action_items: For EVERY batch above (ordered most urgent first), assign:
   - priority: "IMMEDIATE_QUARANTINE" (if expired), "SUPPLIER_RETURN" (if <=10 days or eligible for return), "CLEARANCE_DISCOUNT" (if 11-60 days left), or "MONITOR" (if >60 days SAFE)
   - suggested_action: Specific 1-sentence pharmacy action (shelf placement, return claim, or clearance)
   - suggested_discount: e.g. "Do not sell", "Return / 25-30% clearance", "10-15% FEFO promo", or "Standard MRP"
3. supplier_return_email: Draft a professional, ready-to-send distributor/supplier return & credit-note request email covering all EXPIRED and near-expiry (<=60 days) batches with their exact Tablet Names, Batch Numbers, Serial IDs, and Expiry Dates, signed by "{sender_org}".

Return ONLY valid JSON matching this exact schema:
{{
  "executive_summary": "string",
  "action_items": [
    {{
      "tablet_name": "string",
      "batch_number": "string",
      "expiry_date": "YYYY-MM-DD",
      "days_remaining": 0,
      "priority": "IMMEDIATE_QUARANTINE | SUPPLIER_RETURN | CLEARANCE_DISCOUNT | MONITOR",
      "suggested_action": "string",
      "suggested_discount": "string"
    }}
  ],
  "supplier_return_email": {{
    "subject": "string",
    "body": "string (plain text email with line breaks)"
  }}
}}
No markdown fences."""

    data = _call_gemini_json(prompt, settings)

    action_items: list[FefoActionItem] = []
    valid_priorities = {"IMMEDIATE_QUARANTINE", "SUPPLIER_RETURN", "CLEARANCE_DISCOUNT", "MONITOR"}
    for item in data.get("action_items") or []:
        if not isinstance(item, dict):
            continue
        prio = str(item.get("priority") or "MONITOR").upper()
        if prio not in valid_priorities:
            prio = "MONITOR"
        try:
            days = int(item.get("days_remaining", 0))
        except (TypeError, ValueError):
            days = 0
        action_items.append(
            FefoActionItem(
                tablet_name=str(item.get("tablet_name") or "").strip(),
                batch_number=str(item.get("batch_number") or "").strip(),
                expiry_date=str(item.get("expiry_date") or "").strip(),
                days_remaining=days,
                priority=prio,
                suggested_action=str(item.get("suggested_action") or "").strip(),
                suggested_discount=str(item.get("suggested_discount") or "").strip(),
            )
        )

    draft_raw = data.get("supplier_return_email") or {}
    draft = SupplierReturnEmailDraft(
        subject=str(draft_raw.get("subject") or f"Urgent Batch Return & Credit Note Request — {sender_org}").strip(),
        body=str(draft_raw.get("body") or "Please arrange collection for near-expiry / expired batches.").strip(),
    )

    return ShopkeeperFefoPlanResponse(
        shopkeeper_email=shopkeeper_email,
        batches_analyzed=len(records),
        expired_batches=len(expired),
        critical_10d_batches=len(crit_10),
        reminder_30d_batches=len(rem_30),
        executive_summary=str(data.get("executive_summary") or "FEFO inventory analysis complete.").strip(),
        action_items=action_items,
        supplier_return_email=draft,
    )
