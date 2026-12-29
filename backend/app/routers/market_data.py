"""Market data API endpoints — V3 resilient with backend exchange proxies & live health."""

import asyncio
import time
from typing import Optional
import httpx
from fastapi import APIRouter, Query
from app.engines.market_data import (
    MarketDataEngine,
    TIMEFRAME_REGEX,
    SOURCE_SYNTHETIC,
)

router = APIRouter(prefix="/api/v1/market", tags=["Market Data"])

data_engine = MarketDataEngine()

_TICKERS_CACHE: dict = {"ts": 0.0, "data": [], "source": "none"}
_DERIV_CACHE: dict = {}
_HEALTH_CACHE: dict = {"ts": 0.0, "data": None}


@router.get("/symbols")
async def list_symbols():
    """List available trading symbols dynamically from Binance/OKX."""
    symbols = await data_engine.fetch_symbols()
    return {"symbols": symbols}


@router.get("/tickers")
async def get_top_tickers(
    limit: int = Query(50, ge=5, le=100),
    symbols: Optional[str] = Query(None, description="Optional comma-separated symbols e.g. BTCUSDT,ETHUSDT"),
):
    """
    Backend proxy for 24h USDT tickers (OKX -> Binance fallback).
    Keeps Screener & Watchlist working even when Binance is blocked by client ISP.
    """
    now = time.time()
    all_tickers = _TICKERS_CACHE["data"]
    source = _TICKERS_CACHE["source"]

    if not all_tickers or (now - _TICKERS_CACHE["ts"]) > 15.0:
        fetched = []
        src = "none"
        # 1. Try OKX Spot Tickers first (reliable globally, incl. Indonesia)
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.get("https://www.okx.com/api/v5/market/tickers", params={"instType": "SPOT"})
                if r.status_code == 200:
                    rows = r.json().get("data", [])
                    for row in rows:
                        inst = str(row.get("instId", ""))
                        if not inst.endswith("-USDT"):
                            continue
                        sym = inst.replace("-", "")
                        if any(x in sym for x in ("UPUSDT", "DOWNUSDT", "BULLUSDT", "BEARUSDT")) or sym in ("USDCUSDT", "TUSDUSDT", "FDUSDUSDT"):
                            continue
                        last = float(row.get("last") or 0)
                        open24 = float(row.get("open24h") or 0)
                        qvol = float(row.get("volCcy24h") or 0)
                        if last <= 0:
                            continue
                        chg = ((last - open24) / open24 * 100.0) if open24 > 0 else 0.0
                        fetched.append({
                            "symbol": sym,
                            "lastPrice": last,
                            "priceChangePercent": round(chg, 2),
                            "quoteVolume": qvol,
                            "highPrice": float(row.get("high24h") or last),
                            "lowPrice": float(row.get("low24h") or last),
                        })
                    if fetched:
                        src = "okx"
        except Exception:
            pass

        # 2. Fallback to Binance Spot 24hr tickers
        if not fetched:
            try:
                async with httpx.AsyncClient(timeout=5.0) as client:
                    r = await client.get("https://api.binance.com/api/v3/ticker/24hr")
                    if r.status_code == 200:
                        rows = r.json()
                        for t in rows:
                            sym = str(t.get("symbol", ""))
                            if not sym.endswith("USDT"):
                                continue
                            if any(x in sym for x in ("UPUSDT", "DOWNUSDT", "BULLUSDT", "BEARUSDT")) or sym in ("USDCUSDT", "TUSDUSDT", "FDUSDUSDT"):
                                continue
                            last = float(t.get("lastPrice") or 0)
                            if last <= 0:
                                continue
                            fetched.append({
                                "symbol": sym,
                                "lastPrice": last,
                                "priceChangePercent": round(float(t.get("priceChangePercent") or 0), 2),
                                "quoteVolume": float(t.get("quoteVolume") or 0),
                                "highPrice": float(t.get("highPrice") or last),
                                "lowPrice": float(t.get("lowPrice") or last),
                            })
                        if fetched:
                            src = "binance"
            except Exception:
                pass

        if fetched:
            fetched.sort(key=lambda x: x["quoteVolume"], reverse=True)
            all_tickers = fetched
            source = src
            _TICKERS_CACHE.update({"ts": now, "data": all_tickers, "source": source})

    if symbols:
        wanted = {s.strip().upper() for s in symbols.split(",") if s.strip()}
        filtered = [t for t in all_tickers if t["symbol"] in wanted]
        return {"source": source, "count": len(filtered), "tickers": filtered}

    sliced = all_tickers[:limit]
    return {"source": source, "count": len(sliced), "tickers": sliced}


