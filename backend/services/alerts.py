import logging
import re
import smtplib
import ssl
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

import httpx

from config import Settings
from models import AlertResponse, ChannelDeliveryResult, MedicineRecord

logger = logging.getLogger(__name__)


def _normalize_phone_e164(phone: str) -> str:
    cleaned = re.sub(r"[\s\-()]", "", phone.strip())
    if cleaned.startswith("whatsapp:"):
        cleaned = cleaned[len("whatsapp:"):]
    if cleaned and not cleaned.startswith("+"):
        cleaned = "+" + cleaned
    return cleaned


def _build_alert_copy(record: MedicineRecord) -> tuple[str, str, str]:
    """Returns (subject, plain_text_body, html_body) customized by role and expiry severity."""
    if record.status == "EXPIRED":
        severity_label = "EXPIRED ALERT"
        accent_color = "#dc2626"
        bg_tint = "#fef2f2"
        if record.role == "shopkeeper":
            action_text = (
                "IMMEDIATE QUARANTINE REQUIRED: Remove this batch from retail shelves immediately "
                "and process supplier return or regulatory disposal."
            )
        else:
            action_text = (
                "DO NOT CONSUME: This medicine is past its expiry date. Discard safely and consult "
                "your doctor or pharmacist for a fresh pack."
            )
    elif record.status == "EXPIRING_SOON" and record.days_remaining <= 10:
        day_label = "TODAY" if record.days_remaining == 0 else f"IN {record.days_remaining} DAYS"
        severity_label = f"URGENT ≤10 DAYS ALERT — EXPIRING {day_label}"
        accent_color = "#ea580c"
        bg_tint = "#fff7ed"
        if record.role == "shopkeeper":
            action_text = (
                "CRITICAL SHOPKEEPER ALERT (≤10 DAYS LEFT): Immediately pull this batch for final "
                "FEFO clearance or supplier return before it expires and becomes unsellable."
            )
        else:
            action_text = (
                "CRITICAL PATIENT BOX ALERT (≤10 DAYS LEFT): This home medicine is about to expire. "
                "Do NOT consume after the expiry date and arrange a fresh replacement immediately."
            )
    elif record.status == "EXPIRING_SOON" and record.days_remaining <= 30:
        severity_label = f"30-DAY EXPIRY REMINDER — {record.days_remaining} DAYS LEFT"
        accent_color = "#d97706"
        bg_tint = "#fffbeb"
        if record.role == "shopkeeper":
            action_text = (
                "SHOPKEEPER 30-DAY REMINDER: This batch expires within 30 days. Move it to front-of-shelf "
                "FEFO priority, offer clearance discounts, or initiate distributor return before loss."
            )
        else:
            action_text = (
                "PATIENT BOX 30-DAY REMINDER: This home medicine expires within 30 days. Check if you "
                "still need it, avoid using past the expiry date, and plan a fresh refill soon."
            )
    elif record.status == "EXPIRING_SOON":
        severity_label = f"EXPIRING IN {record.days_remaining} DAYS"
        accent_color = "#d97706"
        bg_tint = "#fffbeb"
        if record.role == "shopkeeper":
            action_text = (
                "FEFO PRIORITY ACTION: Move this batch to front-of-shelf stock for immediate sale, "
                "or initiate distributor return before financial loss."
            )
        else:
            action_text = (
                "HOME CABINET REMINDER: This medicine will expire soon. Check if you still need it "
                "and arrange a timely refill before the expiry date."
            )
    else:
        severity_label = "EXPIRY STATUS REPORT"
        accent_color = "#059669"
        bg_tint = "#ecfdf5"
        action_text = (
            "Status check confirmed: This medicine currently has more than 60 days remaining before expiry."
        )

    portal_label = "Shopkeeper FEFO Portal" if record.role == "shopkeeper" else "Patient Home Medicine Box"
    subject = f"[MedTrack AI — {severity_label}] {record.tablet_name} (Exp: {record.expiry_date})"

    plain_text = (
        f"MedTrack AI — {severity_label}\n"
        f"Portal: {portal_label}\n"
        f"Medicine: {record.tablet_name}\n"
        f"Batch / Mfg Code: {record.batch_number or 'N/A'}\n"
        f"QR / Serial ID: {record.qr_or_serial_text or 'N/A'}\n"
        f"Expiry Date: {record.expiry_date} ({record.status_message})\n\n"
        f"Recommended Action:\n{action_text}\n\n"
        f"— Automated Notification from MedTrack AI"
    )

    html_body = f"""
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 580px; margin: 0 auto; color: #0f172a; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
      <div style="background: {accent_color}; color: #ffffff; padding: 18px 24px;">
        <div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.9;">MedTrack AI • {portal_label}</div>
        <h2 style="margin: 6px 0 0; font-size: 20px;">{severity_label}: {record.tablet_name}</h2>
      </div>
      <div style="padding: 22px 24px; background: #ffffff;">
        <div style="background: {bg_tint}; border-left: 4px solid {accent_color}; padding: 12px 14px; border-radius: 6px; margin-bottom: 18px; font-size: 14px;">
          <strong>{record.status_message}</strong>
        </div>
        <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin-bottom: 18px;">
          <tr>
            <td style="padding: 8px 0; color: #64748b; width: 40%;">Tablet Name</td>
            <td style="padding: 8px 0; font-weight: 600;">{record.tablet_name}</td>
          </tr>
          <tr style="border-top: 1px solid #f1f5f9;">
            <td style="padding: 8px 0; color: #64748b;">Batch / Mfg Code</td>
            <td style="padding: 8px 0; font-family: monospace;">{record.batch_number or 'Not recorded'}</td>
          </tr>
          <tr style="border-top: 1px solid #f1f5f9;">
            <td style="padding: 8px 0; color: #64748b;">QR / Serial ID</td>
            <td style="padding: 8px 0; font-family: monospace;">{record.qr_or_serial_text or 'Not recorded'}</td>
          </tr>
          <tr style="border-top: 1px solid #f1f5f9;">
            <td style="padding: 8px 0; color: #64748b;">Expiry Date</td>
            <td style="padding: 8px 0; font-weight: 700; color: {accent_color};">{record.expiry_date}</td>
          </tr>
        </table>
        <p style="margin: 0; font-size: 14px; line-height: 1.5; color: #334155;">
          <strong>Recommended Action:</strong> {action_text}
        </p>
      </div>
      <div style="background: #f8fafc; padding: 12px 24px; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
        Sent automatically by MedTrack AI Medical Expiry &amp; Manufacturing Code Tracking System.
      </div>
    </div>
    """
    return subject, plain_text, html_body


