"""
Live Alert Scanner (DB-Free Edition)
=====================================
Fast polling loop (every 5 minutes) that checks setups from an
IN-MEMORY CACHE (fed by auto_scheduler) against live OKX prices.

NO DATABASE DEPENDENCY — works even when DB is unreachable.

Flow:
  auto_scheduler generates setup → push to _setup_cache
  live_alert_scanner reads _setup_cache → fetch OKX price
  if price in entry zone → broadcast WA via Vercel proxy
"""

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone, timedelta
from typing import List, Dict, Optional
import httpx

logger = logging.getLogger(__name__)

# ── Scan state ────────────────────────────────────────────────────────────────
scan_state: Dict = {
    "running":         False,
    "last_scan_at":    None,
    "next_scan_at":    None,
    "total_cycles":    0,
    "symbols_checked": 0,
    "alerts_fired":    0,
    "alerts_blocked":  0,
    "cache_size":      0,
    "last_cycle_log":  [],
    "errors":          [],
}

SCAN_INTERVAL_SEC = 300   # 5 minutes
CONCURRENCY_LIMIT = 10
ENTRY_TOLERANCE   = 0.002  # 0.2%
CACHE_TTL_HOURS   = 48     # Remove setups older than this

_stop_event: Optional[asyncio.Event] = None


# ── In-Memory Setup Cache ─────────────────────────────────────────────────────

@dataclass
class CachedSetup:
    symbol:        str
    direction:     str
    entry_low:     float
    entry_high:    float
    stop_loss:     float
    take_profit_1: float
    take_profit_2: Optional[float]
    risk_reward:   float
    timeframe:     str
    confluence_score: float
    confluence_details: dict = field(default_factory=dict)
    created_at:    datetime = field(default_factory=lambda: datetime.now(timezone.utc))

    def age_hours(self) -> float:
        return (datetime.now(timezone.utc) - self.created_at).total_seconds() / 3600

    def is_expired(self) -> bool:
        return self.age_hours() > CACHE_TTL_HOURS


# Global setup cache — written by auto_scheduler, read by scanner
_setup_cache: List[CachedSetup] = []
_cache_lock = asyncio.Lock()


def push_setup_to_cache(setup_schema, timeframe: str):
    """Called by auto_scheduler after a setup is generated. Thread-safe-ish."""
    try:
        entry_high = getattr(setup_schema, "entry_high", setup_schema.entry_low * 1.002)
        cached = CachedSetup(
            symbol=setup_schema.symbol,
            direction=setup_schema.direction,
            entry_low=setup_schema.entry_low,
            entry_high=entry_high,
            stop_loss=setup_schema.stop_loss,
            take_profit_1=setup_schema.take_profit_1,
            take_profit_2=setup_schema.take_profit_2,
            risk_reward=setup_schema.risk_reward,
            timeframe=timeframe,
            confluence_score=setup_schema.confluence_score,
            confluence_details=getattr(setup_schema, "confluence_details", {}),
        )
        # Remove old entry for same symbol+tf+direction (replace with newer)
        global _setup_cache
        _setup_cache = [
            s for s in _setup_cache
            if not (s.symbol == cached.symbol and s.timeframe == timeframe and s.direction == cached.direction)
        ]
        _setup_cache.append(cached)
        scan_state["cache_size"] = len(_setup_cache)
        logger.debug(f"Cache push: {cached.symbol} {cached.direction} [{timeframe}] — cache size={len(_setup_cache)}")
    except Exception as e:
        logger.warning(f"Failed to push setup to cache: {e}")


def get_cache_snapshot() -> List[CachedSetup]:
    """Return non-expired setups."""
    global _setup_cache
    _setup_cache = [s for s in _setup_cache if not s.is_expired()]
    return list(_setup_cache)


# ── OKX Price Fetcher ─────────────────────────────────────────────────────────

async def _fetch_prices(symbols: List[str]) -> Dict[str, float]:
    prices = {}
    if not symbols:
        return prices
    try:
        inst_ids = ",".join(f"{s.replace('USDT','')}-USDT" for s in symbols)
        async with httpx.AsyncClient(timeout=10.0, verify=False) as client:
            resp = await client.get(
                "https://www.okx.com/api/v5/market/tickers",
                params={"instType": "SPOT", "instId": inst_ids}
            )
            data = resp.json()
            if data.get("code") == "0":
                for item in data.get("data", []):
                    sym = item["instId"].replace("-", "")
                    try:
                        prices[sym] = float(item["last"])
                    except Exception:
                        pass
    except Exception as e:
        logger.warning(f"Price fetch error: {e}")
    return prices


