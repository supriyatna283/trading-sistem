"""
Sprint 1 — Pro Trading Tools API
==================================
Endpoints:
  POST /api/v1/pro/pd-zones          — Premium/Discount Zone analysis
  POST /api/v1/pro/liquidity-sweep   — Liquidity Sweep detection
  POST /api/v1/pro/ob-strength       — Order Block strength scoring
  POST /api/v1/pro/position-size     — Advanced position sizing + Kelly
  GET  /api/v1/pro/killzones         — Killzone status (current session)
  POST /api/v1/pro/full-analysis     — All Sprint 1 features + FVG + Trade Plan in one call
  POST /api/v1/pro/fvg-breaker       — FVG + Breaker Block detection
  GET  /api/v1/pro/session-pairs     — Top volume pairs per killzone
"""

import asyncio
import time
import logging
from fastapi import APIRouter, Query, HTTPException
from pydantic import BaseModel, Field
from typing import Optional, List
from datetime import datetime, timezone

from app.engines.pd_zones import PDZoneEngine
from app.engines.liquidity_sweep import LiquiditySweepEngine
from app.engines.ob_strength import OBStrengthMeter
from app.engines.position_sizing import PositionSizingEngine
from app.engines.market_data import MarketDataEngine
from app.engines.smart_money import SmartMoneyConceptsEngine
from app.engines.fvg_breaker import FVGBreakerEngine
from app.engines.session_pairs import SessionPairsEngine
from app.engines.market_structure import MarketStructureAnalyzer
from app.engines.market_maker_flow import MarketMakerFlowEngine
from app.engines.garch_volatility import GARCHVolatilityEngine
from app.engines.wyckoff import WyckoffEngine
from app.engines.options_perps import OptionsPerpsEngine
from app.engines.mtf_confirmation import MTFConfirmationEngine
from app.engines.macro_news import MacroNewsEngine
from app.engines.smt_divergence import SMTDivergenceEngine
from app.engines.volume_profile import VolumeProfileEngine
from app.engines.sentiment import SentimentEngine
from app.utils.killzones import get_killzone_status as _get_killzone_status
from app.utils.indicators import calculate_adx
import httpx

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/pro", tags=["Pro Tools"])

def _prep_df(df, timeframe: str):
    """Extract data provenance and drop the unclosed forming candle to prevent repainting."""
    if df is None or df.empty:
        return df, "unavailable", False
    data_source = str(df.attrs.get("data_source", "live"))
    is_synthetic = bool(df.attrs.get("is_synthetic", False)) or data_source == "synthetic"
    cleaned = MarketDataEngine.drop_unclosed(df, timeframe)
    if cleaned.empty:
        cleaned = df
    cleaned.attrs["data_source"] = data_source
    cleaned.attrs["is_synthetic"] = is_synthetic
    return cleaned, data_source, is_synthetic


# Engine singletons
_pd_engine    = PDZoneEngine()
_sweep_engine = LiquiditySweepEngine()
_ob_meter     = OBStrengthMeter()
_size_engine  = PositionSizingEngine()
_data_engine  = MarketDataEngine()
_smc_engine   = SmartMoneyConceptsEngine()
_fvg_engine   = FVGBreakerEngine()
_session_engine = SessionPairsEngine()
_ms_engine    = MarketStructureAnalyzer()
_mm_engine    = MarketMakerFlowEngine()
_garch_engine = GARCHVolatilityEngine()
_wyckoff_engine = WyckoffEngine()
_options_engine = OptionsPerpsEngine()
_mtf_engine   = MTFConfirmationEngine()
_macro_engine = MacroNewsEngine()
_smt_engine   = SMTDivergenceEngine()
_vp_engine    = VolumeProfileEngine()
_sentiment_engine = SentimentEngine()

_PERP_SNAPSHOT_CACHE: dict = {}
_PERP_SNAPSHOT_TTL = 45.0  # seconds
_OPTIONS_SNAPSHOT_CACHE: dict = {}
_OPTIONS_SNAPSHOT_TTL = 120.0  # seconds


async def _fetch_live_options_snapshot(symbol: str, spot_price: float) -> dict:
    """
    Fetch REAL listed options data from Deribit public API (BTC/ETH/SOL) with OKX Options fallback.
    Computes genuine Put/Call OI ratio, Mark IV, 25d-approx IV skew, and OI-weighted Max Pain.
    Returns {"available": False} if the asset has no listed options market (never fabricates).
    """
    sym = symbol.upper()
    base = sym[:-4] if sym.endswith("USDT") else sym
    now = time.time()
    cached = _OPTIONS_SNAPSHOT_CACHE.get(base)
    if cached and (now - cached["ts"]) < _OPTIONS_SNAPSHOT_TTL:
        return cached["data"]

    if base not in ("BTC", "ETH", "SOL"):
        res = {"available": False, "source": None}
        _OPTIONS_SNAPSHOT_CACHE[base] = {"data": res, "ts": now}
        return res

    # 1. Try Deribit Public Book Summary by Currency (real OI, mark_iv, strikes)
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            r = await client.get(
                "https://www.deribit.com/api/v2/public/get_book_summary_by_currency",
                params={"currency": base, "kind": "option"},
            )
            if r.status_code == 200:
                rows = r.json().get("result") or []
                if rows:
                    call_oi = 0.0
                    put_oi = 0.0
                    strike_calls: dict[float, float] = {}
                    strike_puts: dict[float, float] = {}
                    atm_ivs: list[float] = []
                    otm_put_ivs: list[float] = []
                    otm_call_ivs: list[float] = []
                    for row in rows:
                        inst = str(row.get("instrument_name", ""))
                        parts = inst.split("-")
                        if len(parts) < 4:
                            continue
                        try:
                            strike = float(parts[2])
                        except ValueError:
                            continue
                        opt_type = parts[3].upper()
                        oi = float(row.get("open_interest") or 0.0)
                        mark_iv = float(row.get("mark_iv") or 0.0)
                        if oi > 0:
                            if opt_type == "C":
                                call_oi += oi
                                strike_calls[strike] = strike_calls.get(strike, 0.0) + oi
                            elif opt_type == "P":
                                put_oi += oi
                                strike_puts[strike] = strike_puts.get(strike, 0.0) + oi
                        if mark_iv > 0 and spot_price > 0:
                            rel = (strike - spot_price) / spot_price
                            if abs(rel) <= 0.04:
                                atm_ivs.append(mark_iv)
                            elif opt_type == "P" and -0.15 <= rel <= -0.05:
                                otm_put_ivs.append(mark_iv)
                            elif opt_type == "C" and 0.05 <= rel <= 0.15:
                                otm_call_ivs.append(mark_iv)

                    all_strikes = sorted(set(strike_calls.keys()) | set(strike_puts.keys()))
                    max_pain = None
                    if all_strikes and (call_oi + put_oi) > 0:
                        best_loss = float("inf")
                        for k in all_strikes:
                            loss = sum(max(0.0, k - s) * oi for s, oi in strike_calls.items()) + sum(
                                max(0.0, s - k) * oi for s, oi in strike_puts.items()
                            )
                            if loss < best_loss:
                                best_loss = loss
                                max_pain = k

                    pcr = (put_oi / call_oi) if call_oi > 0 else None
                    iv_30d_pct = (sum(atm_ivs) / len(atm_ivs)) if atm_ivs else None
                    skew_pct = (
                        (sum(otm_put_ivs) / len(otm_put_ivs)) - (sum(otm_call_ivs) / len(otm_call_ivs))
                        if (otm_put_ivs and otm_call_ivs)
                        else None
                    )
                    if pcr is not None or iv_30d_pct is not None or max_pain is not None:
                        res = {
                            "available": True,
                            "source": "deribit",
                            "put_call_ratio": round(pcr, 3) if pcr is not None else None,
                            "max_pain": round(max_pain, 4) if max_pain is not None else None,
                            "iv_30d_pct": round(iv_30d_pct, 2) if iv_30d_pct is not None else None,
                            "skew_pct": round(skew_pct, 2) if skew_pct is not None else None,
                            "total_call_oi": round(call_oi, 2),
                            "total_put_oi": round(put_oi, 2),
                        }
                        _OPTIONS_SNAPSHOT_CACHE[base] = {"data": res, "ts": now}
                        return res
    except Exception as e:
        logger.debug(f"Deribit options fetch failed for {base}: {e}")

    # 2. Fallback to OKX Public Options Summary (BTC-USD / ETH-USD)
    if base in ("BTC", "ETH"):
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r_opt, r_oi = await asyncio.gather(
                    client.get("https://www.okx.com/api/v5/public/opt-summary", params={"uly": f"{base}-USD"}),
                    client.get("https://www.okx.com/api/v5/public/open-interest", params={"instType": "OPTION", "uly": f"{base}-USD"}),
                    return_exceptions=True,
                )
                oi_map: dict[str, float] = {}
                if hasattr(r_oi, "status_code") and r_oi.status_code == 200:
                    for item in r_oi.json().get("data", []):
                        oi_map[item.get("instId", "")] = float(item.get("oiCcy") or item.get("oi") or 0.0)
                if hasattr(r_opt, "status_code") and r_opt.status_code == 200:
                    rows = r_opt.json().get("data", [])
                    call_oi, put_oi = 0.0, 0.0
                    strike_calls, strike_puts = {}, {}
                    atm_ivs, otm_put_ivs, otm_call_ivs = [], [], []
                    for row in rows:
                        inst = str(row.get("instId", ""))
                        parts = inst.split("-")
                        if len(parts) < 5:
                            continue
                        try:
                            strike = float(parts[3])
                        except ValueError:
                            continue
                        opt_type = parts[4].upper()
                        oi = oi_map.get(inst, 0.0)
                        iv = float(row.get("markVol") or 0.0) * 100.0
                        if oi > 0:
                            if opt_type == "C":
                                call_oi += oi
                                strike_calls[strike] = strike_calls.get(strike, 0.0) + oi
                            elif opt_type == "P":
                                put_oi += oi
                                strike_puts[strike] = strike_puts.get(strike, 0.0) + oi
                        if iv > 0 and spot_price > 0:
                            rel = (strike - spot_price) / spot_price
                            if abs(rel) <= 0.04:
                                atm_ivs.append(iv)
                            elif opt_type == "P" and -0.15 <= rel <= -0.05:
                                otm_put_ivs.append(iv)
                            elif opt_type == "C" and 0.05 <= rel <= 0.15:
                                otm_call_ivs.append(iv)

                    all_strikes = sorted(set(strike_calls.keys()) | set(strike_puts.keys()))
                    max_pain = None
                    if all_strikes and (call_oi + put_oi) > 0:
                        best_loss = float("inf")
                        for k in all_strikes:
                            loss = sum(max(0.0, k - s) * oi for s, oi in strike_calls.items()) + sum(
                                max(0.0, s - k) * oi for s, oi in strike_puts.items()
                            )
                            if loss < best_loss:
                                best_loss = loss
                                max_pain = k

                    pcr = (put_oi / call_oi) if call_oi > 0 else None
                    iv_30d_pct = (sum(atm_ivs) / len(atm_ivs)) if atm_ivs else None
                    skew_pct = (
                        (sum(otm_put_ivs) / len(otm_put_ivs)) - (sum(otm_call_ivs) / len(otm_call_ivs))
                        if (otm_put_ivs and otm_call_ivs)
                        else None
                    )
                    if pcr is not None or iv_30d_pct is not None or max_pain is not None:
                        res = {
                            "available": True,
                            "source": "okx",
                            "put_call_ratio": round(pcr, 3) if pcr is not None else None,
                            "max_pain": round(max_pain, 4) if max_pain is not None else None,
                            "iv_30d_pct": round(iv_30d_pct, 2) if iv_30d_pct is not None else None,
                            "skew_pct": round(skew_pct, 2) if skew_pct is not None else None,
                            "total_call_oi": round(call_oi, 2),
                            "total_put_oi": round(put_oi, 2),
                        }
                        _OPTIONS_SNAPSHOT_CACHE[base] = {"data": res, "ts": now}
                        return res
        except Exception as e:
            logger.debug(f"OKX options fetch failed for {base}: {e}")

    res = {"available": False, "source": None}
    _OPTIONS_SNAPSHOT_CACHE[base] = {"data": res, "ts": now}
    return res