def _send_brevo_http_email(
    record: MedicineRecord,
    recipient: str,
    settings: Settings,
) -> ChannelDeliveryResult:
    """Sends alert email via Brevo HTTPS API (port 443), bypassing cloud SMTP port blocks."""
    subject, plain_text, html_body = _build_alert_copy(record)
    sender_email = settings.effective_brevo_sender
    payload = {
        "sender": {"name": "MedTrack AI", "email": sender_email},
        "to": [{"email": recipient}],
        "subject": subject,
        "htmlContent": html_body,
        "textContent": plain_text,
    }
    headers = {
        "accept": "application/json",
        "content-type": "application/json",
        "api-key": settings.brevo_api_key,
    }

    try:
        resp = httpx.post(
            "https://api.brevo.com/v3/smtp/email",
            json=payload,
            headers=headers,
            timeout=15.0,
        )
        if 200 <= resp.status_code < 300:
            logger.info("Sent Brevo HTTPS alert for record %s to %s", record.id, recipient)
            return ChannelDeliveryResult(
                channel="email",
                status="sent",
                recipient=recipient,
                detail=f"Alert email delivered to {recipient} via Brevo HTTPS API.",
            )

        err_body = resp.text[:300]
        logger.warning("Brevo API returned HTTP %s: %s", resp.status_code, err_body)
        if resp.status_code == 401 and "ip" in err_body.lower():
            detail = (
                "Brevo blocked this server's IP address. In Brevo → Settings → Security → "
                "Authorized IPs, disable IP blocking so Render can send emails."
            )
        else:
            detail = f"Brevo API error (HTTP {resp.status_code}): {err_body}"
        return ChannelDeliveryResult(
            channel="email",
            status="error",
            recipient=recipient,
            detail=detail,
        )
    except Exception as exc:
        logger.exception("Brevo HTTPS email request failed for %s", record.id)
        return ChannelDeliveryResult(
            channel="email",
            status="error",
            recipient=recipient,
            detail=f"Brevo HTTPS error: {exc}",
        )