# ── Session Helper (DST-aware America/New_York) ───────────────────────────────
from app.utils.killzones import get_killzone_status as _kz_status
from app.services.alert_store import list_alert_configs, list_price_alerts, mark_price_alert_triggered

_last_announced_kz_session: Optional[str] = None


def _current_session() -> str:
    sess = _kz_status().get("current_session", "DEAD_ZONE")
    if sess in ("LONDON_OPEN", "LONDON"):
        return "LONDON"
    if sess in ("NY_OPEN", "NY_AM"):
        return "NY_OPEN"
    if sess == "NY_PM":
        return "NY_PM"
    if sess in ("ASIA", "PRE_LONDON"):
        return "ASIA"
    return "DEAD"


async def _evaluate_independent_alerts(prices: Dict[str, float]) -> tuple[int, List[dict]]:
    """
    Independently evaluate:
      1. Price Level Alerts (ABOVE / BELOW)
      2. Killzone Session Start notifications
      3. Fresh FVG Hit & Confirmed Liquidity Sweep triggers per user config
    """
    global _last_announced_kz_session
    from app.routers.alerts import _alert_engine, _wa_service
    from app.engines.alert_engine import AlertType
    from app.services.whatsapp_service import WAMessage
    from app.engines.market_data import MarketDataEngine
    from app.engines.fvg_breaker import FVGBreakerEngine
    from app.engines.liquidity_sweep import LiquiditySweepEngine

    fired = 0
    logs: List[dict] = []
    configs = list_alert_configs()

    # 1. Price Level Alerts
    active_price_alerts = list_price_alerts(active_only=True)
    if active_price_alerts:
        needed_syms = list({a["symbol"] for a in active_price_alerts if a["symbol"] not in prices})
        if needed_syms:
            prices.update(await _fetch_prices(needed_syms))
        for pa in active_price_alerts:
            px = prices.get(pa["symbol"])
            if px is None:
                continue
            hit = (pa["condition"] == "ABOVE" and px >= pa["target_price"]) or (
                pa["condition"] == "BELOW" and px <= pa["target_price"]
            )
            if hit:
                arrow = "📈" if pa["condition"] == "ABOVE" else "📉"
                msg = (
                    f"{arrow} *PRICE ALERT TRIGGERED — {pa['symbol']}*\n"
                    f"━━━━━━━━━━━━━━━━━━━━\n"
                    f"🎯 Target: *{pa['condition']} {pa['target_price']}*\n"
                    f"💰 Live Price: *{px}*\n"
                    + (f"📝 Note: {pa['note']}\n" if pa.get("note") else "")
                    + "_TradingSistem · Price Alert_"
                )
                res = await _wa_service.send(WAMessage(to=pa["phone"], text=msg))
                mark_price_alert_triggered(pa["id"])
                if res.get("ok"):
                    fired += 1
                logs.append({"type": "PRICE_ALERT", "symbol": pa["symbol"], "price": px, "target": pa["target_price"], "ok": res.get("ok")})

    # 2. Killzone Start Alert
    kz = _kz_status()
    curr_kz = kz.get("current_session")
    if kz.get("is_killzone_active") and curr_kz and curr_kz != _last_announced_kz_session:
        _last_announced_kz_session = curr_kz
        for phone, cfg in configs.items():
            if not cfg.enabled or not cfg.killzone_start:
                continue
            alert = _alert_engine.generate_alert(
                AlertType.KILLZONE_START,
                cfg.symbols[0] if cfg.symbols else "BTCUSDT",
                cfg,
                {"score": 100, "grade": "A+", "top_pairs": cfg.symbols[:5]},
            )
            if alert:
                res = await _wa_service.send(WAMessage(to=phone, text=alert.message))
                if res.get("ok"):
                    fired += 1
                logs.append({"type": "KILLZONE_START", "session": curr_kz, "phone": phone, "ok": res.get("ok")})

    # 3. Independent FVG Hit & Liquidity Sweep checks on watched symbols
    watched_fvg_syms: set[str] = set()
    watched_sweep_syms: set[str] = set()
    for cfg in configs.values():
        if not cfg.enabled:
            continue
        if cfg.only_killzone and not kz.get("is_killzone_active"):
            continue
        if cfg.fvg_hit:
            watched_fvg_syms.update(cfg.symbols or [])
        if cfg.sweep_confirmed:
            watched_sweep_syms.update(cfg.symbols or [])

    all_ind_syms = list(watched_fvg_syms | watched_sweep_syms)[:6]
    if all_ind_syms:
        data_eng = MarketDataEngine()
        fvg_eng = FVGBreakerEngine()
        sw_eng = LiquiditySweepEngine()
        for sym in all_ind_syms:
            try:
                df_raw = await data_eng.get_candles(sym, "1h", limit=100)
                if df_raw is None or df_raw.empty or df_raw.attrs.get("is_synthetic"):
                    continue
                df = MarketDataEngine.drop_unclosed(df_raw, "1h")
                live_px = prices.get(sym) or float(df["close"].iloc[-1])

                if sym in watched_fvg_syms:
                    fvg_res = fvg_eng.analyze(df)
                    for f in (fvg_res.bullish_fvgs + fvg_res.bearish_fvgs):
                        if f.status == "FRESH" and f.gap_low <= live_px <= f.gap_high:
                            for phone, cfg in configs.items():
                                if not cfg.enabled or not cfg.fvg_hit or (cfg.symbols and sym not in cfg.symbols):
                                    continue
                                ez = f.entry_zone
                                alert = _alert_engine.generate_alert(
                                    AlertType.FVG_HIT,
                                    sym,
                                    cfg,
                                    {
                                        "score": max(cfg.min_score, f.strength),
                                        "grade": "A+" if f.strength >= 80 else "A",
                                        "fvg_type": "Bullish" if f.type == "BULLISH" else "Bearish",
                                        "fvg_low": f.gap_low,
                                        "fvg_high": f.gap_high,
                                        "ce_level": f.ce_level,
                                        "fill_pct": f.fill_pct,
                                        "entry": ez.entry_price if ez else f.ce_level,
                                        "sl": ez.stop_loss if ez else None,
                                        "tp1": ez.tp1 if ez else None,
                                        "tp2": ez.tp2 if ez else None,
                                        "rr": ez.rr_tp2 if ez else None,
                                        "timeframe": "1h",
                                    },
                                )
                                if alert:
                                    res = await _wa_service.send(WAMessage(to=phone, text=alert.message))
                                    if res.get("ok"):
                                        fired += 1
                                    logs.append({"type": "FVG_HIT", "symbol": sym, "phone": phone, "ok": res.get("ok")})
                            break

                if sym in watched_sweep_syms:
                    sw_res = sw_eng.analyze(df)
                    latest_sw = sw_res.get("latest_sweep")
                    if latest_sw and latest_sw.get("is_confirmed") and latest_sw.get("sweep_bar_idx", 0) >= len(df) - 3:
                        for phone, cfg in configs.items():
                            if not cfg.enabled or not cfg.sweep_confirmed or (cfg.symbols and sym not in cfg.symbols):
                                continue
                            alert = _alert_engine.generate_alert(
                                AlertType.SWEEP_CONFIRMED,
                                sym,
                                cfg,
                                {
                                    "score": max(cfg.min_score, int(latest_sw.get("quality_score", 75))),
                                    "grade": "A+" if latest_sw.get("signal_grade") == "A+" else "A",
                                    "sweep_type": latest_sw.get("sweep_type", "Liquidity Sweep"),
                                    "swept_level": latest_sw.get("pool_price"),
                                    "displacement": latest_sw.get("has_displacement", True),
                                    "entry": latest_sw.get("entry_zone_low"),
                                    "sl": latest_sw.get("invalidation"),
                                    "timeframe": "1h",
                                },
                            )
                            if alert:
                                res = await _wa_service.send(WAMessage(to=phone, text=alert.message))
                                if res.get("ok"):
                                    fired += 1
                                logs.append({"type": "SWEEP_CONFIRMED", "symbol": sym, "phone": phone, "ok": res.get("ok")})
            except Exception as e:
                logger.debug(f"Independent alert check failed for {sym}: {e}")

    return fired, logs