@router.get("/derivatives/{symbol}")
async def get_derivatives_bar(symbol: str):
    """
    Backend proxy for live derivatives bar (Funding Rate, Next Funding Time,
    Mark/Index Price, Open Interest + Change %, Long/Short Ratio).
    Tries OKX Swap first (globally reachable), falls back to Binance Futures.
    """
    sym = symbol.upper()
    if not sym.endswith("USDT"):
        sym = f"{sym}USDT"
    base = sym[:-4]
    okx_inst = f"{base}-USDT-SWAP"

    now = time.time()
    cached = _DERIV_CACHE.get(sym)
    if cached and (now - cached["ts"]) < 20.0:
        return cached["data"]

    result = {
        "symbol": sym,
        "source": "none",
        "hasFutures": False,
        "fundingRate": None,
        "nextFundingTime": None,
        "openInterest": None,
        "openInterestChange": None,
        "longRatio": None,
        "shortRatio": None,
        "markPrice": None,
        "indexPrice": None,
    }

    # 1. Try OKX Public V5 Swap API
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            r_f, r_mp, r_idx, r_oi, r_oih, r_ls = await asyncio.gather(
                client.get("https://www.okx.com/api/v5/public/funding-rate", params={"instId": okx_inst}),
                client.get("https://www.okx.com/api/v5/public/mark-price", params={"instType": "SWAP", "instId": okx_inst}),
                client.get("https://www.okx.com/api/v5/market/index-tickers", params={"instId": f"{base}-USDT"}),
                client.get("https://www.okx.com/api/v5/public/open-interest", params={"instType": "SWAP", "instId": okx_inst}),
                client.get("https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-volume", params={"ccy": base, "period": "5m"}),
                client.get("https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio", params={"ccy": base, "period": "5m"}),
                return_exceptions=True,
            )
            if hasattr(r_f, "status_code") and r_f.status_code == 200:
                df_rows = r_f.json().get("data", [])
                if df_rows:
                    result["hasFutures"] = True
                    result["source"] = "okx"
                    result["fundingRate"] = float(df_rows[0].get("fundingRate") or 0) * 100.0
                    ft = df_rows[0].get("fundingTime")
                    result["nextFundingTime"] = int(ft) if ft else None
            if hasattr(r_mp, "status_code") and r_mp.status_code == 200:
                mp_rows = r_mp.json().get("data", [])
                if mp_rows:
                    result["markPrice"] = float(mp_rows[0].get("markPx") or 0) or None
            if hasattr(r_idx, "status_code") and r_idx.status_code == 200:
                idx_rows = r_idx.json().get("data", [])
                if idx_rows:
                    result["indexPrice"] = float(idx_rows[0].get("idxPx") or 0) or None
            if hasattr(r_oi, "status_code") and r_oi.status_code == 200:
                oi_rows = r_oi.json().get("data", [])
                if oi_rows:
                    oi_usd = float(oi_rows[0].get("oiUsd") or 0)
                    if oi_usd > 0:
                        result["openInterest"] = oi_usd
            if hasattr(r_oih, "status_code") and r_oih.status_code == 200:
                oih_rows = r_oih.json().get("data", [])
                if isinstance(oih_rows, list) and len(oih_rows) >= 2:
                    curr = float(oih_rows[0][1] or 0)
                    prev = float(oih_rows[1][1] or 0)
                    if prev > 0 and curr > 0:
                        result["openInterestChange"] = ((curr - prev) / prev) * 100.0
            if hasattr(r_ls, "status_code") and r_ls.status_code == 200:
                ls_rows = r_ls.json().get("data", [])
                if ls_rows and len(ls_rows[0]) >= 2:
                    ratio = float(ls_rows[0][1] or 0)
                    if ratio > 0:
                        long_pct = (ratio / (1.0 + ratio)) * 100.0
                        result["longRatio"] = round(long_pct, 2)
                        result["shortRatio"] = round(100.0 - long_pct, 2)
    except Exception:
        pass

    # 2. Fallback to Binance Futures API
    if not result["hasFutures"]:
        try:
            async with httpx.AsyncClient(timeout=4.0) as client:
                r_prem, r_oih, r_ls = await asyncio.gather(
                    client.get("https://fapi.binance.com/fapi/v1/premiumIndex", params={"symbol": sym}),
                    client.get("https://fapi.binance.com/futures/data/openInterestHist", params={"symbol": sym, "period": "5m", "limit": 2}),
                    client.get("https://fapi.binance.com/futures/data/globalLongShortAccountRatio", params={"symbol": sym, "period": "5m", "limit": 2}),
                    return_exceptions=True,
                )
                if hasattr(r_prem, "status_code") and r_prem.status_code == 200:
                    prem = r_prem.json()
                    if isinstance(prem, dict) and not prem.get("code"):
                        result["hasFutures"] = True
                        result["source"] = "binance"
                        result["fundingRate"] = float(prem.get("lastFundingRate") or 0) * 100.0
                        result["nextFundingTime"] = int(prem.get("nextFundingTime") or 0) or None
                        result["markPrice"] = float(prem.get("markPrice") or 0) or None
                        result["indexPrice"] = float(prem.get("indexPrice") or 0) or None
                if hasattr(r_oih, "status_code") and r_oih.status_code == 200:
                    hist = r_oih.json()
                    if isinstance(hist, list) and hist:
                        hist.sort(key=lambda x: x.get("timestamp", 0))
                        result["openInterest"] = float(hist[-1].get("sumOpenInterestValue") or 0) or None
                        if len(hist) >= 2:
                            prev = float(hist[-2].get("sumOpenInterestValue") or 0)
                            curr = float(hist[-1].get("sumOpenInterestValue") or 0)
                            if prev > 0 and curr > 0:
                                result["openInterestChange"] = ((curr - prev) / prev) * 100.0
                if hasattr(r_ls, "status_code") and r_ls.status_code == 200:
                    ls = r_ls.json()
                    if isinstance(ls, list) and ls:
                        result["longRatio"] = round(float(ls[0].get("longAccount") or 0) * 100.0, 2)
                        result["shortRatio"] = round(float(ls[0].get("shortAccount") or 0) * 100.0, 2)
        except Exception:
            pass

    _DERIV_CACHE[sym] = {"ts": now, "data": result}
    return result