def _send_gmail_email(record: MedicineRecord, settings: Settings) -> ChannelDeliveryResult:
    recipient = record.contact_email.strip()
    if not recipient:
        return ChannelDeliveryResult(
            channel="email",
            status="skipped",
            recipient="",
            detail="No contact_email saved on this record.",
        )

    # Prefer Brevo HTTPS API (port 443) whenever configured (works on Render Free Tier & locally)
    if settings.has_brevo:
        return _send_brevo_http_email(record, recipient, settings)

    if not settings.has_gmail:
        return ChannelDeliveryResult(
            channel="email",
            status="skipped",
            recipient=recipient,
            detail=(
                "Email provider not configured. Set BREVO_API_KEY (recommended for Render) or "
                "GMAIL_ADDRESS + GMAIL_APP_PASSWORD (for localhost)."
            ),
        )

    app_password = settings.gmail_app_password.replace(" ", "")
    subject, plain_text, html_body = _build_alert_copy(record)
    msg = MIMEMultipart("alternative")
    msg["From"] = f"MedTrack AI <{settings.gmail_address}>"
    msg["To"] = recipient
    msg["Subject"] = subject
    msg.attach(MIMEText(plain_text, "plain", "utf-8"))
    msg.attach(MIMEText(html_body, "html", "utf-8"))

    def _deliver_starttls() -> None:
        with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=15) as server:
            server.ehlo()
            server.starttls(context=ssl.create_default_context())
            server.ehlo()
            try:
                server.login(settings.gmail_address, app_password)
            except smtplib.SMTPServerDisconnected as exc:
                # Gmail disconnects after returning 534 (Application-specific password required)
                # when smtplib retries AUTH LOGIN after AUTH PLAIN fails.
                raise smtplib.SMTPAuthenticationError(
                    534,
                    b"5.7.9 Application-specific password required. Use a 16-character Google App Password.",
                ) from exc
            server.send_message(msg)

    def _deliver_ssl() -> None:
        with smtplib.SMTP_SSL(settings.smtp_host, 465, timeout=10) as server:
            server.login(settings.gmail_address, app_password)
            server.send_message(msg)

    try:
        try:
            _deliver_starttls()
        except OSError:
            logger.info("Port %s unreachable; retrying Gmail via SMTP_SSL port 465", settings.smtp_port)
            _deliver_ssl()
        logger.info("Sent Gmail alert for record %s to %s", record.id, recipient)
        return ChannelDeliveryResult(
            channel="email",
            status="sent",
            recipient=recipient,
            detail=f"Alert email delivered to {recipient} via Gmail SMTP.",
        )
    except smtplib.SMTPAuthenticationError as exc:
        logger.warning("Gmail SMTP authentication failed for %s: %s", settings.gmail_address, exc)
        return ChannelDeliveryResult(
            channel="email",
            status="error",
            recipient=recipient,
            detail=(
                "Gmail requires a 16-character Google App Password (your regular Gmail password "
                "cannot be used for SMTP). Generate one at https://myaccount.google.com/apppasswords, "
                "paste it into GMAIL_APP_PASSWORD in backend/.env, and save."
            ),
        )
    except Exception as exc:
        logger.exception("Gmail SMTP send failed for %s", record.id)
        err_str = str(exc)
        if "101" in err_str or "unreachable" in err_str.lower():
            detail = (
                "Cloud host blocked Gmail SMTP port 587 ([Errno 101] Network is unreachable). "
                "Add BREVO_API_KEY in Render → medtrack-ai → Environment and redeploy to send emails over HTTPS."
            )
        else:
            detail = f"Gmail SMTP error: {exc}"
        return ChannelDeliveryResult(
            channel="email",
            status="error",
            recipient=recipient,
            detail=detail,
        )