async def _fetch_live_perp_snapshot(symbol: str, spot_price: float, df_daily) -> dict:
    """
    Fetch live perpetual futures metrics (Funding Rate, Mark Price, Open Interest,
    REAL OI Change/Trend from OI history, Long/Short Account Ratio)
    from Binance Futures with OKX V5 Swap fallback.
    """
    sym = symbol.upper()
    if not sym.endswith("USDT"):
        sym = f"{sym}USDT"
    now = time.time()
    cached_snap = _PERP_SNAPSHOT_CACHE.get(sym)
    if cached_snap and (now - cached_snap["ts"]) < _PERP_SNAPSHOT_TTL:
        return cached_snap["data"]

    base = sym[:-4]
    okx_inst = f"{base}-USDT-SWAP"

    funding_8h_pct: Optional[float] = None
    mark_price: Optional[float] = None
    oi_coins: Optional[float] = None
    oi_usd: Optional[float] = None
    oi_change_pct: Optional[float] = None
    oi_trend: str = "UNAVAILABLE"
    ls_ratio: Optional[float] = None
    source: Optional[str] = None

    # 1. Try Binance Futures (including real openInterestHist for OI trend)
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            f_list, oi_list, ls_data, r_oih = await asyncio.gather(
                _sentiment_engine.get_funding_rates([sym]),
                _sentiment_engine.get_open_interest([sym]),
                _sentiment_engine.get_long_short_ratio(sym, period="1h"),
                client.get(
                    "https://fapi.binance.com/futures/data/openInterestHist",
                    params={"symbol": sym, "period": "1h", "limit": 6},
                ),
                return_exceptions=True,
            )
            if isinstance(f_list, list) and f_list:
                funding_8h_pct = float(f_list[0].get("funding_rate", 0.0)) * 100.0
                mp = float(f_list[0].get("mark_price", 0.0))
                if mp > 0:
                    mark_price = mp
                source = "binance"
            if isinstance(oi_list, list) and oi_list:
                oi_coins = float(oi_list[0].get("open_interest_coin", 0.0))
                if oi_coins > 0:
                    oi_usd = oi_coins * (mark_price or spot_price)
                    source = source or "binance"
            if isinstance(ls_data, dict) and ls_data.get("ratio") is not None:
                ls_ratio = float(ls_data["ratio"])
                source = source or "binance"
            if hasattr(r_oih, "status_code") and r_oih.status_code == 200:
                hist = r_oih.json()
                if isinstance(hist, list) and len(hist) >= 2:
                    hist_sorted = sorted(hist, key=lambda x: x.get("timestamp", 0))
                    first_oi = float(hist_sorted[0].get("sumOpenInterestValue") or 0.0)
                    last_oi = float(hist_sorted[-1].get("sumOpenInterestValue") or 0.0)
                    if last_oi > 0 and oi_usd is None:
                        oi_usd = last_oi
                        source = source or "binance"
                    if first_oi > 0 and last_oi > 0:
                        oi_change_pct = ((last_oi - first_oi) / first_oi) * 100.0
    except Exception as e:
        logger.debug(f"Binance perp snapshot fallback for {sym}: {e}")

    # 2. Fallback to OKX Public V5 Swap API in PARALLEL for any missing metrics (including real OI history)
    if funding_8h_pct is None or oi_usd is None or ls_ratio is None or oi_change_pct is None:
        try:
            async with httpx.AsyncClient(timeout=4.0) as client:
                r_f, r_mp, r_oi, r_ls, r_oih = await asyncio.gather(
                    client.get("https://www.okx.com/api/v5/public/funding-rate", params={"instId": okx_inst})
                    if funding_8h_pct is None else asyncio.sleep(0),
                    client.get("https://www.okx.com/api/v5/public/mark-price", params={"instType": "SWAP", "instId": okx_inst})
                    if mark_price is None else asyncio.sleep(0),
                    client.get("https://www.okx.com/api/v5/public/open-interest", params={"instType": "SWAP", "instId": okx_inst})
                    if oi_usd is None else asyncio.sleep(0),
                    client.get("https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio", params={"ccy": base, "period": "1H"})
                    if ls_ratio is None else asyncio.sleep(0),
                    client.get("https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-volume", params={"ccy": base, "period": "1H"})
                    if oi_change_pct is None else asyncio.sleep(0),
                    return_exceptions=True,
                )
                if hasattr(r_f, "status_code") and r_f.status_code == 200:
                    d_f = r_f.json().get("data", [])
                    if d_f:
                        funding_8h_pct = float(d_f[0].get("fundingRate", 0.0)) * 100.0
                        source = source or "okx"

                if hasattr(r_mp, "status_code") and r_mp.status_code == 200:
                    d_mp = r_mp.json().get("data", [])
                    if d_mp and float(d_mp[0].get("markPx", 0) or 0) > 0:
                        mark_price = float(d_mp[0]["markPx"])

                if hasattr(r_oi, "status_code") and r_oi.status_code == 200:
                    d_oi = r_oi.json().get("data", [])
                    if d_oi:
                        oi_ccy = float(d_oi[0].get("oiCcy", 0.0) or 0.0)
                        oi_usd_val = float(d_oi[0].get("oiUsd", 0.0) or 0.0)
                        oi_coins = oi_ccy if oi_ccy > 0 else None
                        oi_usd = oi_usd_val if oi_usd_val > 0 else (oi_ccy * (mark_price or spot_price) if oi_ccy > 0 else None)
                        source = source or "okx"

                if hasattr(r_ls, "status_code") and r_ls.status_code == 200:
                    d_ls = r_ls.json().get("data", [])
                    if d_ls and len(d_ls[0]) >= 2:
                        ls_ratio = float(d_ls[0][1])
                        source = source or "okx"

                if hasattr(r_oih, "status_code") and r_oih.status_code == 200:
                    d_oih = r_oih.json().get("data", [])
                    # OKX returns newest first: [ts, oi, vol]
                    if isinstance(d_oih, list) and len(d_oih) >= 2:
                        latest_oi = float(d_oih[0][1] or 0.0)
                        prev_idx = min(5, len(d_oih) - 1)
                        prev_oi = float(d_oih[prev_idx][1] or 0.0)
                        if prev_oi > 0 and latest_oi > 0:
                            oi_change_pct = ((latest_oi - prev_oi) / prev_oi) * 100.0
                            source = source or "okx"
        except Exception as e:
            logger.debug(f"OKX perp snapshot fallback failed for {sym}: {e}")

    # Real OI trend solely from live OI history (never fabricated from spot candle volume)
    if oi_change_pct is not None:
        if oi_change_pct >= 1.0:
            oi_trend = "RISING"
        elif oi_change_pct <= -1.0:
            oi_trend = "FALLING"
        else:
            oi_trend = "STABLE"
    else:
        oi_trend = "UNAVAILABLE"

    snap = {
        "funding_8h_pct": funding_8h_pct,
        "mark_price": mark_price,
        "oi_coins": oi_coins,
        "oi_usd": oi_usd,
        "oi_change_pct": round(oi_change_pct, 2) if oi_change_pct is not None else None,
        "oi_trend": oi_trend,
        "ls_ratio": ls_ratio,
        "source": source,
    }
    if source:
        _PERP_SNAPSHOT_CACHE[sym] = {"data": snap, "ts": now}
    return snap

