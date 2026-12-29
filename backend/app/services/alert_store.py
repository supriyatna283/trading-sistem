"""
Persistent SQLite Store for Conditional WA Alerts & Price Level Alerts
=======================================================================
Replaces volatile in-memory dict so user alert configurations and price alerts
survive backend restarts and redeployments without requiring MySQL connectivity.
"""

import json
import logging
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Any

from app.engines.alert_engine import AlertConfig

logger = logging.getLogger(__name__)

_DB_PATH = Path(__file__).resolve().parents[1] / "data" / "alerts.db"
_LOCK = threading.Lock()


def _connect() -> sqlite3.Connection:
    _DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(_DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_alert_store() -> None:
    with _LOCK:
        conn = _connect()
        try:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS alert_configs (
                    phone TEXT PRIMARY KEY,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    killzone_start INTEGER NOT NULL DEFAULT 1,
                    fvg_hit INTEGER NOT NULL DEFAULT 1,
                    sweep_confirmed INTEGER NOT NULL DEFAULT 1,
                    composite_score INTEGER NOT NULL DEFAULT 1,
                    volume_spike INTEGER NOT NULL DEFAULT 0,
                    daily_brief INTEGER NOT NULL DEFAULT 1,
                    min_score INTEGER NOT NULL DEFAULT 70,
                    min_grade TEXT NOT NULL DEFAULT 'A',
                    symbols_json TEXT NOT NULL DEFAULT '["BTCUSDT","ETHUSDT","SOLUSDT"]',
                    only_killzone INTEGER NOT NULL DEFAULT 1,
                    cooldown_hours INTEGER NOT NULL DEFAULT 4,
                    max_per_hour INTEGER NOT NULL DEFAULT 3,
                    updated_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS price_alerts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    phone TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    condition TEXT NOT NULL,
                    target_price REAL NOT NULL,
                    note TEXT DEFAULT '',
                    active INTEGER NOT NULL DEFAULT 1,
                    triggered_at TEXT DEFAULT NULL,
                    created_at TEXT NOT NULL
                )
                """
            )
            conn.commit()
        finally:
            conn.close()


def _row_to_config(row: sqlite3.Row) -> AlertConfig:
    try:
        symbols = json.loads(row["symbols_json"])
        if not isinstance(symbols, list):
            symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT"]
    except Exception:
        symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT"]

    return AlertConfig(
        phone=row["phone"],
        enabled=bool(row["enabled"]),
        killzone_start=bool(row["killzone_start"]),
        fvg_hit=bool(row["fvg_hit"]),
        sweep_confirmed=bool(row["sweep_confirmed"]),
        composite_score=bool(row["composite_score"]),
        volume_spike=bool(row["volume_spike"]),
        daily_brief=bool(row["daily_brief"]),
        min_score=int(row["min_score"]),
        min_grade=str(row["min_grade"]),
        symbols=symbols,
        only_killzone=bool(row["only_killzone"]),
        cooldown_hours=int(row["cooldown_hours"]),
        max_per_hour=int(row["max_per_hour"]),
    )


def save_alert_config(cfg: AlertConfig) -> AlertConfig:
    init_alert_store()
    now = datetime.now(timezone.utc).isoformat()
    with _LOCK:
        conn = _connect()
        try:
            conn.execute(
                """
                INSERT INTO alert_configs (
                    phone, enabled, killzone_start, fvg_hit, sweep_confirmed,
                    composite_score, volume_spike, daily_brief, min_score, min_grade,
                    symbols_json, only_killzone, cooldown_hours, max_per_hour, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(phone) DO UPDATE SET
                    enabled=excluded.enabled,
                    killzone_start=excluded.killzone_start,
                    fvg_hit=excluded.fvg_hit,
                    sweep_confirmed=excluded.sweep_confirmed,
                    composite_score=excluded.composite_score,
                    volume_spike=excluded.volume_spike,
                    daily_brief=excluded.daily_brief,
                    min_score=excluded.min_score,
                    min_grade=excluded.min_grade,
                    symbols_json=excluded.symbols_json,
                    only_killzone=excluded.only_killzone,
                    cooldown_hours=excluded.cooldown_hours,
                    max_per_hour=excluded.max_per_hour,
                    updated_at=excluded.updated_at
                """,
                (
                    cfg.phone,
                    int(cfg.enabled),
                    int(cfg.killzone_start),
                    int(cfg.fvg_hit),
                    int(cfg.sweep_confirmed),
                    int(cfg.composite_score),
                    int(cfg.volume_spike),
                    int(cfg.daily_brief),
                    int(cfg.min_score),
                    cfg.min_grade,
                    json.dumps(cfg.symbols or []),
                    int(cfg.only_killzone),
                    int(cfg.cooldown_hours),
                    int(cfg.max_per_hour),
                    now,
                ),
            )
            conn.commit()
        finally:
            conn.close()
    return cfg


def get_alert_config(phone: str) -> Optional[AlertConfig]:
    init_alert_store()
    with _LOCK:
        conn = _connect()
        try:
            row = conn.execute("SELECT * FROM alert_configs WHERE phone = ?", (phone,)).fetchone()
            return _row_to_config(row) if row else None
        finally:
            conn.close()


def list_alert_configs() -> Dict[str, AlertConfig]:
    init_alert_store()
    with _LOCK:
        conn = _connect()
        try:
            rows = conn.execute("SELECT * FROM alert_configs").fetchall()
            return {row["phone"]: _row_to_config(row) for row in rows}
        finally:
            conn.close()


# ── Price Level Alerts CRUD ──────────────────────────────────────────────────

def create_price_alert(
    phone: str, symbol: str, condition: str, target_price: float, note: str = ""
) -> Dict[str, Any]:
    init_alert_store()
    cond = condition.upper()
    if cond not in ("ABOVE", "BELOW"):
        raise ValueError("condition must be ABOVE or BELOW")
    now = datetime.now(timezone.utc).isoformat()
    with _LOCK:
        conn = _connect()
        try:
            cur = conn.execute(
                """
                INSERT INTO price_alerts (phone, symbol, condition, target_price, note, active, created_at)
                VALUES (?, ?, ?, ?, ?, 1, ?)
                """,
                (phone.strip(), symbol.upper().strip(), cond, float(target_price), note.strip(), now),
            )
            conn.commit()
            alert_id = cur.lastrowid
            row = conn.execute("SELECT * FROM price_alerts WHERE id = ?", (alert_id,)).fetchone()
            return dict(row) if row else {}
        finally:
            conn.close()


def list_price_alerts(phone: Optional[str] = None, active_only: bool = False) -> List[Dict[str, Any]]:
    init_alert_store()
    with _LOCK:
        conn = _connect()
        try:
            sql = "SELECT * FROM price_alerts WHERE 1=1"
            params: List[Any] = []
            if phone:
                sql += " AND phone = ?"
                params.append(phone.strip())
            if active_only:
                sql += " AND active = 1"
            sql += " ORDER BY id DESC LIMIT 100"
            rows = conn.execute(sql, params).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()


def delete_price_alert(alert_id: int) -> bool:
    init_alert_store()
    with _LOCK:
        conn = _connect()
        try:
            cur = conn.execute("DELETE FROM price_alerts WHERE id = ?", (alert_id,))
            conn.commit()
            return cur.rowcount > 0
        finally:
            conn.close()


def mark_price_alert_triggered(alert_id: int) -> None:
    init_alert_store()
    now = datetime.now(timezone.utc).isoformat()
    with _LOCK:
        conn = _connect()
        try:
            conn.execute(
                "UPDATE price_alerts SET active = 0, triggered_at = ? WHERE id = ?",
                (now, alert_id),
            )
            conn.commit()
        finally:
            conn.close()
