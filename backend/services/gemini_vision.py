import io
import json
import logging
import re
from typing import Any

from fastapi import HTTPException
from PIL import Image, UnidentifiedImageError

from config import Settings
from models import ScanResponse
from services.expiry import evaluate_expiry

logger = logging.getLogger(__name__)

EXTRACTION_PROMPT = """You are MedTrack AI, a specialized pharmaceutical packaging & blister-strip vision scanner.
Inspect the provided image of a tablet packet, medicine box, bottle label, or blister strip and extract:
1. tablet_name: Brand and/or generic medicine name with dosage strength if visible (e.g., "Dolo 650mg Paracetamol", "Amoxicillin 500mg").
2. batch_number: Manufacturing / Batch / Lot code (often labeled B.No., Batch No., LOT, Mfg Code).
3. qr_or_serial_text: Any visible QR payload, DataMatrix string, GTIN, NDC, barcode digits, or Serial ID (S/N, Sr.No.). Leave empty string if not visible.
4. expiry_date: Normalized ISO date YYYY-MM-DD. IMPORTANT: If only month and year are printed (e.g., "EXP 08/2027" or "AUG 27"), return the LAST day of that month (e.g., "2027-08-31"). Return null if completely unreadable.
5. raw_expiry_text: Exact expiry text as printed on the packet (e.g., "EXP: 08/2027"). Return null if not found.
6. confidence: "high", "medium", or "low" based on print clarity.
7. extraction_notes: Brief 1-sentence note on what was read or any glare/blur issues.

Return ONLY valid JSON matching this exact object schema:
{
  "tablet_name": "string",
  "batch_number": "string",
  "qr_or_serial_text": "string",
  "expiry_date": "YYYY-MM-DD or null",
  "raw_expiry_text": "string or null",
  "confidence": "high | medium | low",
  "extraction_notes": "string"
}
Do not wrap in markdown code fences. Do not invent values that are not visible."""


def _prepare_image(image_bytes: bytes) -> tuple[bytes, str]:
    """Validates image bytes and gently downscales oversized camera photos for fast vision inference."""
    try:
        with Image.open(io.BytesIO(image_bytes)) as img:
            img = img.convert("RGB")
            max_dim = 1600
            if max(img.size) > max_dim:
                img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=90)
            return buf.getvalue(), "image/jpeg"
    except UnidentifiedImageError as exc:
        raise HTTPException(
            status_code=400,
            detail="Uploaded file is not a valid image. Please capture a photo or upload a JPG/PNG/WebP image.",
        ) from exc


def _parse_json_response(raw_text: str) -> dict[str, Any]:
    cleaned = raw_text.strip()
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        data = json.loads(cleaned)
        if isinstance(data, dict):
            return data
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
        if match:
            try:
                data = json.loads(match.group(0))
                if isinstance(data, dict):
                    return data
            except json.JSONDecodeError:
                pass
    raise ValueError(f"Gemini returned non-JSON payload: {cleaned[:200]}")


def scan_medicine_image(image_bytes: bytes, settings: Settings) -> ScanResponse:
    """Sends a medicine packet image to Gemini Vision AI and evaluates expiry safety."""
    if not image_bytes:
        raise HTTPException(status_code=400, detail="Empty image payload.")

    if not settings.has_gemini:
        raise HTTPException(
            status_code=503,
            detail=(
                "GEMINI_API_KEY is not configured on the backend. "
                "Add GEMINI_API_KEY to backend/.env and restart FastAPI to enable Gemini Vision scanning."
            ),
        )

    prepared_bytes, mime_type = _prepare_image(image_bytes)

    fallback_models = [
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-3.8-flash",
        "gemini-3.5-flash",
    ]
    candidate_models: list[str] = []
    for m in [settings.gemini_model, *fallback_models]:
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
                    contents=[
                        types.Part.from_bytes(data=prepared_bytes, mime_type=mime_type),
                        EXTRACTION_PROMPT,
                    ],
                    config=types.GenerateContentConfig(
                        temperature=0.1,
                        response_mime_type="application/json",
                    ),
                )
                raw_text = response.text or ""
                if raw_text.strip():
                    if model_name != settings.gemini_model:
                        logger.info("Gemini Vision succeeded via fallback model '%s'", model_name)
                    break
            except Exception as exc:
                last_exc = exc
                err_str = str(exc)
                # Retry next fallback model on deprecated (404), high demand (503), or quota spike (429)
                if any(code in err_str for code in ("404", "503", "429", "NOT_FOUND", "UNAVAILABLE")):
                    logger.warning("Model '%s' unavailable (%s); trying next fallback...", model_name, err_str[:120])
                    continue
                raise
        else:
            if last_exc is not None:
                raise last_exc
    except Exception as exc:
        logger.exception("Gemini Vision API request failed")
        raise HTTPException(
            status_code=502,
            detail=f"Gemini Vision AI request failed: {exc}",
        ) from exc

    try:
        extracted = _parse_json_response(raw_text)
    except ValueError as exc:
        logger.warning("Failed to parse Gemini JSON: %s", exc)
        raise HTTPException(
            status_code=502,
            detail="Gemini Vision returned an unreadable response. Please retake a clearer photo.",
        ) from exc

    raw_expiry = extracted.get("raw_expiry_text")
    candidate_expiry = extracted.get("expiry_date") or raw_expiry
    evaluation = evaluate_expiry(
        candidate_expiry,
        warning_days=settings.expiry_warning_days,
        reminder_days=settings.reminder_alert_days,
        critical_days=settings.critical_alert_days,
    )

    return ScanResponse(
        tablet_name=str(extracted.get("tablet_name") or "").strip(),
        batch_number=str(extracted.get("batch_number") or "").strip(),
        qr_or_serial_text=str(extracted.get("qr_or_serial_text") or "").strip(),
        expiry_date=evaluation.expiry_date,
        raw_expiry_text=str(raw_expiry).strip() if raw_expiry else None,
        status=evaluation.status,
        days_remaining=evaluation.days_remaining,
        status_message=evaluation.status_message,
        requires_alert=evaluation.requires_alert,
        is_reminder=evaluation.is_reminder,
        is_critical=evaluation.is_critical,
        confidence=str(extracted.get("confidence") or "medium").lower(),
        extraction_notes=str(extracted.get("extraction_notes") or "").strip(),
    )
