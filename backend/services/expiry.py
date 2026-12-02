import calendar
import re
from dataclasses import dataclass
from datetime import date, datetime
from typing import Literal, Optional

MONTH_MAP = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}


@dataclass(frozen=True)
class ExpiryEvaluation:
    expiry_date: Optional[str]
    status: Literal["SAFE", "EXPIRING_SOON", "EXPIRED", "UNKNOWN"]
    days_remaining: Optional[int]
    status_message: str
    requires_alert: bool
    is_reminder: bool = False
    is_critical: bool = False


def _last_day_of_month(year: int, month: int) -> date:
    last_day = calendar.monthrange(year, month)[1]
    return date(year, month, last_day)


def _expand_year(year_str: str) -> int:
    year = int(year_str)
    if len(year_str) == 2:
        return 2000 + year
    return year


def normalize_expiry_date(raw_value: Optional[str]) -> Optional[str]:
    """
    Normalizes common pharmaceutical expiry formats into ISO YYYY-MM-DD.
    Supports:
      - YYYY-MM-DD
      - DD/MM/YYYY, DD-MM-YYYY
      - MM/YYYY, MM-YYYY, MM/YY, MM-YY (resolves to last day of that month)
      - YYYY/MM, YYYY-MM (resolves to last day of that month)
      - MON YYYY, MON-YYYY, MON/YY (e.g., AUG 2027, OCT 26)
    """
    if not raw_value:
        return None

    cleaned = raw_value.strip()
    cleaned = re.sub(r"(?i)^(exp\.?|expiry|use\s*by|best\s*before)\s*[:\-]?\s*", "", cleaned).strip()
    if not cleaned:
        return None

    # 1. Exact ISO YYYY-MM-DD
    iso_match = re.fullmatch(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", cleaned)
    if iso_match:
        y, m, d = int(iso_match.group(1)), int(iso_match.group(2)), int(iso_match.group(3))
        try:
            return date(y, m, d).isoformat()
        except ValueError:
            return None

    # 2. DD/MM/YYYY or DD-MM-YYYY
    dmy_match = re.fullmatch(r"(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})", cleaned)
    if dmy_match:
        first, second, year = int(dmy_match.group(1)), int(dmy_match.group(2)), int(dmy_match.group(3))
        # Prefer DD/MM/YYYY unless second > 12 (MM/DD/YYYY)
        if second <= 12 and first <= 31:
            try:
                return date(year, second, first).isoformat()
            except ValueError:
                pass
        if first <= 12 and second <= 31:
            try:
                return date(year, first, second).isoformat()
            except ValueError:
                pass

    # 3. YYYY-MM or YYYY/MM -> last day of month
    ym_match = re.fullmatch(r"(\d{4})[-/.](\d{1,2})", cleaned)
    if ym_match:
        y, m = int(ym_match.group(1)), int(ym_match.group(2))
        if 1 <= m <= 12:
            return _last_day_of_month(y, m).isoformat()

    # 4. MM/YYYY or MM/YY -> last day of month (most common on tablet strips)
    my_match = re.fullmatch(r"(\d{1,2})[-/.](\d{2}|\d{4})", cleaned)
    if my_match:
        m = int(my_match.group(1))
        y = _expand_year(my_match.group(2))
        if 1 <= m <= 12:
            return _last_day_of_month(y, m).isoformat()

    # 5. Text month formats: "AUG 2027", "OCT-26", "15 AUG 2027"
    d_mon_y = re.fullmatch(r"(\d{1,2})[\s\-/.]+([A-Za-z]+)[\s\-/.]+(\d{2}|\d{4})", cleaned)
    if d_mon_y:
        day = int(d_mon_y.group(1))
        month = MONTH_MAP.get(d_mon_y.group(2).lower())
        year = _expand_year(d_mon_y.group(3))
        if month:
            try:
                return date(year, month, day).isoformat()
            except ValueError:
                return None

    mon_y = re.fullmatch(r"([A-Za-z]+)[\s\-/.]+(\d{2}|\d{4})", cleaned)
    if mon_y:
        month = MONTH_MAP.get(mon_y.group(1).lower())
        year = _expand_year(mon_y.group(2))
        if month:
            return _last_day_of_month(year, month).isoformat()

    # 6. Fallback datetime parsing
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%d", "%b %d, %Y", "%B %d, %Y"):
        try:
            return datetime.strptime(cleaned, fmt).date().isoformat()
        except ValueError:
            continue

    return None


def evaluate_expiry(
    expiry_date_str: Optional[str],
    warning_days: int = 60,
    reminder_days: int = 30,
    critical_days: int = 10,
    today: Optional[date] = None,
) -> ExpiryEvaluation:
    """Evaluates expiry status: EXPIRED (<0d), EXPIRING_SOON (0..warning_days), SAFE (>warning_days), plus <=30d reminder & <=10d critical flags."""
    normalized = normalize_expiry_date(expiry_date_str)
    if not normalized:
        return ExpiryEvaluation(
            expiry_date=None,
            status="UNKNOWN",
            days_remaining=None,
            status_message="Could not determine expiry date automatically. Please verify and enter manually.",
            requires_alert=False,
            is_reminder=False,
            is_critical=False,
        )

    ref_today = today or date.today()
    exp_date = date.fromisoformat(normalized)
    days_remaining = (exp_date - ref_today).days

    if days_remaining < 0:
        overdue = abs(days_remaining)
        day_label = "day" if overdue == 1 else "days"
        return ExpiryEvaluation(
            expiry_date=normalized,
            status="EXPIRED",
            days_remaining=days_remaining,
            status_message=f"EXPIRED {overdue} {day_label} ago ({normalized}). Do NOT sell or consume.",
            requires_alert=True,
            is_reminder=True,
            is_critical=True,
        )

    if days_remaining <= warning_days:
        is_critical = days_remaining <= critical_days
        is_reminder = days_remaining <= reminder_days
        if days_remaining == 0:
            msg = f"CRITICAL: Expires TODAY ({normalized}). Immediate action required."
        else:
            day_label = "day" if days_remaining == 1 else "days"
            if is_critical:
                msg = (
                    f"CRITICAL (≤{critical_days} days): Expiring in {days_remaining} {day_label} ({normalized}). "
                    "Automated urgent alert enabled for Shopkeeper & Patient Box."
                )
            elif is_reminder:
                msg = (
                    f"REMINDER (≤{reminder_days} days): Expiring in {days_remaining} {day_label} ({normalized}). "
                    "Automated reminder email enabled for Shopkeeper & Patient Box."
                )
            else:
                msg = f"Expiring soon in {days_remaining} {day_label} ({normalized}). Prioritize clearance or replacement."
        return ExpiryEvaluation(
            expiry_date=normalized,
            status="EXPIRING_SOON",
            days_remaining=days_remaining,
            status_message=msg,
            requires_alert=True,
            is_reminder=is_reminder,
            is_critical=is_critical,
        )

    return ExpiryEvaluation(
        expiry_date=normalized,
        status="SAFE",
        days_remaining=days_remaining,
        status_message=f"Safe to use — {days_remaining} days remaining until expiry ({normalized}).",
        requires_alert=False,
        is_reminder=False,
        is_critical=False,
    )
