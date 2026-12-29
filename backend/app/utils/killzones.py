"""
Unified ICT Killzone Schedule (America/New_York — Automatic EST/EDT DST)
========================================================================
Single source of truth for all ICT session windows across:
  - /api/v1/pro/killzones
  - /api/v1/pro/full-analysis
  - alert_engine.py & live_alert_scanner.py

ICT Killzones are anchored to New York time (EST UTC-5 / EDT UTC-4), NOT fixed UTC.
Using America/New_York automatically shifts UTC equivalents by 1 hour on US DST transitions.
"""

from datetime import datetime, timezone, timedelta
from typing import Dict, List, Any

try:
    from zoneinfo import ZoneInfo
    _NY_TZ = ZoneInfo("America/New_York")
except Exception:
    _NY_TZ = None


def _get_ny_now(now_utc: datetime | None = None) -> datetime:
    """Return current datetime in America/New_York (automatic DST, safe fallback)."""
    utc = now_utc or datetime.now(timezone.utc)
    if utc.tzinfo is None:
        utc = utc.replace(tzinfo=timezone.utc)
    if _NY_TZ is not None:
        try:
            return utc.astimezone(_NY_TZ)
        except Exception:
            pass
    # Fallback US DST approximation (2nd Sunday in March to 1st Sunday in November)
    year = utc.year
    mar1 = datetime(year, 3, 1, tzinfo=timezone.utc)
    dst_start = mar1 + timedelta(days=(6 - mar1.weekday()) % 7 + 7, hours=7)
    nov1 = datetime(year, 11, 1, tzinfo=timezone.utc)
    dst_end = nov1 + timedelta(days=(6 - nov1.weekday()) % 7, hours=6)
    offset = -4 if dst_start <= utc < dst_end else -5
    return utc.astimezone(timezone(timedelta(hours=offset)))


# Full 24h ICT session definitions in New York local time (hours in [0, 24))
# Ordered by NY local hour for clarity; mapped to current UTC hours dynamically.
NY_SESSIONS: List[Dict[str, Any]] = [
    {"name": "ASIA",        "ny_start": 20, "ny_end": 24, "color": "#f59e0b", "desc": "Asia Range — Accumulation (20:00–00:00 NY)", "is_kz": False},
    {"name": "PRE_LONDON",  "ny_start": 0,  "ny_end": 2,  "color": "#64748b", "desc": "Late Asia / Pre-London (00:00–02:00 NY)",    "is_kz": False},
    {"name": "LONDON_OPEN", "ny_start": 2,  "ny_end": 5,  "color": "#10b981", "desc": "London Open KZ — Judas Swing (02:00–05:00 NY)", "is_kz": True},
    {"name": "LONDON",      "ny_start": 5,  "ny_end": 7,  "color": "#3b82f6", "desc": "London Continuation (05:00–07:00 NY)",       "is_kz": False},
    {"name": "NY_OPEN",     "ny_start": 7,  "ny_end": 10, "color": "#ef4444", "desc": "NY Open KZ — High Volatility (07:00–10:00 NY)", "is_kz": True},
    {"name": "NY_AM",       "ny_start": 10, "ny_end": 12, "color": "#8b5cf6", "desc": "NY AM / Silver Bullet (10:00–12:00 NY)",     "is_kz": True},
    {"name": "NY_LUNCH",    "ny_start": 12, "ny_end": 14, "color": "#64748b", "desc": "NY Lunch — Low Liquidity Chop (12:00–14:00 NY)", "is_kz": False},
    {"name": "NY_PM",       "ny_start": 14, "ny_end": 16, "color": "#6366f1", "desc": "NY PM Session (14:00–16:00 NY)",             "is_kz": False},
    {"name": "DEAD_ZONE",   "ny_start": 16, "ny_end": 20, "color": "#1e293b", "desc": "Dead Zone — Avoid New Entries (16:00–20:00 NY)", "is_kz": False},
]

HIGH_VOLUME_KZ = {"LONDON_OPEN", "NY_OPEN", "NY_AM"}


