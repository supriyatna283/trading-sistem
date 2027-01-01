"""
Market Data Engine (V2 - Resilient)
====================================
Collects and processes OHLCV data from Binance REST API.
Supports multi-timeframe aggregation, normalization, and caching via Redis.
Includes SSL workaround and graceful fallback to sample data.
In-memory cache TTL 30s as fallback when Redis is not available.
"""

import httpx
import pandas as pd
import numpy as np
from datetime import datetime, timedelta, timezone
from typing import List, Optional, Dict, Tuple
import asyncio
import json
import time
import logging

logger = logging.getLogger(__name__)

# In-memory cache: {key: {"df": DataFrame, "ts": float, "source": str}}
_MEM_CACHE: Dict[str, dict] = {}
_MEM_CACHE_TTL = 60  # default fallback TTL in seconds

# Timeframe-aware TTL: higher timeframes change much less frequently
TIMEFRAME_CACHE_TTL: Dict[str, int] = {
    "1m": 20,
    "5m": 35,
    "15m": 60,
    "30m": 90,
    "1h": 120,
    "2h": 180,
    "4h": 240,
    "1d": 300,
    "1w": 600,
}

# In-flight locks to deduplicate concurrent identical (symbol, timeframe) requests
_INFLIGHT_LOCKS: Dict[str, asyncio.Lock] = {}

# Historical backtest candle cache: {key: {"df": DataFrame, "ts": float}}
_HIST_CACHE: Dict[str, dict] = {}
_HIST_CACHE_TTL = 900  # 15 minutes

# Timeframe mapping
TIMEFRAME_MAP = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1h",
    "2h": "2h",
    "4h": "4h",
    "1d": "1d",
    "1w": "1w",
}

TIMEFRAME_MINUTES = {
    "1m": 1,
    "5m": 5,
    "15m": 15,
    "30m": 30,
    "1h": 60,
    "2h": 120,
    "4h": 240,
    "1d": 1440,
    "1w": 10080,
}

# Single source of truth for timeframes accepted by the API layer.
# Routers build their validation regex from this so FE/BE can never drift apart.
SUPPORTED_TIMEFRAMES = tuple(TIMEFRAME_MINUTES.keys())
TIMEFRAME_REGEX = "^(" + "|".join(SUPPORTED_TIMEFRAMES) + ")$"

# Data-source labels returned to clients so they can tell real data from simulated.
SOURCE_OKX = "okx"
SOURCE_BINANCE = "binance"
SOURCE_SYNTHETIC = "synthetic"

# Base prices for sample data fallback
BASE_PRICES = {
    "BTCUSDT": 67000, "ETHUSDT": 3400, "BNBUSDT": 580,
    "SOLUSDT": 145, "XRPUSDT": 0.62, "ADAUSDT": 0.45,
    "DOGEUSDT": 0.12, "AVAXUSDT": 35, "DOTUSDT": 7.5,
    "LINKUSDT": 15, "EURUSD": 1.08, "GBPUSD": 1.26,
    "USDJPY": 149.5, "XAUUSD": 2650, "XAUUSDT": 2650, "GIGGLEUSDT": 36.43,
}


