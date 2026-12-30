"""
Multi-Timeframe Confluence Engine (V5 — Fibonacci + MACD + RSI)
================================================================
Signal generation is driven exclusively by THREE indicators:
  1. Fibonacci Retracement — price must be near a key Fib level (0.382/0.5/0.618)
  2. MACD               — histogram direction confirms momentum
  3. RSI                — momentum level + divergence confirms reversal/continuation

All other criteria (HTF bias, SMC, session, news, etc.) serve as
CONTEXTUAL FILTERS only — they add confidence weight but do NOT
generate the signal by themselves.

Scoring system (18 pts max):
  --- Signal Generators (12 pts) ---
  fibonacci_zone       : 4 pts — price at key Fib level (0.382/0.5/0.618)
  macd_signal          : 4 pts — MACD histogram aligned + crossover bonus
  rsi_signal           : 4 pts — RSI zone + divergence confirmation
  --- Context Filters (6 pts) ---
  htf_bias_aligned     : 2 pts — 1D + 4H bias agree
  structure_confirmed  : 1 pt  — BOS or CHOCH on entry TF
  volume_confirmation  : 1 pt  — above-average volume
  session_quality      : 1 pt  — London or NY session active
  news_clear           : 1 pt  — no high-impact event within 2h
  Total MAX SCORE: 18 pts

Trade recommendation thresholds:
  STRONG_BUY / STRONG_SELL : score >= 14  AND all 3 signal generators scored > 0
  BUY / SELL                : score >= 10  AND at least 2 signal generators scored > 0
  NEUTRAL                   : otherwise
"""

import pandas as pd
import numpy as np
from datetime import datetime, timezone
from typing import Dict, List, Optional
from app.engines.market_structure import MarketStructureAnalyzer
from app.engines.smart_money import SmartMoneyConceptsEngine
from app.schemas.market_data import MarketBias, SmartMoneyAnalysis
from app.schemas.trade_setup import ConfluenceResult
from app.utils.indicators import (
    calculate_rsi, calculate_macd, calculate_fibonacci,
    detect_divergence, calculate_adx, calculate_ema,
)
from app.utils.killzones import get_killzone_status


TIMEFRAMES = ["1d", "4h", "1h", "15m", "5m"]

# Signal Generator weights (12 pts) + Context Filter weights (6 pts)
SCORE_WEIGHTS = {
    # Signal Generators
    "fibonacci_zone":       4,   # Price at key Fib level (0.382 / 0.5 / 0.618)
    "macd_signal":          4,   # MACD aligned + histogram momentum
    "rsi_signal":           4,   # RSI zone + divergence bonus

    # Context Filters
    "htf_bias_aligned":     2,   # 1D and 4H bias agree
    "structure_confirmed":  1,   # BOS or CHOCH on entry TF
    "volume_confirmation":  1,   # Volume spike confirms move
    "session_quality":      1,   # London / NY session active
    "news_clear":           1,   # No high-impact event within 2h
}

MAX_SCORE = sum(SCORE_WEIGHTS.values())  # 18

# Session windows (UTC hours)
LONDON_SESSION = (8, 16)    # 08:00 - 16:00 UTC
NY_SESSION     = (13, 21)   # 13:00 - 21:00 UTC