def _send_twilio_messages(record: MedicineRecord, settings: Settings) -> list[ChannelDeliveryResult]:
    recipient_raw = record.contact_phone.strip()
    if not recipient_raw:
        return [
            ChannelDeliveryResult(
                channel="whatsapp",
                status="skipped",
                recipient="",
                detail="No contact_phone saved on this record.",
            ),
            ChannelDeliveryResult(
                channel="sms",
                status="skipped",
                recipient="",
                detail="No contact_phone saved on this record.",
            ),
        ]

    e164_phone = _normalize_phone_e164(recipient_raw)
    if not settings.has_twilio:
        return [
            ChannelDeliveryResult(
                channel="whatsapp",
                status="skipped",
                recipient=e164_phone,
                detail="Twilio credentials are not configured in backend/.env.",
            ),
            ChannelDeliveryResult(
                channel="sms",
                status="skipped",
                recipient=e164_phone,
                detail="Twilio credentials are not configured in backend/.env.",
            ),
        ]

    _, plain_text, _ = _build_alert_copy(record)
    results: list[ChannelDeliveryResult] = []

    try:
        from twilio.rest import Client

        client = Client(settings.twilio_account_sid, settings.twilio_auth_token)
    except Exception as exc:
        logger.exception("Failed to initialize Twilio client")
        return [
            ChannelDeliveryResult(
                channel="whatsapp",
                status="error",
                recipient=e164_phone,
                detail=f"Twilio client initialization error: {exc}",
            ),
            ChannelDeliveryResult(
                channel="sms",
                status="error",
                recipient=e164_phone,
                detail=f"Twilio client initialization error: {exc}",
            ),
        ]

    # WhatsApp channel
    if settings.twilio_whatsapp_from:
        wa_from = settings.twilio_whatsapp_from
        if not wa_from.startswith("whatsapp:"):
            wa_from = f"whatsapp:{wa_from}"
        try:
            wa_msg = client.messages.create(
                body=plain_text,
                from_=wa_from,
                to=f"whatsapp:{e164_phone}",
            )
            results.append(
                ChannelDeliveryResult(
                    channel="whatsapp",
                    status="sent",
                    recipient=e164_phone,
                    detail=f"WhatsApp alert queued (SID: {wa_msg.sid}).",
                )
            )
        except Exception as exc:
            logger.exception("Twilio WhatsApp send failed for %s", record.id)
            results.append(
                ChannelDeliveryResult(
                    channel="whatsapp",
                    status="error",
                    recipient=e164_phone,
                    detail=f"Twilio WhatsApp error: {exc}",
                )
            )
    else:
        results.append(
            ChannelDeliveryResult(
                channel="whatsapp",
                status="skipped",
                recipient=e164_phone,
                detail="TWILIO_WHATSAPP_FROM is not configured.",
            )
        )

    # SMS channel
    if settings.twilio_sms_from:
        try:
            sms_msg = client.messages.create(
                body=plain_text,
                from_=settings.twilio_sms_from,
                to=e164_phone,
            )
            results.append(
                ChannelDeliveryResult(
                    channel="sms",
                    status="sent",
                    recipient=e164_phone,
                    detail=f"SMS alert queued (SID: {sms_msg.sid}).",
                )
            )
        except Exception as exc:
            logger.exception("Twilio SMS send failed for %s", record.id)
            results.append(
                ChannelDeliveryResult(
                    channel="sms",
                    status="error",
                    recipient=e164_phone,
                    detail=f"Twilio SMS error: {exc}",
                )
            )
    else:
        results.append(
            ChannelDeliveryResult(
                channel="sms",
                status="skipped",
                recipient=e164_phone,
                detail="TWILIO_SMS_FROM is not configured.",
            )
        )

    return results