def _ny_to_utc_offset_hours(ny_now: datetime) -> int:
    offset = ny_now.utcoffset()
    if offset is None:
        return -5
    return int(round(offset.total_seconds() / 3600))


def get_killzone_status(now_utc: datetime | None = None) -> Dict[str, Any]:
    """Return DST-aware ICT killzone status with both NY and dynamic UTC boundaries."""
    utc_now = now_utc or datetime.now(timezone.utc)
    if utc_now.tzinfo is None:
        utc_now = utc_now.replace(tzinfo=timezone.utc)
    ny_now = _get_ny_now(utc_now)
    offset_h = _ny_to_utc_offset_hours(ny_now)  # -4 (EDT) or -5 (EST)
    tz_abbr = "EDT" if offset_h == -4 else "EST"

    ny_hour = ny_now.hour
    ny_minute = ny_now.minute

    # Map NY session hours -> current UTC hours for the 24h UTC timeline bar
    utc_sessions: List[Dict[str, Any]] = []
    for s in NY_SESSIONS:
        u_start = (s["ny_start"] - offset_h) % 24
        u_end = (s["ny_end"] - offset_h) % 24
        if u_end == 0:
            u_end = 24
        entry = {
            "name": s["name"],
            "ny_start": s["ny_start"],
            "ny_end": s["ny_end"],
            "start": u_start,
            "end": u_end if u_end > u_start else u_end + 24,
            "color": s["color"],
            "desc": s["desc"],
            "is_kz": s["is_kz"],
        }
        utc_sessions.append(entry)

    # Sort sessions in UTC 0..24 visual order for SessionBar (splitting wrap-around cleanly)
    bar_sessions: List[Dict[str, Any]] = []
    for s in utc_sessions:
        if s["end"] <= 24:
            bar_sessions.append(s)
        else:
            bar_sessions.append({**s, "end": 24})
            bar_sessions.append({**s, "start": 0, "end": s["end"] - 24})
    bar_sessions.sort(key=lambda x: x["start"])

    # Determine current session in NY time
    current_kz = None
    for s in utc_sessions:
        if s["ny_start"] <= ny_hour < s["ny_end"]:
            current_kz = s
            break

    # Find next high-volume killzone in NY time
    kz_only = sorted([s for s in utc_sessions if s["is_kz"]], key=lambda x: x["ny_start"])
    next_kz = None
    for s in kz_only:
        if s["ny_start"] > ny_hour:
            next_kz = s
            break
    if not next_kz:
        next_kz = kz_only[0]

    if next_kz["ny_start"] > ny_hour:
        mins_to_next = (next_kz["ny_start"] - ny_hour) * 60 - ny_minute
    else:
        mins_to_next = (24 - ny_hour + next_kz["ny_start"]) * 60 - ny_minute

    hours_to_next = mins_to_next // 60
    rem_mins = mins_to_next % 60
    is_high_volume = bool(current_kz and current_kz["name"] in HIGH_VOLUME_KZ)

    return {
        "current_session": (current_kz or next_kz)["name"],
        "current_kz": current_kz,
        "next_kz": next_kz,
        "time_to_next": f"{hours_to_next}h {rem_mins}m",
        "mins_to_next": mins_to_next,
        "is_high_volume_kz": is_high_volume,
        "is_killzone_active": is_high_volume,
        "utc_time": utc_now.strftime("%H:%M:%S UTC"),
        "ny_time": f"{ny_now.strftime('%H:%M:%S')} {tz_abbr}",
        "ny_tz": tz_abbr,
        "ny_utc_offset": offset_h,
        "all_sessions": bar_sessions,
        "trade_advice": (
            f"🔥 OPTIMAL — Active {current_kz['name'].replace('_', ' ')} Killzone ({tz_abbr})!"
            if is_high_volume
            else (
                "⛔ AVOID — Low-liquidity window (wait for Killzone)"
                if current_kz and current_kz["name"] in ("NY_LUNCH", "DEAD_ZONE")
                else "⏳ Wait for next high-volume Killzone"
            )
        ),
    }