class MarketDataEngine:
    """Fetches, normalizes, and caches market OHLCV data with resilient fallback."""

    BINANCE_BASE = "https://api.binance.com/api/v3"
    BINANCE_FUTURES_BASE = "https://fapi.binance.com/fapi/v1"
    OKX_BASE = "https://www.okx.com/api/v5"

    def __init__(self, redis_client=None):
        self.redis = redis_client
        
        # Support HTTP Proxy for regions where Binance might be blocked
        import os
        proxy_url = os.environ.get("HTTP_PROXY") or os.environ.get("HTTPS_PROXY")
        
        # SSL verify=False + follow_redirects for environments with SSL issues
        # Reduced timeout to 5.0s for snappier fallbacks
        self.client = httpx.AsyncClient(
            timeout=5.0,
            verify=False,
            follow_redirects=True,
            proxy=proxy_url if proxy_url else None,
            headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
            }
        )
        self._mem_cache = _MEM_CACHE  # shared across instances
        self._symbols_cache = {"data": None, "ts": 0}

    async def fetch_symbols(self) -> List[Dict]:
        """Fetch all USDT trading pairs from OKX with caching."""
        now = time.time()
        if self._symbols_cache["data"] and (now - self._symbols_cache["ts"]) < 300:
            return self._symbols_cache["data"]

        symbols_dict = {}

        # Primary: OKX SWAP instruments (perpetual futures)
        try:
            url = f"{self.OKX_BASE}/public/instruments"
            params = {"instType": "SWAP"}
            resp = await self.client.get(url, params=params)
            resp.raise_for_status()
            data = resp.json()

            if data.get("code") == "0" and data.get("data"):
                for inst in data["data"]:
                    inst_id = inst.get("instId", "")
                    # Only USDT-margined pairs
                    if inst_id.endswith("-USDT-SWAP") and inst.get("state") == "live":
                        # Convert OKX format (BTC-USDT-SWAP) to standard (BTCUSDT)
                        base = inst_id.split("-")[0]
                        symbol = f"{base}USDT"
                        symbols_dict[symbol] = {
                            "symbol": symbol,
                            "baseAsset": base,
                            "quoteAsset": "USDT",
                            "name": f"{base} / USDT",
                            "category": "crypto",
                            "exchange": "okx",
                        }
                logger.info(f"📊 OKX: Loaded {len(symbols_dict)} USDT-SWAP instruments")
        except Exception as e:
            logger.error(f"Failed to fetch OKX instruments: {e}")

        # Fallback: OKX SPOT instruments
        if not symbols_dict:
            try:
                url = f"{self.OKX_BASE}/public/instruments"
                params = {"instType": "SPOT"}
                resp = await self.client.get(url, params=params)
                resp.raise_for_status()
                data = resp.json()

                if data.get("code") == "0" and data.get("data"):
                    for inst in data["data"]:
                        inst_id = inst.get("instId", "")
                        if inst_id.endswith("-USDT") and inst.get("state") == "live":
                            base = inst_id.split("-")[0]
                            symbol = f"{base}USDT"
                            symbols_dict[symbol] = {
                                "symbol": symbol,
                                "baseAsset": base,
                                "quoteAsset": "USDT",
                                "name": f"{base} / USDT",
                                "category": "crypto",
                                "exchange": "okx",
                            }
                    logger.info(f"📊 OKX SPOT fallback: Loaded {len(symbols_dict)} instruments")
            except Exception as e:
                logger.error(f"Failed to fetch OKX SPOT instruments: {e}")

        symbols = list(symbols_dict.values())
        symbols.sort(key=lambda x: x["symbol"])

        if symbols:
            self._symbols_cache = {"data": symbols, "ts": now}
            return symbols

        # Ultimate fallback: top pairs
        logger.warning("All OKX fetches failed, using static fallback list")
        return [
            {"symbol": "BTCUSDT", "name": "Bitcoin / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "ETHUSDT", "name": "Ethereum / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "SOLUSDT", "name": "Solana / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "BNBUSDT", "name": "BNB / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "XRPUSDT", "name": "XRP / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "DOGEUSDT", "name": "DOGE / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "ADAUSDT", "name": "ADA / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "AVAXUSDT", "name": "AVAX / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "DOTUSDT", "name": "DOT / USDT", "category": "crypto", "exchange": "okx"},
            {"symbol": "LINKUSDT", "name": "LINK / USDT", "category": "crypto", "exchange": "okx"},
        ]

    # ---------------------------------------------------------
    # OKX (Primary for HF)
    # ---------------------------------------------------------
    async def fetch_okx_candles(
        self, symbol: str, interval: str = "1h", limit: int = 200
    ) -> pd.DataFrame:
        """Fetch OHLCV from OKX REST API."""
        # NOTE: OKX's plain "1D"/"1W" bars open at 00:00 UTC+8 (16:00 UTC), which does
        # not match Binance nor the UTC-based session logic. The "utc" variants open at
        # 00:00 UTC so daily/weekly candles line up with every other data source.
        okx_interval_map = {
            "1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m",
            "1h": "1H", "2h": "2H", "4h": "4H", "1d": "1Dutc", "1w": "1Wutc",
        }
        
        # Map XAUUSDT to PAXGUSDT for real gold data
        fetch_symbol = "PAXGUSDT" if symbol.upper() == "XAUUSDT" else symbol.upper()
        
        # OKX format is instId=BTC-USDT
        okx_symbol = fetch_symbol.replace("USDT", "-USDT")
        bar = okx_interval_map.get(interval, "1H")
        
        url = f"{self.OKX_BASE}/market/candles"
        # OKX caps `/market/candles` at 300 bars per request. Paginate with `after`
        # when the caller requests more (e.g. limit=500 for the main chart).
        try:
            raw_rows: list = []
            remaining = max(1, int(limit))
            after_cursor: Optional[str] = None

            while remaining > 0:
                batch_limit = min(remaining, 300)
                params: Dict[str, object] = {
                    "instId": okx_symbol,
                    "bar": bar,
                    "limit": batch_limit,
                }
                if after_cursor is not None:
                    params["after"] = after_cursor

                resp = await self.client.get(url, params=params)
                resp.raise_for_status()
                data = resp.json()

                batch = data.get("data") if data.get("code") == "0" else None
                if not batch:
                    break

                raw_rows.extend(batch)
                remaining -= len(batch)
                # OKX returns newest first; batch[-1][0] is the oldest timestamp in ms
                after_cursor = str(batch[-1][0])
                if len(batch) < batch_limit:
                    break

            if not raw_rows:
                logger.warning(f"OKX returned no data for {symbol}")
                return self._empty_df()

            # OKX returns: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
            rows = []
            for r in raw_rows:
                rows.append({
                    "open_time": int(r[0]),
                    "open": float(r[1]),
                    "high": float(r[2]),
                    "low": float(r[3]),
                    "close": float(r[4]),
                    "volume": float(r[5]),
                })
            
            df = pd.DataFrame(rows)
            df = self._normalize(df, symbol, interval)
            # OKX returns newest first, so sort chronologically
            df = df.sort_values("open_time").reset_index(drop=True)
            await self._cache(symbol, interval, df, SOURCE_OKX)
            return df
        except Exception as e:
            logger.error(f"OKX fetch error for {symbol} ({interval}): {e}")
            return self._empty_df()

    async def close(self):
        await self.client.aclose()

    # ---------------------------------------------------------
    # Binance (Primary)
    # ---------------------------------------------------------
    async def fetch_binance_candles(
        self, symbol: str, interval: str = "1h", limit: int = 200
    ) -> pd.DataFrame:
        """Fetch OHLCV from Binance REST API (supports up to 1000 per request)."""
        binance_interval_map = {
            "1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m",
            "1h": "1h", "4h": "4h", "1d": "1d", "1w": "1w",
        }
        
        # Map XAUUSDT to PAXGUSDT for real gold data
        fetch_symbol = "PAXGUSDT" if symbol.upper() == "XAUUSDT" else symbol.upper()
        
        bi = binance_interval_map.get(interval, "1h")
        
        async def _fetch(baseUrl: str):
            all_data = []
            remaining = limit
            end_time = None
            url = f"{baseUrl}/klines"
            
            while remaining > 0:
                batch_size = min(remaining, 1000)
                params = {
                    "symbol": fetch_symbol,
                    "interval": bi,
                    "limit": batch_size,
                }
                if end_time:
                    params["endTime"] = end_time
                
                resp = await self.client.get(url, params=params)
                resp.raise_for_status()
                data = resp.json()
                
                if not data:
                    break
                
                all_data.extend(data)
                remaining -= len(data)
                end_time = int(data[0][0]) - 1
                
                if len(data) < batch_size:
                    break
            return all_data

        try:
            try:
                all_data = await _fetch(self.BINANCE_BASE)
            except httpx.HTTPStatusError as e:
                # Fallback to futures if bad request (not listed on spot)
                if e.response.status_code == 400:
                    all_data = await _fetch(self.BINANCE_FUTURES_BASE)
                else:
                    raise e
            
            if not all_data:
                logger.warning(f"Binance returned no data for {symbol}")
                return self._empty_df()
            
            # Binance returns: [open_time, o, h, l, c, vol, close_time, quote_vol, trades, ...]
            rows = []
            for r in all_data:
                try:
                    rows.append({
                        "open_time": int(r[0]),
                        "open": r[1],
                        "high": r[2],
                        "low": r[3],
                        "close": r[4],
                        "volume": r[5],
                    })
                except (ValueError, IndexError) as e:
                    logger.warning(f"Failed to parse Binance candle row {r}: {e}")
                    continue
            
            df = pd.DataFrame(rows)
            df = self._normalize(df, symbol, interval)
            df = df.sort_values("open_time").reset_index(drop=True)
            await self._cache(symbol, interval, df, SOURCE_BINANCE)
            return df
        except httpx.HTTPStatusError as e:
            logger.error(f"Binance HTTP error for {symbol} ({interval}): {e.response.status_code} - {e.response.text}")
            return self._empty_df()
        except Exception as e:
            logger.exception(f"Binance fetch error for {symbol} ({interval}): {e}")
            return self._empty_df()



    async def fetch_historical_candles(
        self, symbol: str, interval: str, start_ts: int, end_ts: int
    ) -> pd.DataFrame:
        """
        Fetch historical candles for backtesting with 15-minute caching and fast OKX-first lookup.
        Caps bar count to 500 bars so widget backtests complete in <500ms without multi-page stalls.
        """
        sym = symbol.upper()
        interval_ms_map = {
            "1m": 60000, "5m": 300000, "15m": 900000, "30m": 1800000,
            "1h": 3600000, "2h": 7200000, "4h": 14400000, "1d": 86400000, "1w": 604800000,
        }
        interval_ms = interval_ms_map.get(interval, 3600000)
        requested_bars = max(240, int((end_ts - start_ts) / interval_ms))
        target_bars = min(500, requested_bars)

        days_bucket = max(1, round((end_ts - start_ts) / 86400000))
        cache_key = f"hist:{sym}:{interval}:{days_bucket}"
        now = time.time()

        cached_hist = _HIST_CACHE.get(cache_key)
        if cached_hist and (now - cached_hist["ts"]) < _HIST_CACHE_TTL:
            return cached_hist["df"].copy()

        # Check if regular candle cache already has enough bars
        mem_cached = await self._get_cache(sym, interval, max_age=300)
        if mem_cached is not None and len(mem_cached) >= min(target_bars, 260):
            _HIST_CACHE[cache_key] = {"df": mem_cached.copy(), "ts": now}
            return mem_cached.copy()

        # 1. Primary: Fast OKX paginated fetch (at most 2 requests for 500 bars)
        df = await self.fetch_okx_candles(sym, interval, limit=target_bars)

        # 2. Secondary fallback: Binance klines
        if df.empty:
            df = await self.fetch_binance_candles(sym, interval, limit=target_bars)

        # 3. Final fallback to sample data if all exchanges are unreachable
        if df.empty:
            logger.warning(f"Using sample data for historical backtest: {sym}")
            base = await self._get_fallback_base_price(sym)
            df = self.generate_sample_data(sym, interval, target_bars, base)
            df.attrs["data_source"] = SOURCE_SYNTHETIC
            df.attrs["is_synthetic"] = True
        else:
            _HIST_CACHE[cache_key] = {"df": df.copy(), "ts": now}

        return df

    async def _get_fallback_base_price(self, symbol: str) -> float:
        """Get fallback base price for sample data generation by fetching dynamic ticker."""
        # 1. Try Binance ticker
        try:
            fetch_symbol = "PAXGUSDT" if symbol.upper() == "XAUUSDT" else symbol.upper()
            url = f"{self.BINANCE_BASE}/ticker/price"
            resp = await self.client.get(url, params={"symbol": fetch_symbol})
            if resp.status_code == 200:
                data = resp.json()
                if "price" in data:
                    return float(data["price"])
        except Exception as e:
            logger.warning(f"Binance ticker failed for {symbol}: {e}")

        # 2. Try OKX ticker
        try:
            # Map XAUUSDT to PAXGUSDT for real gold data
            fetch_symbol = "PAXGUSDT" if symbol.upper() == "XAUUSDT" else symbol.upper()

            # Convert BTCUSDT -> BTC-USDT
            if fetch_symbol.endswith("USDT") and len(fetch_symbol) > 4:
                base_asset = fetch_symbol[:-4]
                inst_id = f"{base_asset}-USDT"
            else:
                inst_id = fetch_symbol
                
            url = f"{self.OKX_BASE}/market/ticker"
            resp = await self.client.get(url, params={"instId": inst_id})
            if resp.status_code == 200:
                data = resp.json()
                if data.get("code") == "0" and data.get("data"):
                    return float(data["data"][0]["last"])
        except Exception as e:
            logger.warning(f"OKX ticker failed for {symbol}: {e}")
            
        # 3. Fallback to hardcoded mock data
        return BASE_PRICES.get(symbol.upper(), 1.0)

    # ---------------------------------------------------------
    # Resilient fetch (Binance → Sample Data fallback)
    # ---------------------------------------------------------
    async def get_candles_with_source(
        self, symbol: str, timeframe: str = "1h", limit: int = 200
    ) -> Tuple[pd.DataFrame, str]:
        """
        Fetch candles with timeframe-aware caching and in-flight request deduplication.

        Returns (df, source) with source in {"okx", "binance", "synthetic"}.
        """
        sym = symbol.upper()
        tf_ttl = 3 if limit <= 5 else TIMEFRAME_CACHE_TTL.get(timeframe, _MEM_CACHE_TTL)

        # 1. Fast path: check in-memory cache before acquiring any lock
        cached = await self._get_cache(sym, timeframe, max_age=tf_ttl)
        if cached is not None and len(cached) >= limit:
            entry = self._mem_cache.get(f"candles:{sym}:{timeframe}") or {}
            src = entry.get("source", SOURCE_OKX)
            out = cached.tail(limit).reset_index(drop=True)
            out.attrs["data_source"] = src
            out.attrs["is_synthetic"] = (src == SOURCE_SYNTHETIC)
            return out, src

        # 2. Deduplicate concurrent in-flight fetches for the same (symbol, timeframe)
        lock_key = f"{sym}:{timeframe}"
        lock = _INFLIGHT_LOCKS.get(lock_key)
        if lock is None:
            lock = asyncio.Lock()
            _INFLIGHT_LOCKS[lock_key] = lock

        async with lock:
            # Re-check cache after acquiring lock in case another coroutine just populated it
            cached = await self._get_cache(sym, timeframe, max_age=tf_ttl)
            if cached is not None and len(cached) >= limit:
                entry = self._mem_cache.get(f"candles:{sym}:{timeframe}") or {}
                src = entry.get("source", SOURCE_OKX)
                out = cached.tail(limit).reset_index(drop=True)
                out.attrs["data_source"] = src
                out.attrs["is_synthetic"] = (src == SOURCE_SYNTHETIC)
                return out, src

            # Fetch at least 200 candles on standard calls so subsequent smaller-limit calls hit cache
            fetch_limit = limit if limit <= 5 else max(limit, 200)

            # Try OKX (Primary)
            source = SOURCE_OKX
            df = await self.fetch_okx_candles(sym, timeframe, fetch_limit)

            # Try Binance (Secondary Fallback)
            if df.empty:
                source = SOURCE_BINANCE
                df = await self.fetch_binance_candles(sym, timeframe, fetch_limit)

            # Final fallback to sample data
            if df.empty:
                logger.warning(f"All data sources failed for {sym}, using sample data")
                source = SOURCE_SYNTHETIC
                base = await self._get_fallback_base_price(sym)
                df = self.generate_sample_data(
                    symbol=sym, timeframe=timeframe,
                    periods=fetch_limit, base_price=base,
                )

            out = df.tail(limit).reset_index(drop=True) if len(df) > limit else df
            out.attrs["data_source"] = source
            out.attrs["is_synthetic"] = (source == SOURCE_SYNTHETIC)
            return out, source

    async def get_candles(
        self, symbol: str, timeframe: str = "1h", limit: int = 200
    ) -> pd.DataFrame:
        """Main entry point — fetches candles with caching + fallback."""
        df, _ = await self.get_candles_with_source(symbol, timeframe, limit)
        return df

    @staticmethod
    def drop_unclosed(df: pd.DataFrame, timeframe: str) -> pd.DataFrame:
        """
        Remove the last candle if it is still forming (open_time + timeframe > now, UTC).

        Pattern / FVG / structure detection on a forming candle repaints: a signal can
        appear mid-candle and vanish before the close. Analysis should run on closed
        candles only.
        """
        try:
            minutes = TIMEFRAME_MINUTES.get(timeframe)
            if df is None or df.empty or len(df) < 2 or not minutes:
                return df
            last_open = pd.Timestamp(df["open_time"].iloc[-1])
            if last_open.tzinfo is not None:
                last_open = last_open.tz_convert("UTC").tz_localize(None)
            now = pd.Timestamp(datetime.now(timezone.utc).replace(tzinfo=None))
            if last_open + pd.Timedelta(minutes=minutes) > now:
                return df.iloc[:-1].reset_index(drop=True)
        except Exception as e:  # never let a helper break the endpoint
            logger.warning(f"drop_unclosed failed for {timeframe}: {e}")
        return df

    # ---------------------------------------------------------
    # Generate sample / demo data
    # ---------------------------------------------------------
    @staticmethod
    def generate_sample_data(
        symbol: str = "BTCUSDT",
        timeframe: str = "1h",
        periods: int = 200,
        base_price: float = 67000.0,
    ) -> pd.DataFrame:
        """Generate realistic sample OHLCV data for demo/testing."""
        np.random.seed(hash(symbol + timeframe) % 2**31)
        
        freq_map = {
            "1m": "1min", "5m": "5min", "15m": "15min", "30m": "30min",
            "1h": "1h", "2h": "2h", "4h": "4h", "1d": "1D", "1w": "7D",
        }
        freq = freq_map.get(timeframe, "1h")
        
        timestamps = pd.date_range(
            end=datetime.utcnow(), periods=periods, freq=freq
        )
        
        price = base_price
        rows = []
        for ts in timestamps:
            # Use trending random walk for more realistic structure
            change = np.random.normal(0, 0.003) * price
            o = price
            h = o + abs(np.random.normal(0, 0.002) * price)
            l = o - abs(np.random.normal(0, 0.002) * price)
            c = o + change
            h = max(h, o, c)
            l = min(l, o, c)
            vol = abs(np.random.normal(1000, 300))
            rows.append({
                "symbol": symbol,
                "timeframe": timeframe,
                "open_time": ts,
                "open": round(o, 8),
                "high": round(h, 8),
                "low": round(l, 8),
                "close": round(c, 8),
                "volume": round(vol, 2),
            })
            price = c
        return pd.DataFrame(rows)

    # ---------------------------------------------------------
    # Internal helpers
    # ---------------------------------------------------------
    def _normalize(self, df: pd.DataFrame, symbol: str, timeframe: str) -> pd.DataFrame:
        """Normalize raw exchange data into standard format."""
        df["open_time"] = pd.to_datetime(df["open_time"].astype(float), unit="ms")
        for col in ["open", "high", "low", "close", "volume"]:
            df[col] = df[col].astype(float)
        df["symbol"] = symbol.upper()
        df["timeframe"] = timeframe
        return df[["symbol", "timeframe", "open_time", "open", "high", "low", "close", "volume"]].copy()

    def _empty_df(self) -> pd.DataFrame:
        return pd.DataFrame(
            columns=["symbol", "timeframe", "open_time", "open", "high", "low", "close", "volume"]
        )

    async def _cache(
        self, symbol: str, timeframe: str, df: pd.DataFrame, source: str = SOURCE_OKX
    ):
        """
        Cache candle data in Redis (primary) or in-memory (fallback).
        Never overwrite a larger fresh cached DataFrame with a tiny polling fetch
        (e.g. limit=2), Instead merge the latest tail into the existing frame.
        """
        key = f"candles:{symbol.upper()}:{timeframe}"
        now = time.time()
        tf_ttl = TIMEFRAME_CACHE_TTL.get(timeframe, _MEM_CACHE_TTL)
        existing = self._mem_cache.get(key)
        if (
            existing
            and (now - existing["ts"]) < tf_ttl
            and len(existing["df"]) > len(df)
        ):
            merged = (
                pd.concat([existing["df"], df], ignore_index=True)
                .drop_duplicates(subset=["open_time"], keep="last")
                .sort_values("open_time")
                .reset_index(drop=True)
            )
            self._mem_cache[key] = {"df": merged, "ts": now, "source": source}
            df_to_store = merged
        else:
            self._mem_cache[key] = {"df": df.copy(), "ts": now, "source": source}
            df_to_store = df

        if self.redis is None:
            return
        try:
            data = df_to_store.to_json(orient="records", date_format="iso")
            self.redis.setex(key, 300, data)  # 5 min TTL in Redis
        except Exception as e:
            logger.warning(f"Redis cache write failed: {e}")

    async def _get_cache(
        self, symbol: str, timeframe: str, max_age: float = _MEM_CACHE_TTL
    ) -> Optional[pd.DataFrame]:
        """Read cached candle data from Redis (primary) or in-memory (fallback)."""
        key = f"candles:{symbol.upper()}:{timeframe}"
        entry = self._mem_cache.get(key)
        if entry and (time.time() - entry["ts"]) < max_age:
            logger.info(f"In-memory cache hit for {key}")
            return entry["df"].copy()
        if self.redis is not None and max_age >= _MEM_CACHE_TTL:
            try:
                raw = self.redis.get(key)
                if raw:
                    return pd.read_json(raw, orient="records")
            except Exception as e:
                logger.warning(f"Redis cache read failed: {e}")
        return None