def send_custom_email(
    recipient: str,
    subject: str,
    plain_body: str,
    settings: Settings,
) -> tuple[bool, str]:
    """Sends a custom plain/HTML email (e.g., AI-drafted Supplier Return Email) via Brevo HTTPS or Gmail SMTP."""
    to_addr = recipient.strip()
    if not to_addr:
        return False, "Recipient email address is required."

    escaped_html = (
        plain_body.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\n", "<br/>")
    )
    html_body = (
        '<div style="font-family: Segoe UI, Arial, sans-serif; max-width: 620px; '
        'color: #0f172a; line-height: 1.6; padding: 20px; border: 1px solid #e2e8f0; border-radius: 10px;">'
        f"{escaped_html}"
        '<hr style="margin-top: 24px; border: none; border-top: 1px solid #e2e8f0;"/>'
        '<div style="font-size: 12px; color: #64748b;">Sent via MedTrack AI Pharmacy FEFO Portal</div>'
        "</div>"
    )

    if settings.has_brevo:
        payload = {
            "sender": {"name": "MedTrack AI Pharmacy", "email": settings.effective_brevo_sender},
            "to": [{"email": to_addr}],
            "subject": subject,
            "htmlContent": html_body,
            "textContent": plain_body,
        }
        headers = {
            "accept": "application/json",
            "content-type": "application/json",
            "api-key": settings.brevo_api_key,
        }
        try:
            resp = httpx.post(
                "https://api.brevo.com/v3/smtp/email",
                json=payload,
                headers=headers,
                timeout=15.0,
            )
            if 200 <= resp.status_code < 300:
                return True, f"Supplier return email sent to {to_addr} via Brevo HTTPS!"
            return False, f"Brevo API error (HTTP {resp.status_code}): {resp.text[:240]}"
        except Exception as exc:
            return False, f"Brevo HTTPS error: {exc}"

    if not settings.has_gmail:
        return False, "No email provider configured (set BREVO_API_KEY or GMAIL_ADDRESS/GMAIL_APP_PASSWORD)."

    app_password = settings.gmail_app_password.replace(" ", "")
    msg = MIMEMultipart("alternative")
    msg["From"] = f"MedTrack AI Pharmacy <{settings.gmail_address}>"
    msg["To"] = to_addr
    msg["Subject"] = subject
    msg.attach(MIMEText(plain_body, "plain", "utf-8"))
    msg.attach(MIMEText(html_body, "html", "utf-8"))
    try:
        with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=15) as server:
            server.ehlo()
            server.starttls(context=ssl.create_default_context())
            server.ehlo()
            server.login(settings.gmail_address, app_password)
            server.send_message(msg)
        return True, f"Supplier return email sent to {to_addr} via Gmail SMTP!"
    except Exception as exc:
        return False, f"Gmail SMTP error: {exc}"


def dispatch_medicine_alert(record: MedicineRecord, settings: Settings) -> AlertResponse:
    """Sends Gmail SMTP email (and Twilio WhatsApp/SMS if a phone number is provided)."""
    email_result = _send_gmail_email(record, settings)
    channels: list[ChannelDeliveryResult] = [email_result]
    if record.contact_phone.strip():
        channels.extend(_send_twilio_messages(record, settings))

    sent_channels = [c for c in channels if c.status == "sent"]
    error_channels = [c for c in channels if c.status == "error"]
    any_sent = len(sent_channels) > 0

    if any_sent:
        if len(sent_channels) == 1 and sent_channels[0].channel == "email":
            message = f"Alert email sent to {sent_channels[0].recipient}!"
        else:
            names = ", ".join(c.channel for c in sent_channels)
            message = f"Alert dispatched via {names}."
    elif error_channels:
        message = error_channels[0].detail
    else:
        message = email_result.detail or (
            "No alert sent — ensure contact email is saved and Gmail credentials are configured in backend/.env."
        )

    return AlertResponse(
        record_id=record.id,
        tablet_name=record.tablet_name,
        role=record.role,
        expiry_date=record.expiry_date,
        expiry_status=record.status,
        days_remaining=record.days_remaining,
        channels=channels,
        any_sent=any_sent,
        message=message,
    )