# ── Main Scan Cycle (No DB) ───────────────────────────────────────────────────

async def _run_scan_cycle(db_factory=None):
    """
    Scan all cached setups against live OKX prices.
    db_factory is accepted for API compatibility but NOT USED.
    """
    from app.routers.alerts import broadcast_setup_alert
    from app.services.signal_state_manager import signal_state_manager

    cycle_log = []
    alerts_fired   = 0
    alerts_blocked = 0

    setups = get_cache_snapshot()
    scan_state["cache_size"] = len(setups)

    symbols = list({s.symbol for s in setups})
    prices  = await _fetch_prices(symbols) if symbols else {}
    scan_state["symbols_checked"] = len(symbols)

    # Run independent alerts (Price Alerts, Killzone Start, FVG Hit, Sweep Confirmed)
    ind_fired, ind_logs = await _evaluate_independent_alerts(prices)
    alerts_fired += ind_fired
    cycle_log.extend(ind_logs)

    if not setups:
        if not cycle_log:
            cycle_log.append({"info": "Cache empty — independent alerts checked"})
        return alerts_fired, 0, cycle_log

    session = _current_session()
    sem = asyncio.Semaphore(CONCURRENCY_LIMIT)

    async def check_setup(setup: CachedSetup):
        nonlocal alerts_fired, alerts_blocked
        async with sem:
            price = prices.get(setup.symbol)
            result = {
                "symbol":    setup.symbol,
                "tf":        setup.timeframe,
                "direction": setup.direction,
                "entry_low": setup.entry_low,
                "entry_high": setup.entry_high,
                "price":     price,
                "in_zone":   False,
                "action":    "skip",
                "reason":    "",
                "age_h":     round(setup.age_hours(), 1),
                "session":   session,
            }

            if price is None:
                result["reason"] = "no_okx_price"
                cycle_log.append(result)
                return

            zone_low  = setup.entry_low  * (1 - ENTRY_TOLERANCE)
            zone_high = setup.entry_high * (1 + ENTRY_TOLERANCE)
            in_zone   = zone_low <= price <= zone_high

            result["in_zone"]   = in_zone
            result["zone_low"]  = round(zone_low,  4)
            result["zone_high"] = round(zone_high, 4)

            if not in_zone:
                result["reason"] = f"price {price} outside [{round(zone_low,2)}-{round(zone_high,2)}]"
                cycle_log.append(result)
                return

            # Price is IN entry zone — check dedup
            allowed, dedup_reason = signal_state_manager.can_broadcast(
                setup.symbol, setup.direction,
                setup.entry_low, setup.entry_high, setup.timeframe
            )
            if not allowed:
                result["action"] = "blocked"
                result["reason"] = dedup_reason
                alerts_blocked += 1
                cycle_log.append(result)
                return

            # Fire!
            result["action"] = "fire"
            result["reason"] = f"IN ZONE @ {price} (session={session})"
            logger.info(f"🚨 SCANNER: {setup.symbol} {setup.direction} price={price} in zone [{setup.entry_low}-{setup.entry_high}]")

            try:
                broadcast_results = await broadcast_setup_alert(setup, setup.timeframe)
                wa_ok = any(
                    r.get("wa_ok") or r.get("status") == "sent"
                    for r in (broadcast_results or [])
                )
                result["wa_sent"] = wa_ok
                result["broadcast"] = broadcast_results
                if wa_ok:
                    alerts_fired += 1
            except Exception as e:
                result["wa_error"] = str(e)

            cycle_log.append(result)

    tasks = [check_setup(s) for s in setups]
    await asyncio.gather(*tasks)

    # Sort: in-zone first
    cycle_log.sort(key=lambda x: (not x.get("in_zone", False), x.get("symbol", "")))

    return alerts_fired, alerts_blocked, cycle_log


