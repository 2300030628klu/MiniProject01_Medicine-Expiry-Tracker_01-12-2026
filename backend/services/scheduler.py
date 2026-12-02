import logging
from datetime import date, datetime, timezone
from typing import Optional

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

from config import Settings, get_settings
from models import AlertResponse, DailyCheckResponse
from services.alerts import dispatch_medicine_alert
from services.database import MedicineRepository

logger = logging.getLogger(__name__)

# Tracks (record_id, iso_date) pairs already auto-emailed today by periodic monitors
_SENT_CRITICAL_TODAY: set[tuple[str, str]] = set()
_SENT_REMINDER_TODAY: set[tuple[str, str]] = set()


def run_daily_expiry_check(
    repo: MedicineRepository,
    settings: Optional[Settings] = None,
) -> DailyCheckResponse:
    """
    Scans all stored medicines (Shopkeeper & Patient Box, FEFO sorted) and dispatches
    real Gmail SMTP & Twilio alerts for every medicine that is EXPIRED or EXPIRING_SOON (<=60 days).
    """
    active_settings = settings or get_settings()
    all_records = repo.list_records()
    eligible = [
        rec
        for rec in all_records
        if rec.requires_alert and (rec.contact_email or rec.contact_phone)
    ]

    results: list[AlertResponse] = []
    dispatched = 0

    for record in eligible:
        outcome = dispatch_medicine_alert(record, active_settings)
        results.append(outcome)
        if outcome.any_sent:
            dispatched += 1

    checked_at = datetime.now(timezone.utc).isoformat()
    logger.info(
        "Daily expiry check completed at %s: %d total, %d eligible alerts, %d dispatched.",
        checked_at,
        len(all_records),
        len(eligible),
        dispatched,
    )

    return DailyCheckResponse(
        checked_at=checked_at,
        total_records=len(all_records),
        eligible_alerts=len(eligible),
        alerts_dispatched=dispatched,
        results=results,
    )


def run_critical_expiry_check(
    repo: MedicineRepository,
    settings: Optional[Settings] = None,
    deduplicate_today: bool = False,
) -> DailyCheckResponse:
    """
    Automatically sends urgent email alerts for all medicines expiring within <=10 days
    (or already expired) across BOTH Shopkeeper Portal and Patient Box.
    """
    active_settings = settings or get_settings()
    today_key = date.today().isoformat()
    all_records = repo.list_records()
    eligible = [
        rec
        for rec in all_records
        if rec.days_remaining <= active_settings.critical_alert_days
        and (rec.contact_email or rec.contact_phone)
    ]

    results: list[AlertResponse] = []
    dispatched = 0

    for record in eligible:
        dedup_key = (record.id, today_key)
        if deduplicate_today and dedup_key in _SENT_CRITICAL_TODAY:
            continue
        outcome = dispatch_medicine_alert(record, active_settings)
        results.append(outcome)
        if outcome.any_sent:
            dispatched += 1
            _SENT_CRITICAL_TODAY.add(dedup_key)

    checked_at = datetime.now(timezone.utc).isoformat()
    logger.info(
        "Critical <=%d-day check completed at %s: %d total, %d critical (Shopkeeper & Patient), %d dispatched.",
        active_settings.critical_alert_days,
        checked_at,
        len(all_records),
        len(eligible),
        dispatched,
    )

    return DailyCheckResponse(
        checked_at=checked_at,
        total_records=len(all_records),
        eligible_alerts=len(eligible),
        alerts_dispatched=dispatched,
        results=results,
    )


def run_reminder_expiry_check(
    repo: MedicineRepository,
    settings: Optional[Settings] = None,
    deduplicate_today: bool = False,
) -> DailyCheckResponse:
    """
    Automatically sends reminder emails for all medicines expiring within <=30 days
    (including <=10 days critical & expired) across BOTH Shopkeeper Portal and Patient Box.
    """
    active_settings = settings or get_settings()
    today_key = date.today().isoformat()
    all_records = repo.list_records()
    eligible = [
        rec
        for rec in all_records
        if rec.days_remaining <= active_settings.reminder_alert_days
        and (rec.contact_email or rec.contact_phone)
    ]

    results: list[AlertResponse] = []
    dispatched = 0

    for record in eligible:
        dedup_key = (record.id, today_key)
        if deduplicate_today and dedup_key in _SENT_REMINDER_TODAY:
            continue
        outcome = dispatch_medicine_alert(record, active_settings)
        results.append(outcome)
        if outcome.any_sent:
            dispatched += 1
            _SENT_REMINDER_TODAY.add(dedup_key)

    checked_at = datetime.now(timezone.utc).isoformat()
    logger.info(
        "Reminder <=%d-day check completed at %s: %d total, %d eligible (Shopkeeper & Patient), %d dispatched.",
        active_settings.reminder_alert_days,
        checked_at,
        len(all_records),
        len(eligible),
        dispatched,
    )

    return DailyCheckResponse(
        checked_at=checked_at,
        total_records=len(all_records),
        eligible_alerts=len(eligible),
        alerts_dispatched=dispatched,
        results=results,
    )


def create_daily_scheduler(
    repo: MedicineRepository,
    settings: Settings,
) -> AsyncIOScheduler:
    scheduler = AsyncIOScheduler()
    # 1. Full daily check (all expired & <=60-day medicines across both portals)
    scheduler.add_job(
        run_daily_expiry_check,
        trigger=CronTrigger(hour=settings.alert_cron_hour, minute=settings.alert_cron_minute),
        args=[repo, None],
        id="medtrack_daily_expiry_alerts",
        name="MedTrack AI Daily Expiry Alert Dispatcher",
        replace_existing=True,
    )
    # 2. Automatic <=30-day reminder & <=10-day critical monitor across both Shopkeeper & Patient Box (deduplicated once/day)
    scheduler.add_job(
        run_reminder_expiry_check,
        trigger=IntervalTrigger(hours=6),
        args=[repo, None, True],
        id="medtrack_reminder_30d_alerts",
        name="MedTrack AI Automated <=30-Day Reminder & <=10-Day Critical Monitor",
        replace_existing=True,
    )
    return scheduler