@router.get("/exchange-status")
async def get_exchange_status():
    """
    Live connectivity health check for actual market-data feeds (OKX, Binance, Deribit).
    Replaces hardcoded static 'LIVE' badges in the frontend Sidebar.
    """
    now = time.time()
    if _HEALTH_CACHE["data"] and (now - _HEALTH_CACHE["ts"]) < 30.0:
        return _HEALTH_CACHE["data"]

    async def _probe(name: str, url: str) -> dict:
        t0 = time.time()
        try:
            async with httpx.AsyncClient(timeout=3.0) as client:
                r = await client.get(url)
                ms = round((time.time() - t0) * 1000)
                return {"name": name, "online": r.status_code == 200, "latency_ms": ms}
        except Exception:
            return {"name": name, "online": False, "latency_ms": None}

    exchanges = await asyncio.gather(
        _probe("OKX", "https://www.okx.com/api/v5/public/time"),
        _probe("Binance", "https://api.binance.com/api/v3/ping"),
        _probe("Deribit", "https://www.deribit.com/api/v2/public/test"),
    )
    payload = {"exchanges": list(exchanges), "checked_at": int(now)}
    _HEALTH_CACHE.update({"ts": now, "data": payload})
    return payload


@router.get("/candles/{symbol}")
async def get_candles(
    symbol: str,
    timeframe: str = Query("1h", pattern=TIMEFRAME_REGEX),
    limit: int = Query(200, ge=1, le=1000),
):
    """
    Get OHLCV candle data for a symbol.
    Automatically tries OKX -> Binance -> sample data fallback.
    """
    df, source = await data_engine.get_candles_with_source(symbol.upper(), timeframe, limit)

    if df.empty:
        return {
            "symbol": symbol.upper(), "timeframe": timeframe,
            "source": "none", "is_synthetic": False,
            "count": 0, "candles": [],
        }

    candles = df.to_dict(orient="records")
    for c in candles:
        ot = c.get("open_time")
        if hasattr(ot, "isoformat"):
            c["open_time"] = ot.isoformat() + "Z"

    return {
        "symbol": symbol.upper(),
        "timeframe": timeframe,
        "source": source,
        "is_synthetic": source == SOURCE_SYNTHETIC,
        "count": len(candles),
        "candles": candles,
    }