# ── Scanner Loop ──────────────────────────────────────────────────────────────

async def run_alert_scanner(db_factory=None):
    global _stop_event
    _stop_event = asyncio.Event()
    scan_state["running"] = True

    logger.info(f"Live Alert Scanner started (DB-Free) — polling every {SCAN_INTERVAL_SEC}s")

    while not _stop_event.is_set():
        start = datetime.now(timezone.utc)
        scan_state["last_scan_at"] = start.isoformat()

        try:
            fired, blocked, cycle_log = await _run_scan_cycle()
            scan_state["total_cycles"]   += 1
            scan_state["alerts_fired"]   += fired
            scan_state["alerts_blocked"] += blocked
            scan_state["last_cycle_log"]  = cycle_log
            logger.info(
                f"Scanner #{scan_state['total_cycles']}: "
                f"cache={scan_state['cache_size']} checked={scan_state['symbols_checked']} "
                f"fired={fired} blocked={blocked}"
            )
        except Exception as e:
            err = str(e)
            logger.error(f"Scanner cycle error: {err}")
            scan_state["errors"].append(err)
            if len(scan_state["errors"]) > 10:
                scan_state["errors"] = scan_state["errors"][-10:]

        from datetime import timedelta
        next_at = start + timedelta(seconds=SCAN_INTERVAL_SEC)
        scan_state["next_scan_at"] = next_at.isoformat()

        try:
            await asyncio.wait_for(_stop_event.wait(), timeout=SCAN_INTERVAL_SEC)
        except asyncio.TimeoutError:
            pass

    scan_state["running"] = False
    logger.info("Live Alert Scanner stopped.")


def stop_alert_scanner():
    if _stop_event:
        _stop_event.set()