class ConfluenceEngine:
    """
    V5 - Signal generated solely by Fibonacci, MACD, and RSI.
    All other criteria are contextual filters that add confidence weight.
    """

    def __init__(self, min_confluence_score: int = 10):
        self.structure_analyzer = MarketStructureAnalyzer()
        self.smc_engine = SmartMoneyConceptsEngine()
        self.min_confluence_score = min_confluence_score
        self._htf_bias_cache: Dict[tuple, str] = {}

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------
    def score(
        self,
        candles_by_tf: Dict[str, pd.DataFrame],
        symbol: str = "",
        entry_timeframe: str = "1h",
        sentiment_data: Optional[Dict] = None,
        news_events: Optional[List[Dict]] = None,
        mtf_result: Optional[Dict] = None,
        market_intel_data: Optional[Dict] = None,
    ) -> ConfluenceResult:
        """
        Score confluence for a trade setup.

        Signal is driven by Fibonacci, MACD, and RSI.
        Context filters (HTF bias, structure, volume, session, news) add
        additional confidence points but cannot trigger a signal on their own.

        Returns a ConfluenceResult with score, details, and recommendation.
        """
        details: Dict = {}
        total_score = 0
        signal_scores: Dict[str, int] = {}   # track each signal generator score

        # Entry timeframe data
        entry_df = candles_by_tf.get(entry_timeframe, pd.DataFrame())
        if entry_df.empty:
            return ConfluenceResult(
                symbol=symbol, total_score=0, max_score=MAX_SCORE,
                details=details, recommendation="NEUTRAL",
            )

        # Determine dominant HTF bias (cached by last closed candle timestamp for fast backtest/scanner)
        htf_biases: Dict[str, str] = {}
        for tf in ["1d", "4h"]:
            df_tf = candles_by_tf.get(tf, pd.DataFrame())
            if not df_tf.empty:
                cache_key = (symbol, tf, len(df_tf), df_tf.iloc[-1]["open_time"], float(df_tf.iloc[-1]["close"]))
                cached_bias = self._htf_bias_cache.get(cache_key)
                if cached_bias is None:
                    if len(self._htf_bias_cache) > 512:
                        self._htf_bias_cache.clear()
                    cached_bias = self.structure_analyzer.analyze(df_tf, symbol, tf).bias
                    self._htf_bias_cache[cache_key] = cached_bias
                htf_biases[tf] = cached_bias

        # ── FIX #1 (KRITIS): Dominant bias dengan strict HTF conflict check ──
        # Rule: jika 1D dan 4H KEDUANYA directional tapi BERLAWANAN → paksa SIDEWAYS.
        # Trader profesional tidak pernah entry saat bias HTF tertinggi konflik.
        # Sebelumnya: fallback ke entry TF → menyebabkan false BUY/SELL saat conflict.
        bias_1d = htf_biases.get("1d", "SIDEWAYS")
        bias_4h = htf_biases.get("4h", "SIDEWAYS")

        if bias_1d != "SIDEWAYS" and bias_4h != "SIDEWAYS":
            # Keduanya directional
            if bias_1d == bias_4h:
                dominant_bias = bias_1d          # Agreement → ambil bias bersama
            else:
                dominant_bias = "SIDEWAYS"       # KONFLIK 1D vs 4H → wajib WAIT
        elif bias_1d != "SIDEWAYS":
            dominant_bias = bias_1d              # Hanya 1D tersedia
        elif bias_4h != "SIDEWAYS":
            dominant_bias = bias_4h              # Hanya 4H tersedia
        else:
            # Keduanya SIDEWAYS: cek entry TF sebagai last resort (tidak override above)
            entry_structure = self.structure_analyzer.analyze(entry_df, symbol, entry_timeframe)
            dominant_bias = entry_structure.bias

        # ==============================================================
        # SIGNAL GENERATOR 1 — FIBONACCI RETRACEMENT
        # ==============================================================
        fib_data = calculate_fibonacci(entry_df, lookback=60)
        fib_score = self._score_fibonacci(fib_data, dominant_bias)
        total_score += fib_score
        signal_scores["fibonacci"] = fib_score
        details["fibonacci"] = {
            "swing_high":            fib_data.get("swing_high"),
            "swing_low":             fib_data.get("swing_low"),
            "direction":             fib_data.get("direction"),
            "retracement_levels":    fib_data.get("retracement_levels", {}),
            "extension_levels":      fib_data.get("extension_levels", {}),
            "price_zone":            fib_data.get("price_zone"),
            "nearest_level":         fib_data.get("nearest_level"),
            "nearest_distance_pct":  fib_data.get("nearest_distance_pct"),
            "is_near_key_level":     fib_data.get("is_near_key_level", False),
            "score":                 fib_score,
            "max":                   SCORE_WEIGHTS["fibonacci_zone"],
        }

        # ==============================================================
        # SIGNAL GENERATOR 2 — MACD (true momentum/crossover series check)
        # ==============================================================
        macd_line, signal_line, hist = calculate_macd(entry_df)
        macd_series = self._compute_macd_hist_tail(entry_df)
        macd_score, macd_state = self._score_macd(macd_line, signal_line, hist, dominant_bias, macd_series)
        total_score += macd_score
        signal_scores["macd"] = macd_score
        details["macd"] = {
            "macd_line":   macd_line,
            "signal_line": signal_line,
            "histogram":   hist,
            "momentum":    macd_state,
            "aligned":     macd_score >= 2,
            "crossover":   macd_state in ("FRESH_CROSS", "EXPANDING"),
            "score":       macd_score,
            "max":         SCORE_WEIGHTS["macd_signal"],
        }

        # ==============================================================
        # SIGNAL GENERATOR 3 — RSI (with divergence bonus)
        # ==============================================================
        rsi_value = calculate_rsi(entry_df)
        div_data  = detect_divergence(entry_df)
        rsi_score = self._score_rsi(rsi_value, div_data, dominant_bias)
        total_score += rsi_score
        signal_scores["rsi"] = rsi_score
        details["rsi"] = {
            "value":           rsi_value,
            "aligned":         rsi_score >= 2,
            "divergence_type": div_data.get("type", "none"),
            "rsi_divergence":  div_data.get("rsi_divergence", False),
            "macd_divergence": div_data.get("macd_divergence", False),
            "div_strength":    div_data.get("strength", 0),
            "score":           rsi_score,
            "max":             SCORE_WEIGHTS["rsi_signal"],
        }

        # ==============================================================
        # CONTEXT FILTER 1 — HTF Bias Alignment
        # ==============================================================
        htf_aligned = self._check_htf_alignment(htf_biases)
        htf_score   = SCORE_WEIGHTS["htf_bias_aligned"] if htf_aligned else 0
        total_score += htf_score
        details["htf_bias"] = {
            "aligned": htf_aligned,
            "biases":  htf_biases,
            "dominant_bias": dominant_bias,
            "score":   htf_score,
        }

        # ==============================================================
        # CONTEXT FILTER 2 — Market Structure (BOS / CHOCH)
        # ==============================================================
        structure = self.structure_analyzer.analyze(entry_df, symbol, entry_timeframe)
        structure_ok = any(
            l.label in ("BOS", "CHOCH") for l in structure.structure_labels[-3:]
        )
        struct_score = SCORE_WEIGHTS["structure_confirmed"] if structure_ok else 0
        total_score += struct_score
        details["structure"] = {
            "confirmed": structure_ok,
            "bias":      structure.bias,
            "score":     struct_score,
        }

        # ==============================================================
        # CONTEXT FILTER 3 — Volume Confirmation
        # ==============================================================
        volume_ok = self._check_volume_confirmation(entry_df, symbol)
        vol_score = SCORE_WEIGHTS["volume_confirmation"] if volume_ok else 0
        total_score += vol_score
        details["volume"] = {
            "confirmed": volume_ok,
            "score":     vol_score,
        }

        # ==============================================================
        # CONTEXT FILTER 4 — Session Quality
        # ==============================================================
        session_ok = self._check_session_quality(entry_df)
        sess_score = SCORE_WEIGHTS["session_quality"] if session_ok else 0
        total_score += sess_score
        details["session"] = {
            "in_session": session_ok,
            "score":      sess_score,
        }

        # ==============================================================
        # CONTEXT FILTER 5 — News Clear
        # ==============================================================
        news_ok = self._check_news_clear(news_events)
        news_score = SCORE_WEIGHTS["news_clear"] if news_ok else 0
        total_score += news_score
        details["news"] = {
            "clear": news_ok,
            "score": news_score,
        }

        # ==============================================================
        # INSTITUTIONAL RISK VETO & QUALITY GATES (Anti-False-Signal)
        # ==============================================================
        veto_reasons: List[str] = []
        adx_val = calculate_adx(entry_df)
        ema200_val = calculate_ema(entry_df, 200)
        last_close = float(entry_df.iloc[-1]["close"])

        # Gate 1: HTF conflict
        htf_conflict = (bias_1d != "SIDEWAYS" and bias_4h != "SIDEWAYS" and bias_1d != bias_4h)
        if htf_conflict:
            veto_reasons.append(f"HTF conflict: 1D={bias_1d} vs 4H={bias_4h}")

        # Gate 2: Low-ADX dead chop (prevent whipsaw losses)
        adx_chop = adx_val is not None and adx_val < 18.0
        if adx_chop:
            veto_reasons.append(f"Market chop/ranging berat (ADX={adx_val:.1f} < 18)")

        # Gate 3: High-impact news window
        if not news_ok:
            veto_reasons.append("High-impact news dalam radius ±2 jam")

        # Gate 4: Extreme Funding Rate (crowd squeeze risk)
        funding_rate = self._extract_funding_rate(sentiment_data, symbol)
        funding_squeeze = False
        if funding_rate is not None:
            if dominant_bias == "BULLISH" and funding_rate > 0.0008:
                funding_squeeze = True
                veto_reasons.append(f"Funding ekstrem positif ({funding_rate*100:.4f}%) — risiko long squeeze")
            elif dominant_bias == "BEARISH" and funding_rate < -0.0008:
                funding_squeeze = True
                veto_reasons.append(f"Funding ekstrem negatif ({funding_rate*100:.4f}%) — risiko short squeeze")

        # Gate 5: EMA200 macro filter on entry TF (warn unless divergence confirms reversal)
        ema200_aligned = True
        if ema200_val is not None and dominant_bias != "SIDEWAYS":
            if dominant_bias == "BULLISH" and last_close < ema200_val:
                ema200_aligned = False
            elif dominant_bias == "BEARISH" and last_close > ema200_val:
                ema200_aligned = False
        has_div_confirm = (
            (dominant_bias == "BULLISH" and div_data.get("type") == "bullish") or
            (dominant_bias == "BEARISH" and div_data.get("type") == "bearish")
        )
        if not ema200_aligned and not has_div_confirm:
            veto_reasons.append(f"Counter-EMA200 tanpa konfirmasi divergence (harga vs EMA200)")

        # Gate 6: MACD deceleration warning (histogram shrinking against bias)
        macd_decel = macd_state == "DECELERATING"
        if macd_decel and dominant_bias != "SIDEWAYS":
            veto_reasons.append("Momentum MACD melemah (histogram menyusut)")

        quality_gates = {
            "htf_no_conflict": not htf_conflict,
            "adx_trending": not adx_chop,
            "news_clear": news_ok,
            "funding_safe": not funding_squeeze,
            "ema200_aligned": ema200_aligned or has_div_confirm,
            "macd_momentum": not macd_decel,
            "all_signal_gens_active": sum(1 for s in signal_scores.values() if s > 0) >= 2,
        }
        details["quality_gates"] = quality_gates
        details["veto_reasons"] = veto_reasons
        details["risk_context"] = {
            "adx": adx_val,
            "ema200": round(float(ema200_val), 6) if ema200_val is not None else None,
            "funding_rate": funding_rate,
            "macd_state": macd_state,
        }

        # Final recommendation (strict veto-aware)
        recommendation = self._get_recommendation(
            total_score,
            dominant_bias,
            signal_scores,
            hard_veto=(htf_conflict or adx_chop or not news_ok),
            soft_veto=(funding_squeeze or (not ema200_aligned and not has_div_confirm) or macd_decel),
        )

        return ConfluenceResult(
            symbol=symbol,
            total_score=total_score,
            max_score=MAX_SCORE,
            details=details,
            recommendation=recommendation,
        )

    # ------------------------------------------------------------------
    # Signal Generator Scorers
    # ------------------------------------------------------------------

    def _score_fibonacci(self, fib_data: Dict, bias: str) -> int:
        """
        Score Fibonacci signal (0-4 pts).

        ── FIX #5 (KRITIS): Retracement Zone Logic ──
        Masalah sebelumnya: bias_aligned = (bias=BULLISH AND fib_dir=UP).
        Ini SALAH untuk setup BUY di retracement: saat harga pullback ke zona
        0.618 dalam uptrend, fib_dir=DOWN (swing ke bawah) → skor = 0.
        Akibat: engine miss semua entry di golden pocket selama retracement.

        Fix: gunakan price_zone dari fib_data untuk menentukan apakah harga
        berada di zona yang TEPAT untuk arah bias:
          BULLISH entry ideal → price di RETRACEMENT zone (0.382–0.786) dalam upswing
          BEARISH entry ideal → price di RETRACEMENT zone dalam downswing

        Skor:
        4 pts — price dalam 0.5% dari level 0.618 (golden ratio) DAN price_zone sesuai bias
        3 pts — price dalam 1.0% dari level 0.382 atau 0.5 DAN price_zone sesuai bias
        2 pts — price dalam 2.0% dari level kunci mana pun (0.382/0.5/0.618)
        1 pt  — price dalam 3.0% dari level Fib mana pun
        0 pts — tidak dekat level kunci
        """
        if not fib_data or not fib_data.get("retracement_levels"):
            return 0

        dist = fib_data.get("nearest_distance_pct")
        nearest = fib_data.get("nearest_level")
        price_zone = fib_data.get("price_zone", "")  # e.g. "RETRACEMENT", "EXTENSION", "AT_HIGH", "AT_LOW"
        fib_dir = fib_data.get("direction")           # "UP" or "DOWN" (arah swing, bukan bias)

        if dist is None or nearest is None:
            return 0

        # ── Zone alignment berdasarkan price_zone, BUKAN fib_dir ──
        # Untuk BUY: ideal di zona retracement (harga sedang pullback ke level support Fib)
        # Untuk SELL: ideal di zona retracement (harga sedang pullback ke level resistance Fib)
        # Kedua kasus tersebut adalah RETRACEMENT dari swing sebelumnya.
        is_retracement_zone = price_zone in ("RETRACEMENT", "GOLDEN_POCKET", "DEEP_RETRACEMENT")

        # Jika price_zone tidak tersedia, fallback ke fib_dir dengan logika benar:
        # BUY setup di uptrend biasanya saat fib_dir=DOWN (sedang pullback)
        # SELL setup di downtrend biasanya saat fib_dir=UP (sedang bouncing)
        if not price_zone:
            is_retracement_zone = (
                (bias == "BULLISH" and fib_dir == "DOWN") or  # pullback dalam uptrend
                (bias == "BEARISH" and fib_dir == "UP")       # bounce dalam downtrend
            )

        # Golden ratio 0.618 — strongest reversal/continuation level
        if nearest == "0.618" and dist < 0.5 and is_retracement_zone:
            return 4
        if nearest in ("0.382", "0.5") and dist < 1.0 and is_retracement_zone:
            return 3
        if nearest in ("0.382", "0.5", "0.618") and dist < 2.0:
            return 2
        if dist < 3.0:
            return 1
        return 0

    def _compute_macd_hist_tail(self, df: pd.DataFrame) -> tuple[Optional[float], Optional[float]]:
        """Return (prev_hist, curr_hist) from real MACD(12,26,9) series to verify momentum direction."""
        if df is None or len(df) < 35 or "close" not in df.columns:
            return None, None
        try:
            closes = df["close"].astype(float)
            fast = closes.ewm(span=12, adjust=False).mean()
            slow = closes.ewm(span=26, adjust=False).mean()
            macd_s = fast - slow
            sig_s = macd_s.ewm(span=9, adjust=False).mean()
            hist_s = macd_s - sig_s
            return float(hist_s.iloc[-2]), float(hist_s.iloc[-1])
        except Exception:
            return None, None

    def _extract_funding_rate(self, sentiment_data: Optional[Dict], symbol: str) -> Optional[float]:
        """Extract latest perpetual funding rate for symbol from sentiment payload if available."""
        if not sentiment_data or not isinstance(sentiment_data, dict):
            return None
        metrics = sentiment_data.get("market_metrics") or []
        sym = symbol.upper()
        for item in metrics:
            if not isinstance(item, dict):
                continue
            item_sym = str(item.get("symbol", "")).upper()
            if not item_sym or item_sym == sym:
                try:
                    return float(item.get("funding_rate"))
                except (TypeError, ValueError):
                    return None
        return None

    def _score_macd(
        self,
        macd_line: Optional[float],
        signal_line: Optional[float],
        hist: Optional[float],
        bias: str,
        macd_tail: tuple[Optional[float], Optional[float]] = (None, None),
    ) -> tuple[int, str]:
        """
        Score MACD signal (0-4 pts) with TRUE bar-by-bar momentum validation.

        Returns (score, momentum_state):
          4 pts — FRESH_CROSS (zero-line histogram flip in bias direction)
          3 pts — EXPANDING   (aligned + histogram actively growing in bias direction)
          1 pt  — DECELERATING (aligned sign, but histogram shrinking toward reversal)
          0 pts — OPPOSING / UNAVAILABLE
        """
        if hist is None or macd_line is None or signal_line is None:
            return 0, "UNAVAILABLE"

        prev_hist, curr_hist = macd_tail
        h_curr = curr_hist if curr_hist is not None else hist

        if bias == "BULLISH":
            if h_curr <= 0:
                return 0, "OPPOSING"
            if prev_hist is not None:
                if prev_hist <= 0 < h_curr:
                    return SCORE_WEIGHTS["macd_signal"], "FRESH_CROSS"
                if h_curr > prev_hist:
                    return 3, "EXPANDING"
                return 1, "DECELERATING"
            return (2, "ALIGNED") if macd_line > signal_line else (1, "DECELERATING")

        if bias == "BEARISH":
            if h_curr >= 0:
                return 0, "OPPOSING"
            if prev_hist is not None:
                if prev_hist >= 0 > h_curr:
                    return SCORE_WEIGHTS["macd_signal"], "FRESH_CROSS"
                if h_curr < prev_hist:
                    return 3, "EXPANDING"
                return 1, "DECELERATING"
            return (2, "ALIGNED") if macd_line < signal_line else (1, "DECELERATING")

        return 0, "NEUTRAL"

    def _score_rsi(
        self,
        rsi_value: Optional[float],
        div_data: Dict,
        bias: str,
    ) -> int:
        """
        Score RSI signal (0-4 pts).

        4 pts — RSI in ideal zone + both RSI & MACD divergence confirmed
        3 pts — RSI in ideal zone + RSI-only divergence
        2 pts — RSI in ideal zone (no divergence)
        1 pt  — RSI in acceptable zone (not extreme)
        0 pts — RSI extreme or unavailable

        Ideal zones:
          BULLISH: RSI 25-55 (oversold-to-neutral; room to run up)
          BEARISH: RSI 45-75 (overbought-to-neutral; room to fall)
        """
        if rsi_value is None:
            return 0

        rsi_divergence  = div_data.get("rsi_divergence", False)
        macd_divergence = div_data.get("macd_divergence", False)
        div_type        = div_data.get("type", "none")

        # Divergence alignment with bias
        div_aligned = (
            (bias == "BULLISH" and div_type == "bullish") or
            (bias == "BEARISH" and div_type == "bearish")
        )

        in_ideal_zone = False
        in_acceptable_zone = False
        if bias == "BULLISH":
            in_ideal_zone      = 25.0 <= rsi_value <= 55.0
            in_acceptable_zone = 25.0 < rsi_value < 70.0
        elif bias == "BEARISH":
            in_ideal_zone      = 45.0 <= rsi_value <= 75.0
            in_acceptable_zone = 30.0 < rsi_value < 75.0

        if in_ideal_zone and div_aligned and rsi_divergence and macd_divergence:
            return 4
        if in_ideal_zone and div_aligned and rsi_divergence:
            return 3
        if in_ideal_zone:
            return 2
        if in_acceptable_zone:
            return 1
        return 0

    # ------------------------------------------------------------------
    # Context Filter Helpers
    # ------------------------------------------------------------------

    def _check_htf_alignment(self, htf_biases: Dict[str, str]) -> bool:
        """Both 1D and 4H must agree on direction (or at least not conflict).

        FIX: Sebelumnya, 1 directional + 1 sideways langsung return True (full 2 pts).
        Sekarang, lebih ketat: harus ada minimal 1 directional HTF AND keduanya tidak
        saling berlawanan. Jika konflik sudah ditangani di dominant_bias, ini hanya
        memastikan tidak ada HTF yang sideways saat semua harus agree.
        """
        biases = list(htf_biases.values())
        if not biases:
            return False
        if len(biases) == 1:
            return biases[0] != "SIDEWAYS"
        non_sw = [b for b in biases if b != "SIDEWAYS"]
        if not non_sw:
            return False
        # Keduanya harus sepakat — konflik sudah dihandle di dominant_bias
        # Jika hanya 1 directional (lainnya SIDEWAYS), beri partial credit → True
        # tapi dominant_bias sudah di-set ke SIDEWAYS jika konflik nyata
        return len(set(non_sw)) == 1  # semua directional HTF harus agree

    def _check_volume_confirmation(self, df: pd.DataFrame, symbol: str = "") -> bool:
        """
        Above-average volume confirms the move.
        Thresholds: BTC/ETH/BNB -> 1.3x, Tier2 -> 1.5x, Alts -> 1.8x
        """
        if df.empty or len(df) < 20 or "volume" not in df.columns:
            return False

        volumes = df["volume"].astype(float).values
        avg_vol = np.mean(volumes[-20:])
        last_vol = volumes[-1]

        tier1 = {"BTCUSDT", "ETHUSDT", "BNBUSDT"}
        tier2 = {"SOLUSDT", "XRPUSDT", "ADAUSDT", "DOGEUSDT", "AVAXUSDT", "DOTUSDT", "LINKUSDT"}
        if symbol.upper() in tier1:
            threshold = 1.3
        elif symbol.upper() in tier2:
            threshold = 1.5
        else:
            threshold = 1.8

        return last_vol > avg_vol * threshold

    def _check_session_quality(self, df: pd.DataFrame) -> bool:
        """Use unified DST-aware America/New_York ICT Killzone schedule for active liquidity."""
        now_utc = None
        if df is not None and not df.empty and "open_time" in df.columns:
            try:
                last_time = pd.Timestamp(df.iloc[-1]["open_time"])
                if last_time.tzinfo is None:
                    now_utc = last_time.tz_localize("UTC").to_pydatetime()
                else:
                    now_utc = last_time.tz_convert("UTC").to_pydatetime()
            except Exception:
                now_utc = None
        try:
            kz = get_killzone_status(now_utc)
            return bool(kz.get("is_killzone_active")) or kz.get("current_session") in ("LONDON", "NY_PM")
        except Exception:
            if now_utc is None:
                return True
            hour = now_utc.hour
            return LONDON_SESSION[0] <= hour < LONDON_SESSION[1] or NY_SESSION[0] <= hour < NY_SESSION[1]

    def _check_news_clear(self, news_events: Optional[List[Dict]]) -> bool:
        """No high-impact event within 2 hours of now."""
        if news_events is None:
            return True
        now = datetime.now(timezone.utc)
        for event in news_events:
            if event.get("impact_level", 0) < 3:
                continue
            try:
                event_dt = datetime.fromisoformat(event["date"])
                if event_dt.tzinfo is None:
                    event_dt = event_dt.replace(tzinfo=timezone.utc)
                if abs((event_dt - now).total_seconds()) < 7200:
                    return False
            except Exception:
                continue
        return True

    # ------------------------------------------------------------------
    # Recommendation Logic
    # ------------------------------------------------------------------

    def _get_recommendation(
        self,
        score: int,
        dominant_bias: str,
        signal_scores: Dict[str, int],
        hard_veto: bool = False,
        soft_veto: bool = False,
    ) -> str:
        """
        Generate strict, veto-aware recommendation:
        - Hard veto (HTF conflict, ADX < 18 chop, high-impact news ±2h) → ALWAYS NEUTRAL
        - STRONG_BUY/STRONG_SELL : score >= 14 AND all 3 generators > 0 AND no soft veto
        - BUY/SELL                : score >= 11 AND >= 2 generators > 0 (capped from STRONG if soft veto)
        - NEUTRAL                 : otherwise
        """
        if dominant_bias == "SIDEWAYS" or hard_veto:
            return "NEUTRAL"

        active_generators = sum(1 for s in signal_scores.values() if s > 0)

        if score >= 14 and active_generators == 3 and not soft_veto:
            return "STRONG_BUY" if dominant_bias == "BULLISH" else "STRONG_SELL"
        if score >= 11 and active_generators >= 2:
            return "BUY" if dominant_bias == "BULLISH" else "SELL"
        return "NEUTRAL"