# ─────────────────────────────────────────────────────────────────────────────
# Pydantic request/response models
# ─────────────────────────────────────────────────────────────────────────────

class PDZoneRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1h", example="1h")
    htf: str = Field("1d", description="Higher timeframe for range calculation")
    lookback: int = Field(20, ge=5, le=100)


class LiquiditySweepRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1h", example="1h")
    lookback: int = Field(80, ge=20, le=200)


class VolatilityRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1d", example="1d")
    limit: int = Field(100, ge=30, le=500)


class MMFlowRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1h", example="1h")
    limit: int = Field(100, ge=20, le=500)


class WyckoffRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1h", example="1h")
    limit: int = Field(150, ge=50, le=500)


class OptionsPerpsRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")


class MTFAlignmentRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")


class OBStrengthRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1h", example="1h")
    htf: str = Field("4h", description="HTF for OB confluence")


class PositionSizeRequest(BaseModel):
    account_balance: float = Field(..., gt=0, example=10000)
    risk_pct: float        = Field(1.0, ge=0.1, le=10.0, example=1.0)
    entry: float           = Field(..., gt=0, example=64000)
    stop_loss: float       = Field(..., gt=0, example=63000)
    direction: str         = Field("BUY", example="BUY")
    win_rate: float        = Field(0.55, ge=0.01, le=0.99, example=0.55)
    avg_rr: float          = Field(2.0, ge=0.1, example=2.0)
    take_profits: Optional[List[float]] = Field(None, example=[65000, 66500, 68000])


class FullAnalysisRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1h", example="1h")
    htf: str = Field("4h", example="4h")
    account_balance: Optional[float] = Field(None, example=10000)
    risk_pct: Optional[float] = Field(1.0, example=1.0)


# ─────────────────────────────────────────────────────────────────────────────
# Killzone Session Logic (Delegated to app.utils.killzones — NY EST/EDT DST)
# ─────────────────────────────────────────────────────────────────────────────
# _get_killzone_status is imported from app.utils.killzones so all backend
# modules share the exact same DST-aware America/New_York killzone windows.


# ─────────────────────────────────────────────────────────────────────────────
# Endpoints
# ─────────────────────────────────────────────────────────────────────────────

@router.get("/killzones")
async def get_killzone_status():
    """
    Get current ICT killzone status.
    Returns active session, time to next killzone, and trade advice.
    """
    return _get_killzone_status()


@router.post("/pd-zones")
async def get_pd_zones(req: PDZoneRequest):
    """
    Premium / Discount Zone analysis.
    Fetches HTF candles and determines if price is in BUY (discount) or SELL (premium) zone.
    """
    try:
        # Fetch HTF + entry candles in parallel
        df_htf_raw, df_entry_raw = await asyncio.gather(
            _data_engine.get_candles(req.symbol, req.htf, limit=100),
            _data_engine.get_candles(req.symbol, req.timeframe, limit=10),
        )

        if df_entry_raw is None or df_entry_raw.empty:
            raise HTTPException(status_code=404, detail=f"No candle data available for {req.symbol}")

        df_entry, data_source, is_synthetic = _prep_df(df_entry_raw, req.timeframe)
        df_htf, _, _ = _prep_df(df_htf_raw, req.htf)
        current_price = float(df_entry["close"].iloc[-1])

        if df_htf is None or df_htf.empty:
            df_htf = df_entry

        result = _pd_engine.analyze(df_htf, current_price, lookback=req.lookback, htf_label=req.htf.upper())

        return {
            "symbol":       req.symbol,
            "timeframe":    req.timeframe,
            "htf":          req.htf,
            "current_price": current_price,
            "data_source":  data_source,
            "is_synthetic": is_synthetic,
            "pd_zone": {
                "zone":                result.zone,
                "zone_pct":            result.zone_pct,
                "zone_color":          result.zone_color,
                "htf_bias":            result.htf_bias,
                "signal":              result.signal,
                "trade_allowed":       result.trade_allowed,
                "is_in_ote":           result.is_in_ote,
                "distance_to_ote_pct": result.distance_to_ote_pct,
                "levels": {
                    "range_high":          result.range_high,
                    "range_low":           result.range_low,
                    "equilibrium":         result.equilibrium,
                    "premium_threshold":   result.premium_threshold,
                    "discount_threshold":  result.discount_threshold,
                    "ote_low":             result.ote_low,
                    "ote_high":            result.ote_high,
                },
            },
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("PD Zone error")
        raise HTTPException(status_code=500, detail=f"PD Zone analysis failed: {str(e)}")


@router.post("/liquidity-sweep")
async def get_liquidity_sweep(req: LiquiditySweepRequest):
    """
    Detect liquidity sweeps (equal highs/lows swept by market maker).
    Returns pools, sweep events, and directional bias.
    """
    try:
        df_raw = await _data_engine.get_candles(req.symbol, req.timeframe, limit=req.lookback + 20)
        if df_raw is None or df_raw.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {req.symbol}")

        df, data_source, is_synthetic = _prep_df(df_raw, req.timeframe)
        result = _sweep_engine.analyze(df)

        return {
            "symbol":       req.symbol,
            "timeframe":    req.timeframe,
            "data_source":  data_source,
            "is_synthetic": is_synthetic,
            **result,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Liquidity sweep error")
        raise HTTPException(status_code=500, detail=f"Liquidity sweep analysis failed: {str(e)}")


@router.post("/ob-strength")
async def get_ob_strength(req: OBStrengthRequest):
    """
    Score all active Order Blocks by institutional quality (A+ to D).
    """
    try:
        df_entry_raw, df_htf_raw = await asyncio.gather(
            _data_engine.get_candles(req.symbol, req.timeframe, limit=200),
            _data_engine.get_candles(req.symbol, req.htf, limit=100),
        )

        if df_entry_raw is None or df_entry_raw.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {req.symbol}")

        df_entry, data_source, is_synthetic = _prep_df(df_entry_raw, req.timeframe)
        df_htf, _, _ = _prep_df(df_htf_raw, req.htf)

        # Get OBs and FVGs from SMC engine
        smc_entry = _smc_engine.analyze(df_entry, req.symbol, req.timeframe)
        smc_htf   = _smc_engine.analyze(df_htf, req.symbol, req.htf) if df_htf is not None and not df_htf.empty else None

        htf_obs = smc_htf.order_blocks if smc_htf else []

        scored = _ob_meter.score_order_blocks(
            df_entry,
            smc_entry.order_blocks,
            smc_entry.fvgs,
            htf_obs,
        )

        return {
            "symbol":        req.symbol,
            "timeframe":     req.timeframe,
            "htf":           req.htf,
            "data_source":   data_source,
            "is_synthetic":  is_synthetic,
            "total_obs":     len(scored),
            "a_plus_count":  sum(1 for s in scored if s.grade == "A+"),
            "order_blocks":  [_ob_meter.to_dict(s) for s in scored],
            "best_ob":       _ob_meter.to_dict(scored[0]) if scored else None,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("OB strength error")
        raise HTTPException(status_code=500, detail=f"OB strength analysis failed: {str(e)}")


@router.post("/position-size")
async def calculate_position_size(req: PositionSizeRequest):
    """
    Advanced position sizing with Kelly Criterion and Risk of Ruin.
    Supports multiple take profits (TP1, TP2, TP3).
    """
    try:
        result = _size_engine.calculate(
            account_balance=req.account_balance,
            risk_pct=req.risk_pct,
            entry=req.entry,
            stop_loss=req.stop_loss,
            direction=req.direction,
            win_rate=req.win_rate,
            avg_rr=req.avg_rr,
            take_profits=req.take_profits,
        )

        return {
            "result": {
                "position_size":          result.position_size,
                "position_value":         result.position_value,
                "risk_amount":            result.risk_amount,
                "risk_pct":               result.risk_pct,
                "stop_distance":          result.stop_distance,
                "stop_distance_pct":      result.stop_distance_pct,
                "take_profit_1":          result.take_profit_1,
                "take_profit_2":          result.take_profit_2,
                "take_profit_3":          result.take_profit_3,
                "rr_1":                   result.rr_1,
                "rr_2":                   result.rr_2,
                "rr_3":                   result.rr_3,
                "kelly": {
                    "full_kelly_pct":         result.kelly_full,
                    "quarter_kelly_pct":      result.kelly_quarter,
                    "recommended_risk_pct":   result.kelly_recommended_pct,
                },
                "risk_metrics": {
                    "risk_of_ruin_pct":       result.risk_of_ruin_pct,
                    "max_consecutive_losses": result.max_consecutive_losses,
                    "breakeven_win_rate":     result.breakeven_win_rate,
                    "expected_value":         result.expected_value,
                },
                "margin_required": {
                    "1x":   result.margin_1x,
                    "5x":   result.margin_5x,
                    "10x":  result.margin_10x,
                },
                "size_grade":  result.size_grade,
                "warnings":    result.warnings,
            }
        }
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Position sizing error")
        raise HTTPException(status_code=500, detail=f"Position sizing calculation failed: {str(e)}")


@router.post("/full-analysis")
async def get_full_sprint1_analysis(req: FullAnalysisRequest):
    """
    Combined analysis: PD zones + Liquidity sweeps + OB strength + Killzone + FVG + Auto Trade Plan.
    Single call for complete institutional analysis overlay.
    """
    try:
        symbol = req.symbol.upper()
        correlated_sym = "ETHUSDT" if symbol == "BTCUSDT" else "BTCUSDT"

        # Fetch all required candles + macro news + live funding rate in PARALLEL
        df_entry_raw, df_htf_raw, df_corr_raw, macro_status, funding_raw = await asyncio.gather(
            _data_engine.get_candles(symbol, req.timeframe, limit=200),
            _data_engine.get_candles(symbol, req.htf, limit=100),
            _data_engine.get_candles(correlated_sym, req.timeframe, limit=200),
            _macro_engine.check_news_proximity_async(warning_minutes=60),
            _sentiment_engine.get_funding_rates([symbol]),
            return_exceptions=True,
        )
        if isinstance(df_entry_raw, Exception):
            raise df_entry_raw
        if isinstance(df_htf_raw, Exception):
            df_htf_raw = None
        if isinstance(df_corr_raw, Exception):
            df_corr_raw = None
        if isinstance(macro_status, Exception):
            macro_status = {"is_restricted": False, "message": ""}
        # Safe funding extraction
        funding_rate: Optional[float] = None
        if isinstance(funding_raw, list) and funding_raw:
            try:
                funding_rate = float(funding_raw[0].get("funding_rate"))
            except (TypeError, ValueError):
                funding_rate = None

        if df_entry_raw is None or df_entry_raw.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {symbol}")

        df_entry, data_source, is_synthetic = _prep_df(df_entry_raw, req.timeframe)
        df_htf, _, _ = _prep_df(df_htf_raw, req.htf)
        df_corr, _, _ = _prep_df(df_corr_raw, req.timeframe)

        current_price = float(df_entry["close"].iloc[-1])

        # 1. PD Zones
        pd_result = _pd_engine.analyze(
            df_htf if df_htf is not None and not df_htf.empty else df_entry,
            current_price,
            htf_label=req.htf.upper()
        )

        # 2. Liquidity Sweeps
        sweep_result = _sweep_engine.analyze(df_entry)

        # 3. OB Strength
        smc_entry  = _smc_engine.analyze(df_entry, symbol, req.timeframe)
        smc_htf    = _smc_engine.analyze(df_htf, symbol, req.htf) if df_htf is not None and not df_htf.empty else None
        htf_obs    = smc_htf.order_blocks if smc_htf else []
        scored_obs = _ob_meter.score_order_blocks(df_entry, smc_entry.order_blocks, smc_entry.fvgs, htf_obs)

        # 4. Killzone
        kz_status = _get_killzone_status()

        # 5. FVG + Breaker analysis
        fvg_result_raw = _fvg_engine.analyze(df_entry)
        fvg_data       = _fvg_engine.to_dict(fvg_result_raw)

        # 6. Market Structure (Entry + HTF) & MMFlow for enhanced scoring
        ms_result = _ms_engine.analyze(df_entry, symbol, req.timeframe)
        ms_htf = _ms_engine.analyze(df_htf, symbol, req.htf) if df_htf is not None and not df_htf.empty else None
        htf_bias = ms_htf.bias if ms_htf is not None else "SIDEWAYS"
        structure_score = 3 if any(l.label in ["BOS", "CHOCH"] for l in ms_result.structure_labels[-5:]) else 0

        mm_result = _mm_engine.analyze(df_entry)
        mm_score = mm_result.confluence_score

        # 7. ADX(14) Trend Regime Check
        adx_val = calculate_adx(df_entry)

        # 8. SMT Divergence Check (Sprint D)
        if df_corr is not None and not df_corr.empty:
            smt_result = _smt_engine.analyze(df_entry, df_corr, symbol, correlated_sym)
        else:
            smt_result = None

        # 9. Volume Profile Check (Sprint D)
        vp_result = _vp_engine.analyze(df_entry)
        vp_position = "UNKNOWN"
        if vp_result is not None:
            if current_price <= vp_result.val_price:
                vp_position = "BELOW_VAL"
            elif current_price >= vp_result.vah_price:
                vp_position = "ABOVE_VAH"
            else:
                vp_position = "INSIDE_VA"

        # 10. Wyckoff Schematic & GARCH Volatility Forecast (zero network calls, <2ms CPU)
        wyckoff_res = _wyckoff_engine.analyze(df_entry, lookback=100)
        garch_res = _garch_engine.analyze(df_entry)

        # ── Weighted Directional Consensus across ALL institutional pillars ────
        # No forced coin-flip tie-breaker: conflicting signals strictly stay NEUTRAL.
        dir_votes = 0.0

        # 1. PD Zone vote (+2 Discount/BUY, -2 Premium/SELL)
        if pd_result.signal in ("BUY", "STRONG_BUY"):
            dir_votes += 2.0
        elif pd_result.signal in ("SELL", "STRONG_SELL"):
            dir_votes -= 2.0

        # 2. Liquidity Sweep vote (weighted by quality & recency within 80-bar window)
        latest_sw = sweep_result.get("latest_sweep")
        raw_sweep_score = sweep_result.get("score", 0)
        sw_dir = sweep_result.get("bias_from_sweep")
        has_confirmed_recent_sweep = False
        if latest_sw and sw_dir in ("BUY", "SELL"):
            sw_bar = latest_sw.get("sweep_bar_idx", 0)
            is_recent_sw = sw_bar >= 55  # within last ~25 bars of 80-bar lookback
            has_confirmed_recent_sweep = bool(is_recent_sw and latest_sw.get("is_confirmed"))
            sw_weight = float(raw_sweep_score) if is_recent_sw else float(raw_sweep_score) * 0.4
            dir_votes += sw_weight if sw_dir == "BUY" else -sw_weight

        # 3. FVG + Breaker entry_bias vote
        fvg_bias = fvg_data["signals"].get("entry_bias", "NEUTRAL")
        if fvg_bias == "STRONG_BUY":
            dir_votes += 3.0
        elif fvg_bias == "BUY":
            dir_votes += 2.0
        elif fvg_bias == "STRONG_SELL":
            dir_votes -= 3.0
        elif fvg_bias == "SELL":
            dir_votes -= 2.0

        # 4. Market Structure bias vote (Entry TF + HTF Trend Anchor)
        if ms_result.bias == "BULLISH":
            dir_votes += 2.0
        elif ms_result.bias == "BEARISH":
            dir_votes -= 2.0

        if htf_bias == "BULLISH":
            dir_votes += 2.5
        elif htf_bias == "BEARISH":
            dir_votes -= 2.5

        # 5. Best Order Block vote
        if scored_obs:
            top_ob_type = getattr(scored_obs[0].ob, "type", "")
            if top_ob_type == "BULLISH":
                dir_votes += 1.5
            elif top_ob_type == "BEARISH":
                dir_votes -= 1.5

        # 6. MM Flow phase vote
        if mm_result.mm_phase in ("ACCUMULATION", "MARKUP", "TRENDING_UP"):
            dir_votes += 1.0
        elif mm_result.mm_phase in ("DISTRIBUTION", "MARKDOWN", "TRENDING_DOWN"):
            dir_votes -= 1.0

        # 7. SMT Divergence vote (now actively scored!)
        smt_score = 0
        if smt_result and smt_result.is_divergent:
            if smt_result.smt_type == "BULLISH":
                dir_votes += 2.0
            elif smt_result.smt_type == "BEARISH":
                dir_votes -= 2.0

        # 8. Volume Profile positioning vote (discount below VAL favors BUY, premium above VAH favors SELL)
        vp_score = 0
        if vp_result is not None:
            if current_price <= vp_result.val_price * 1.003:
                dir_votes += 1.0
            elif current_price >= vp_result.vah_price * 0.997:
                dir_votes -= 1.0

        # 9. Wyckoff Schematic & Spring/UTAD vote
        wyckoff_score = 0
        if wyckoff_res and wyckoff_res.schematic == "ACCUMULATION":
            if wyckoff_res.spring_detected or wyckoff_res.phase in ("C", "D"):
                dir_votes += 2.0
            else:
                dir_votes += 0.8
        elif wyckoff_res and wyckoff_res.schematic == "DISTRIBUTION":
            if wyckoff_res.utad_detected or wyckoff_res.phase in ("C", "D"):
                dir_votes -= 2.0
            else:
                dir_votes -= 0.8

        # Strict consensus threshold: NEVER force a tie-breaker on conflicting signals
        if dir_votes >= 6.0:
            bias_direction = "STRONG_BUY"
        elif dir_votes >= 2.0:
            bias_direction = "BUY"
        elif dir_votes <= -6.0:
            bias_direction = "STRONG_SELL"
        elif dir_votes <= -2.0:
            bias_direction = "SELL"
        else:
            bias_direction = "NEUTRAL"

        is_bull_bias = bias_direction in ("BUY", "STRONG_BUY")
        is_bear_bias = bias_direction in ("SELL", "STRONG_SELL")

        # ── Aggregate confluence score (0–28 scale, direction-aligned) ──────
        pd_score    = _pd_engine.score_for_confluence(pd_result, "BUY" if is_bull_bias else ("SELL" if is_bear_bias else "NEUTRAL"))
        sweep_score = raw_sweep_score if (
            (is_bull_bias and sw_dir == "BUY") or
            (is_bear_bias and sw_dir == "SELL") or
            bias_direction == "NEUTRAL"
        ) else max(0, raw_sweep_score - 2)

        aligned_obs = [
            s for s in scored_obs
            if (is_bull_bias and getattr(s.ob, "type", "") == "BULLISH")
            or (is_bear_bias and getattr(s.ob, "type", "") == "BEARISH")
            or (not is_bull_bias and not is_bear_bias)
        ]
        ob_score    = min(5, ((aligned_obs[0].score + 10) // 20) if aligned_obs else 0)
        kz_score    = 3 if kz_status["is_killzone_active"] else (1 if kz_status["current_kz"] else 0)

        if (is_bull_bias and ms_result.bias == "BEARISH") or (is_bear_bias and ms_result.bias == "BULLISH"):
            structure_score = max(0, structure_score - 2)

        if smt_result and smt_result.is_divergent:
            if (is_bull_bias and smt_result.smt_type == "BULLISH") or (is_bear_bias and smt_result.smt_type == "BEARISH"):
                smt_score = 2

        if vp_result is not None:
            if (is_bull_bias and current_price <= vp_result.poc_price) or (is_bear_bias and current_price >= vp_result.poc_price):
                vp_score = 2
            elif vp_position == "INSIDE_VA":
                vp_score = 1

        if wyckoff_res and wyckoff_res.schematic != "NONE":
            if is_bull_bias and wyckoff_res.schematic == "ACCUMULATION":
                wyckoff_score = 2 if (wyckoff_res.spring_detected or wyckoff_res.phase in ("C", "D")) else 1
            elif is_bear_bias and wyckoff_res.schematic == "DISTRIBUTION":
                wyckoff_score = 2 if (wyckoff_res.utad_detected or wyckoff_res.phase in ("C", "D")) else 1

        total_score     = pd_score + sweep_score + ob_score + kz_score + structure_score + mm_score + smt_score + vp_score + wyckoff_score
        max_score       = 30
        score_pct       = round((total_score / max_score) * 100, 1)
        macro_restricted = macro_status["is_restricted"]

        # ── Institutional Quality Gates (Hard Veto Engine) ──────────────────
        htf_conflict = (
            (is_bull_bias and htf_bias == "BEARISH")
            or (is_bear_bias and htf_bias == "BULLISH")
        )
        clear_consensus = is_bull_bias or is_bear_bias
        regime_ok = (adx_val is None) or (adx_val >= 18.0) or has_confirmed_recent_sweep
        funding_safe = True
        if funding_rate is not None:
            if is_bull_bias and funding_rate > 0.0008:
                funding_safe = False
            elif is_bear_bias and funding_rate < -0.0008:
                funding_safe = False

        veto_reasons: List[str] = []
        if is_synthetic:
            veto_reasons.append("Data sintetis — koneksi exchange sedang terputus")
        if macro_restricted:
            veto_reasons.append(f"Macro news berisiko tinggi: {macro_status['message']}")
        if not clear_consensus:
            veto_reasons.append(f"Sinyal saling bertentangan / tidak tegas (vote={dir_votes:+.1f}, butuh ≥|2.0|)")
        if htf_conflict:
            veto_reasons.append(f"Melawan tren HTF {req.htf.upper()} ({htf_bias})")
        if not regime_ok and adx_val is not None:
            veto_reasons.append(f"Market chop/ranging berat (ADX={adx_val:.1f} < 18) tanpa sweep terkonfirmasi")
        if not funding_safe and funding_rate is not None:
            veto_reasons.append(f"Funding ekstrem ({funding_rate*100:.4f}%) — risiko squeeze")
        if vp_result is not None and is_bull_bias and current_price > vp_result.vah_price * 1.002:
            veto_reasons.append(f"Peringatan: BUY di atas VAH ({vp_result.vah_price:.4f}) — rawan pullback")
        elif vp_result is not None and is_bear_bias and current_price < vp_result.val_price * 0.998:
            veto_reasons.append(f"Peringatan: SELL di bawah VAL ({vp_result.val_price:.4f}) — rawan bounce")

        critical_pass = (not is_synthetic) and (not macro_restricted) and clear_consensus and (not htf_conflict) and regime_ok

        # ── Auto Trade Plan (Strictly Direction-Aligned & Mathematically Validated) ──
        trade_plan = None
        entry_zone = None
        level_source = "STRUCTURAL"
        atr_val = float(fvg_data.get("atr") or (current_price * 0.008))

        if is_bull_bias:
            # 1. Nearest unmitigated Bullish FVG
            nearest_fvg = fvg_data["nearest"].get("bullish_fvg")
            if nearest_fvg and nearest_fvg.get("entry_zone"):
                entry_zone = nearest_fvg.get("entry_zone")
                level_source = "FVG"
            # 2. Fallback ONLY to Bullish Breaker (NEVER Bearish Breaker!)
            if not entry_zone:
                bull_brk = fvg_data["nearest"].get("bullish_breaker")
                if bull_brk and bull_brk.get("entry_zone"):
                    entry_zone = bull_brk.get("entry_zone")
                    level_source = "BREAKER"
            # 3. Fallback to Best Bullish Order Block below/at current price
            valid_bull_obs = [s for s in aligned_obs if float(s.ob.low) <= current_price * 1.002]
            if not entry_zone and valid_bull_obs:
                best_bull_ob = valid_bull_obs[0].ob
                ob_entry = round(min(current_price, (float(best_bull_ob.low) + float(best_bull_ob.high)) / 2.0), 6)
                ob_sl    = round(float(best_bull_ob.low) - atr_val * 0.25, 6)
                ob_risk  = max(ob_entry - ob_sl, atr_val * 0.3)
                ob_sl    = round(ob_entry - ob_risk, 6)
                entry_zone = {
                    "entry": ob_entry,
                    "stop_loss": ob_sl,
                    "tp1": round(ob_entry + ob_risk * 1.5, 6),
                    "tp2": round(ob_entry + ob_risk * 2.5, 6),
                    "tp3": round(ob_entry + ob_risk * 3.5, 6),
                    "rr_tp1": 1.5,
                    "rr_tp2": 2.5,
                    "risk_pct": round(ob_risk / ob_entry * 100, 3) if ob_entry > 0 else 0.5,
                    "quality": "GOOD" if aligned_obs[0].score >= 60 else "VALID",
                }
                level_source = "ORDER_BLOCK"
        elif is_bear_bias:
            # 1. Nearest unmitigated Bearish FVG
            nearest_fvg = fvg_data["nearest"].get("bearish_fvg")
            if nearest_fvg and nearest_fvg.get("entry_zone"):
                entry_zone = nearest_fvg.get("entry_zone")
                level_source = "FVG"
            # 2. Fallback ONLY to Bearish Breaker (NEVER Bullish Breaker!)
            if not entry_zone:
                bear_brk = fvg_data["nearest"].get("bearish_breaker")
                if bear_brk and bear_brk.get("entry_zone"):
                    entry_zone = bear_brk.get("entry_zone")
                    level_source = "BREAKER"
            # 3. Fallback to Best Bearish Order Block above/at current price
            valid_bear_obs = [s for s in aligned_obs if float(s.ob.high) >= current_price * 0.998]
            if not entry_zone and valid_bear_obs:
                best_bear_ob = valid_bear_obs[0].ob
                ob_entry = round(max(current_price, (float(best_bear_ob.low) + float(best_bear_ob.high)) / 2.0), 6)
                ob_sl    = round(float(best_bear_ob.high) + atr_val * 0.25, 6)
                ob_risk  = max(ob_sl - ob_entry, atr_val * 0.3)
                ob_sl    = round(ob_entry + ob_risk, 6)
                entry_zone = {
                    "entry": ob_entry,
                    "stop_loss": ob_sl,
                    "tp1": round(ob_entry - ob_risk * 1.5, 6),
                    "tp2": round(ob_entry - ob_risk * 2.5, 6),
                    "tp3": round(ob_entry - ob_risk * 3.5, 6),
                    "rr_tp1": 1.5,
                    "rr_tp2": 2.5,
                    "risk_pct": round(ob_risk / ob_entry * 100, 3) if ob_entry > 0 else 0.5,
                    "quality": "GOOD" if aligned_obs[0].score >= 60 else "VALID",
                }
                level_source = "ORDER_BLOCK"

        # 4. Final Mathematical Invariant Guard (Prevents BUY with Short SL/TP or SELL with Long SL/TP)
        if entry_zone and (is_bull_bias or is_bear_bias):
            e_px  = float(entry_zone.get("entry") or current_price)
            sl_px = float(entry_zone.get("stop_loss") or 0)
            tp1_px = float(entry_zone.get("tp1") or 0)
            tp2_px = float(entry_zone.get("tp2") or 0)
            tp3_px = float(entry_zone.get("tp3") or 0)

            # Check if entry_zone violates directional order, is on the wrong side of spot price, or is stale (>6 ATR away)
            if is_bull_bias:
                invalid_geom = (
                    (sl_px >= e_px)
                    or (tp1_px <= max(e_px, current_price))
                    or (e_px > current_price * 1.003)
                    or (abs(current_price - e_px) > atr_val * 6)
                )
                if invalid_geom:
                    level_source = "ATR_FALLBACK"
                    e_px = round(current_price - atr_val * 0.35, 6)
                    risk_u = max(atr_val * 0.85, e_px * 0.003)
                    sl_px  = round(e_px - risk_u, 6)
                    tp1_px = round(e_px + risk_u * 1.5, 6)
                    tp2_px = round(e_px + risk_u * 2.5, 6)
                    tp3_px = round(e_px + risk_u * 3.5, 6)
                    entry_zone = {
                        **entry_zone,
                        "entry": e_px, "stop_loss": sl_px,
                        "tp1": tp1_px, "tp2": tp2_px, "tp3": tp3_px,
                        "rr_tp1": 1.5, "rr_tp2": 2.5,
                        "risk_pct": round(risk_u / e_px * 100, 3),
                    }
            elif is_bear_bias:
                invalid_geom = (
                    (sl_px <= e_px)
                    or (tp1_px >= min(e_px, current_price))
                    or (e_px < current_price * 0.997)
                    or (abs(current_price - e_px) > atr_val * 6)
                )
                if invalid_geom:
                    level_source = "ATR_FALLBACK"
                    e_px = round(current_price + atr_val * 0.35, 6)
                    risk_u = max(atr_val * 0.85, e_px * 0.003)
                    sl_px  = round(e_px + risk_u, 6)
                    tp1_px = round(e_px - risk_u * 1.5, 6)
                    tp2_px = round(e_px - risk_u * 2.5, 6)
                    tp3_px = round(e_px - risk_u * 3.5, 6)
                    entry_zone = {
                        **entry_zone,
                        "entry": e_px, "stop_loss": sl_px,
                        "tp1": tp1_px, "tp2": tp2_px, "tp3": tp3_px,
                        "rr_tp1": 1.5, "rr_tp2": 2.5,
                        "risk_pct": round(risk_u / e_px * 100, 3),
                    }

        rr_tp1_val = float(entry_zone.get("rr_tp1") or 0) if entry_zone else 0.0
        rr_valid = bool(entry_zone and rr_tp1_val >= 1.5)
        level_structural = bool(entry_zone and level_source in ("FVG", "BREAKER", "ORDER_BLOCK"))
        if entry_zone and (is_bull_bias or is_bear_bias) and not rr_valid:
            veto_reasons.append(f"Risk/Reward TP1 terlalu kecil (1:{rr_tp1_val:.2f} < 1:1.5)")
        if entry_zone and not level_structural:
            veto_reasons.append("Peringatan: Level dihitung via ATR_FALLBACK (tidak ada FVG/OB dekat)")
        if entry_zone and garch_res and garch_res.vol_regime == "EXTREME":
            e_px_chk = float(entry_zone.get("entry") or current_price)
            sl_px_chk = float(entry_zone.get("stop_loss") or current_price)
            if abs(e_px_chk - sl_px_chk) < garch_res.atr_equivalent * 0.5:
                veto_reasons.append(f"Volatilitas GARCH EXTREME (±{garch_res.expected_daily_move_pct:.1f}%/hari) — SL rawan tersapu wick")

        execution_allowed = critical_pass and rr_valid and funding_safe

        # Gate-aware grading: never award A+/A when a critical institutional gate fails
        if is_synthetic:
            score_pct = min(score_pct, 30)
            grade = "WAIT"
            signal = "SYNTHETIC DATA — NO LIVE TRADE"
        elif macro_restricted:
            score_pct = min(score_pct, 35)
            grade = "WAIT"
            signal = "NEWS VETO — WAIT"
        elif not critical_pass:
            score_pct = min(score_pct, 49)
            grade = "WAIT"
            signal = "NO TRADE — GATE BLOCKED"
        elif not funding_safe or not rr_valid:
            score_pct = min(score_pct, 59)
            grade = "C"
            signal = "HIGH RISK — WAIT"
        else:
            grade = ("A+" if score_pct >= 85 and level_structural else
                     "A"  if score_pct >= 75 else
                     "B"  if score_pct >= 60 else
                     "C"  if score_pct >= 48 else "WAIT")
            signal = ("HIGH CONVICTION ENTRY" if score_pct >= 75 and level_structural else
                      "VALID SETUP"           if score_pct >= 60 else
                      "WATCHLIST"             if score_pct >= 48 else "WAIT")

        quality_gates = {
            "data_live":        not is_synthetic,
            "macro_clear":      not macro_restricted,
            "clear_consensus":  clear_consensus,
            "htf_aligned":      not htf_conflict,
            "regime_ok":        regime_ok,
            "funding_safe":     funding_safe,
            "rr_valid":         rr_valid if (is_bull_bias or is_bear_bias) else False,
            "level_structural": level_structural,
        }

        if entry_zone and (is_bull_bias or is_bear_bias) and execution_allowed:
            trade_plan = {
                "bias":         bias_direction,
                "direction":    "BUY" if is_bull_bias else "SELL",
                "level_source": level_source,
                "entry":        entry_zone.get("entry"),
                "stop_loss":    entry_zone.get("stop_loss"),
                "tp1":          entry_zone.get("tp1"),
                "tp2":          entry_zone.get("tp2"),
                "tp3":          entry_zone.get("tp3"),
                "rr_tp1":       entry_zone.get("rr_tp1"),
                "rr_tp2":       entry_zone.get("rr_tp2"),
                "risk_pct":     entry_zone.get("risk_pct"),
                "quality":      entry_zone.get("quality"),
                "pd_zone":      pd_result.zone,
                "killzone":     kz_status["current_session"],
                "is_killzone":  kz_status["is_killzone_active"],
                "in_ote":       pd_result.is_in_ote,
                "confidence":   score_pct,
                "exit_strategy": {
                    "tp1_action": "Close 50% & move SL to Break Even",
                    "tp2_action": "Close 30% & trail SL by 1 ATR",
                    "tp3_action": "Let remaining 20% run / manually trail"
                }
            }

        return {
            "symbol":        symbol,
            "timeframe":     req.timeframe,
            "htf":           req.htf,
            "current_price": current_price,
            "data_source":   data_source,
            "is_synthetic":  is_synthetic,

            "pd_zone": {
                "zone":           pd_result.zone,
                "zone_pct":       pd_result.zone_pct,
                "zone_color":     pd_result.zone_color,
                "signal":         pd_result.signal,
                "htf_bias":       pd_result.htf_bias,
                "trade_allowed":  pd_result.trade_allowed,
                "is_in_ote":      pd_result.is_in_ote,
                "distance_to_ote_pct": pd_result.distance_to_ote_pct,
                "levels": {
                    "range_high":         pd_result.range_high,
                    "range_low":          pd_result.range_low,
                    "equilibrium":        pd_result.equilibrium,
                    "premium_threshold":  pd_result.premium_threshold,
                    "discount_threshold": pd_result.discount_threshold,
                    "ote_low":            pd_result.ote_low,
                    "ote_high":           pd_result.ote_high,
                },
                "score": pd_score,
            },

            "liquidity_sweep": {
                "latest_sweep":     sweep_result.get("latest_sweep"),
                "bias_from_sweep":  sweep_result.get("bias_from_sweep"),
                "confirmed_count":  sweep_result.get("confirmed_count", 0),
                "total_pools":      len(sweep_result.get("pools", [])),
                "pools":            sweep_result.get("pools", [])[:6],
                "score":            sweep_score,
            },

            "ob_strength": {
                "total_obs":    len(scored_obs),
                "a_plus_count": sum(1 for s in scored_obs if s.grade == "A+"),
                "best_ob":      _ob_meter.to_dict(scored_obs[0]) if scored_obs else None,
                "top_obs":      [_ob_meter.to_dict(s) for s in scored_obs[:3]],
                "score":        ob_score,
            },

            "killzone": {
                **kz_status,
                "score": kz_score,
            },

            "fvg": {
                "summary":          fvg_data["summary"],
                "nearest":          fvg_data["nearest"],
                "ict_setup":        fvg_data["ict_setup"],
                "signals":          fvg_data["signals"],
                "bullish_fvgs":     fvg_data["bullish_fvgs"][:5],
                "bearish_fvgs":     fvg_data["bearish_fvgs"][:5],
                "bullish_breakers": fvg_data["bullish_breakers"][:3],
                "bearish_breakers": fvg_data["bearish_breakers"][:3],
            },

            "trade_plan": trade_plan,

            "confluence": {
                "total_score":  total_score,
                "max_score":    30,
                "score_pct":    score_pct,
                "grade":        grade,
                "bias":         bias_direction,
                "signal":       signal,
                "dir_votes":    round(dir_votes, 2),
                "htf_bias":     htf_bias,
                "adx":          round(adx_val, 1) if adx_val is not None else None,
                "funding_rate": round(funding_rate, 6) if funding_rate is not None else None,
                "execution_allowed": execution_allowed,
                "quality_gates": quality_gates,
                "veto_reasons": veto_reasons,
                "macro_restricted": macro_status["is_restricted"],
                "macro_message": macro_status["message"],
                "breakdown": {
                    "pd_zone":   pd_score,
                    "sweep":     sweep_score,
                    "ob":        ob_score,
                    "killzone":  kz_score,
                    "structure": structure_score,
                    "mm_flow":   mm_score,
                    "smt":       smt_score,
                    "vp":        vp_score,
                    "wyckoff":   wyckoff_score,
                },
                "smt": {
                    "is_divergent": smt_result.is_divergent if smt_result else False,
                    "type": smt_result.smt_type if smt_result else "NONE",
                    "description": smt_result.description if smt_result else "No SMT data",
                } if smt_result else None,
                "volume_profile": {
                    "poc_price": vp_result.poc_price,
                    "vah_price": vp_result.vah_price,
                    "val_price": vp_result.val_price,
                    "position":  vp_position,
                } if vp_result else None,
                "wyckoff": {
                    "schematic":        wyckoff_res.schematic,
                    "phase":            wyckoff_res.phase,
                    "phase_confidence": wyckoff_res.phase_confidence,
                    "signal":           wyckoff_res.signal,
                    "spring_detected":  wyckoff_res.spring_detected,
                    "utad_detected":    wyckoff_res.utad_detected,
                    "effect_projection": wyckoff_res.effect_projection,
                } if wyckoff_res else None,
                "volatility": {
                    "vol_regime":              garch_res.vol_regime,
                    "expected_daily_move_pct": garch_res.expected_daily_move_pct,
                    "atr_equivalent":          garch_res.atr_equivalent,
                } if garch_res else None,
            },
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Full analysis error")
        raise HTTPException(status_code=500, detail=f"Full analysis failed: {str(e)}")


# ─────────────────────────────────────────────────────────────────────────────
# FVG + BREAKER BLOCK endpoint
# ─────────────────────────────────────────────────────────────────────────────

class FVGRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1h", example="1h")
    limit: int = Field(150, ge=30, le=300)


@router.post("/fvg-breaker")
async def get_fvg_breaker(req: FVGRequest):
    """
    Fair Value Gap (FVG) + Breaker Block detection.
    - Detects all bullish/bearish FVGs (3-candle imbalance)
    - Identifies IFVG (Inversion FVG) when price mitigates through
    - Detects Consequent Encroachment (CE) level for each FVG
    - Finds Breaker Blocks (failed OBs that reversed)
    - Returns nearest key levels to current price
    """
    try:
        df_raw = await _data_engine.get_candles(req.symbol, req.timeframe, limit=req.limit)
        if df_raw is None or df_raw.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {req.symbol}")

        df, data_source, is_synthetic = _prep_df(df_raw, req.timeframe)
        result = _fvg_engine.analyze(df)
        return {
            "symbol":       req.symbol,
            "timeframe":    req.timeframe,
            "data_source":  data_source,
            "is_synthetic": is_synthetic,
            **_fvg_engine.to_dict(result),
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("FVG/Breaker error")
        raise HTTPException(status_code=500, detail=f"FVG/Breaker analysis failed: {str(e)}")


# ─────────────────────────────────────────────────────────────────────────────
# MARKET STRUCTURE (MSS/CHoCH) endpoint (Feature #1)
# ─────────────────────────────────────────────────────────────────────────────

class MarketStructureRequest(BaseModel):
    symbol: str = Field(..., example="BTCUSDT")
    timeframe: str = Field("1h", example="1h")
    lookback: int = Field(200, example=200, ge=50, le=500)
    swing_lookback: int = Field(5, example=5, ge=2, le=20)

@router.post("/market-structure")
async def get_market_structure(req: MarketStructureRequest):
    """
    Market Structure Analyzer.
    Detects HH, HL, LH, LL swing points.
    Identifies Break of Structure (BOS) and Change of Character (CHOCH).
    Returns overall market bias based on recent structure.
    """
    try:
        df_raw = await _data_engine.get_candles(req.symbol, req.timeframe, limit=req.lookback)
        if df_raw is None or df_raw.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {req.symbol}")

        df, data_source, is_synthetic = _prep_df(df_raw, req.timeframe)

        # Re-initialize engine if swing_lookback differs from default
        engine = _ms_engine if req.swing_lookback == 5 else MarketStructureAnalyzer(swing_lookback=req.swing_lookback)
        result = engine.analyze(df, symbol=req.symbol, timeframe=req.timeframe)

        # Map swing indices -> swing labels (HH, HL, LH, LL)
        swing_label_by_idx = {}
        for l in result.structure_labels:
            if l.label in ("HH", "HL", "LH", "LL"):
                swing_label_by_idx[l.index] = l.label

        # Build enriched structure events (both swing labels and close-break BOS/CHOCH)
        final_labels = []
        for l in result.structure_labels:
            if l.label in ("BOS", "CHOCH"):
                # Match the swing point whose level was broken (l.price is the broken swing level)
                broken_sw = None
                for sw in reversed(result.swing_points):
                    if sw.index < l.index and abs(sw.price - l.price) <= max(1e-8, abs(l.price) * 1e-6):
                        broken_sw = sw
                        break
                if broken_sw is not None:
                    sw_lbl = swing_label_by_idx.get(broken_sw.index, "Swing High" if broken_sw.type == "HIGH" else "Swing Low")
                    direction = "BULLISH" if broken_sw.type == "HIGH" else "BEARISH"
                else:
                    sw_lbl = "Structure Level"
                    direction = result.bias if result.bias in ("BULLISH", "BEARISH") else "BULLISH"
                final_labels.append({
                    "index": l.index,
                    "label": sw_lbl,
                    "is_break": True,
                    "break_type": l.label,
                    "direction": direction,
                    "broken_level": l.price,
                    "time": str(l.time) if l.time else None,
                })
            else:
                final_labels.append({
                    "index": l.index,
                    "label": l.label,
                    "is_break": False,
                    "break_type": None,
                    "direction": "BULLISH" if l.label in ("HH", "HL") else "BEARISH",
                    "broken_level": l.price,
                    "time": str(l.time) if l.time else None,
                })

        return {
            "symbol": result.symbol,
            "timeframe": result.timeframe,
            "data_source": data_source,
            "is_synthetic": is_synthetic,
            "bias": result.bias,
            "swing_points": [
                {
                    "index": s.index,
                    "price": s.price,
                    "type": s.type,
                    "swing_label": swing_label_by_idx.get(s.index, s.type),
                    "time": str(s.time) if s.time else None,
                } for s in result.swing_points[-20:]
            ],
            "structure_labels": final_labels[-25:],
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Market structure error")
        raise HTTPException(status_code=500, detail=f"Market structure analysis failed: {str(e)}")


# ─────────────────────────────────────────────────────────────────────────────
# SESSION PAIRS — top volume pairs per killzone
# ─────────────────────────────────────────────────────────────────────────────


@router.get("/session-pairs")
async def get_session_pairs(
    session: Optional[str] = Query(None, description="Override session: ASIA|LONDON|NY_OPEN|NY_PM|DEAD"),
    top_n:   int           = Query(20,   ge=5, le=50, description="Max pairs to return"),
):
    """
    Returns top-volume trading pairs for the current (or specified) trading session.
    Live data from Binance 24hr ticker. Cached 60 seconds.
    """
    try:
        result = await _session_engine.get_session_pairs(
            session_override=session,
            top_n=top_n,
        )
        return _session_engine.to_dict(result)
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Session pairs error")
        raise HTTPException(status_code=500, detail=f"Session pairs fetch failed: {str(e)}")


# ─────────────────────────────────────────────────────────────────────────────
# MMFlow and Volatility Endpoints (Sprint A additions)
# ─────────────────────────────────────────────────────────────────────────────

@router.post("/mm-flow")
async def get_mm_flow(req: MMFlowRequest):
    """Get market maker flow analysis."""
    try:
        df = await _data_engine.get_candles(req.symbol, req.timeframe, limit=req.limit)
        if df is None or df.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {req.symbol}")
        
        result = _mm_engine.analyze(df)
        return {
            "symbol": req.symbol,
            "timeframe": req.timeframe,
            "candle_delta": result.candle_delta,
            "cumulative_delta": result.cumulative_delta,
            "delta_trend": result.delta_trend,
            "vwap_deviation_pct": result.vwap_deviation_pct,
            "price_vs_vwap": result.price_vs_vwap,
            "mm_phase": result.mm_phase,
            "absorption_detected": result.absorption_detected,
            "confluence_score": result.confluence_score,
        }
    except Exception as e:
        logger.exception("MM Flow error")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/volatility")
async def get_volatility(req: VolatilityRequest):
    """Get GARCH volatility forecast for SL sizing."""
    try:
        df = await _data_engine.get_candles(req.symbol, req.timeframe, limit=req.limit)
        if df is None or df.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {req.symbol}")
        
        result = _garch_engine.analyze(df)
        return {
            "symbol": req.symbol,
            "timeframe": req.timeframe,
            "vol_regime": result.vol_regime,
            "current_vol_daily": result.current_vol_daily,
            "expected_daily_move_pct": result.expected_daily_move_pct,
            "atr_equivalent": result.atr_equivalent,
        }
    except Exception as e:
        logger.exception("Volatility error")
        raise HTTPException(status_code=500, detail=str(e))


# ─────────────────────────────────────────────────────────────────────────────
# Sprint B Endpoints: Wyckoff, Options/Perps, MTF Alignment
# ─────────────────────────────────────────────────────────────────────────────

@router.post("/wyckoff")
async def get_wyckoff(req: WyckoffRequest):
    """Detect Wyckoff phases (Accumulation / Distribution) for macro context."""
    try:
        df_raw = await _data_engine.get_candles(req.symbol, req.timeframe, limit=req.limit)
        if df_raw is None or df_raw.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {req.symbol}")
        df, data_source, is_synthetic = _prep_df(df_raw, req.timeframe)
        result = _wyckoff_engine.analyze(df, lookback=req.limit)
        return {
            "symbol": req.symbol,
            "timeframe": req.timeframe,
            "schematic": result.schematic,
            "phase": result.phase,
            "phase_confidence": result.phase_confidence,
            "is_actionable": result.is_actionable,
            "signal": result.signal,
            "events": [
                {
                    "name": e.name,
                    "description": e.description,
                    "bar_idx": e.bar_idx,
                    "price": round(float(e.price), 6),
                    "phase": e.phase,
                }
                for e in result.events
            ],
            "description": result.description,
            "range_high": result.trading_range_high,
            "range_low": result.trading_range_low,
            "cause_bars": result.cause_bars,
            "effect_projection": result.effect_projection,
            "spring_detected": result.spring_detected,
            "utad_detected": result.utad_detected,
            "spring_price": result.spring_price,
        }
    except Exception as e:
        logger.exception("Wyckoff error")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/options-perps")
async def get_options_perps(req: OptionsPerpsRequest):
    """Options & perps analysis connected to REAL live Binance/OKX perpetuals + Deribit/OKX options feeds."""
    try:
        df_raw = await _data_engine.get_candles(req.symbol, "1d", limit=35)
        if df_raw is None or df_raw.empty:
            raise HTTPException(status_code=404, detail=f"No candle data for {req.symbol}")

        df, data_source, is_synthetic = _prep_df(df_raw, "1d")
        spot_price = float(df["close"].iloc[-1])

        # Realized 30-day annualized volatility (explicitly labeled as RV, never spoofed as IV)
        returns = df["close"].pct_change().dropna()
        realized_vol_30d_pct = round(float(returns.std() * (365 ** 0.5)) * 100.0, 2) if len(returns) > 1 else None

        # Fetch live perpetual futures + live options market data in parallel
        perp_snap, live_options = await asyncio.gather(
            _fetch_live_perp_snapshot(req.symbol, spot_price, df),
            _fetch_live_options_snapshot(req.symbol, spot_price),
        )
        live_funding = perp_snap["funding_8h_pct"]
        live_ls = perp_snap["ls_ratio"]
        live_mark = perp_snap["mark_price"]
        live_oi_trend = perp_snap["oi_trend"]
        live_oi_change = perp_snap.get("oi_change_pct")

        result = _options_engine.analyze(
            spot_price=spot_price,
            iv_30d=None,
            funding_rate_8h=live_funding,
            long_short_ratio=live_ls,
            perp_price=live_mark,
            oi_trend=live_oi_trend,
            live_options=live_options,
        )

        has_live_perp = perp_snap["source"] is not None
        has_live_opt = bool(result.options_available)
        disclaimer_parts = []
        if not has_live_perp:
            disclaimer_parts.append("Live perpetuals feed (Binance/OKX) sedang tidak terjangkau; metrik perpetual ditampilkan sebagai N/A.")
        if not has_live_opt:
            disclaimer_parts.append(f"Tidak ada pasar opsi publik aktif (Deribit/OKX) untuk {req.symbol.upper()} — metrik Max Pain, PCR, dan Skew tidak disintesis.")
        disclaimer = " ".join(disclaimer_parts) if disclaimer_parts else None

        return {
            "symbol": req.symbol.upper(),
            "data_source": data_source,
            "is_synthetic": is_synthetic,
            "perp_source": perp_snap["source"] or "unavailable",
            "options_available": has_live_opt,
            "options_source": result.options_source,
            "spot_price": result.spot_price,
            "mark_price": live_mark,
            "iv_30d_pct": result.iv_30d,
            "realized_vol_30d_pct": realized_vol_30d_pct,
            "put_call_ratio": result.put_call_ratio,
            "max_pain": result.max_pain_strike,
            "skew_pct": result.skew,
            "options_bias": result.options_bias,
            "signals": result.signals,
            "confluence_score": result.confluence_score,
            "funding_rate_8h": round(live_funding, 4) if live_funding is not None else None,
            "funding_annualized": result.perp.funding_annualized if (result.perp and live_funding is not None) else None,
            "funding_sentiment": result.perp.funding_sentiment if (result.perp and live_funding is not None) else "UNAVAILABLE",
            "oi_trend": live_oi_trend,
            "oi_change_pct": live_oi_change,
            "open_interest_usd": round(perp_snap["oi_usd"], 2) if perp_snap["oi_usd"] is not None else None,
            "open_interest_coins": round(perp_snap["oi_coins"], 2) if perp_snap["oi_coins"] is not None else None,
            "long_short_ratio": round(live_ls, 3) if live_ls is not None else None,
            "ls_signal": result.perp.ls_signal if (result.perp and live_ls is not None) else "UNAVAILABLE",
            "basis_pct": result.perp.basis_pct if (result.perp and live_mark is not None) else None,
            "carry_signal": result.perp.carry_signal if (result.perp and live_mark is not None) else "FLAT",
            "data_disclaimer": disclaimer,
        }
    except Exception as e:
        logger.exception("Options/Perps error")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/mtf-alignment")
async def get_mtf_alignment(req: MTFAlignmentRequest):
    """True Multi-Timeframe Alignment Check (1w, 1d, 4h, 1h, 15m, 5m) fetched in parallel."""
    try:
        tfs = ["1w", "1d", "4h", "1h", "15m", "5m"]
        raw_dfs = await asyncio.gather(
            *[_data_engine.get_candles(req.symbol, tf, limit=100) for tf in tfs]
        )
        candles_by_tf = {}
        for tf, df_raw in zip(tfs, raw_dfs):
            df, _, _ = _prep_df(df_raw, tf)
            candles_by_tf[tf] = df
            
        result = _mtf_engine.analyze(candles_by_tf, req.symbol)
        return {
            "symbol": req.symbol,
            "dominant_bias": result["dominant_bias"],
            "confirmed": result["confirmed"],
            "confirmation_level": result["confirmation_level"],
            "agreement_score": result["agreement_score"],
            "total_timeframes": result.get("total_timeframes", len(tfs)),
            "per_tf": result["per_tf"],
        }
    except Exception as e:
        logger.exception("MTF Alignment error")
        raise HTTPException(status_code=500, detail=str(e))

