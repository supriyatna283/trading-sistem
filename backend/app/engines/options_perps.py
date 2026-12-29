"""
Options / Perpetuals Integration Engine (Sprint 4)
====================================================
Provides options-style analysis for crypto perpetual futures:

1. Funding Rate Analysis   — Tracks perp funding rate as sentiment proxy
2. Open Interest Analysis  — Rising OI + rising price = trend confirmation
3. Long/Short Ratio        — Retail positioning (contrarian signal)
4. Black-Scholes Pricing   — Theoretical option value for given strike
5. Greeks Calculator       — Delta, Gamma, Theta, Vega for any option
6. Max Pain Calculator     — Strike price where most options expire worthless
7. Perp vs Spot Premium    — Basis for carry trade detection

Data sources: OKX / Binance (via existing market_data engine).
All option math is pure Python (no scipy needed).
"""

import numpy as np
import math
from dataclasses import dataclass, field
from typing import List, Optional, Dict


@dataclass
class OptionGreeks:
    delta: float    # Rate of change of price vs underlying
    gamma: float    # Rate of change of delta
    theta: float    # Time decay (per day)
    vega: float     # Sensitivity to volatility
    rho: float      # Sensitivity to interest rate


@dataclass
class OptionContract:
    strike: float
    option_type: str    # "CALL" | "PUT"
    expiry_days: float
    theoretical_price: float
    intrinsic_value: float
    time_value: float
    greeks: OptionGreeks
    iv: float           # Implied volatility used
    moneyness: str      # "ITM" | "ATM" | "OTM"
    moneyness_pct: float


@dataclass
class PerpMetrics:
    # Funding rate
    funding_rate_8h: float      # Current 8h funding rate (%)
    funding_annualized: float   # Annualized funding rate (%)
    funding_sentiment: str      # BULLISH (positive) | BEARISH (negative) | NEUTRAL

    # Open Interest (proxy from volume)
    oi_trend: str               # RISING | FALLING | STABLE
    oi_signal: str              # Interpretation

    # Long/Short ratio
    long_short_ratio: float     # > 1 = more longs, < 1 = more shorts
    ls_signal: str              # Contrarian signal

    # Perp vs Spot
    basis_pct: float            # Perp premium over spot (%)
    carry_signal: str           # CONTANGO | BACKWARDATION | FLAT


@dataclass
class OptionsAnalysisResult:
    # Underlying
    spot_price: float
    iv_30d: Optional[float]     # Live 30d IV (%) from real options market, or None

    # Key option contracts
    atm_call: Optional[OptionContract]
    atm_put: Optional[OptionContract]
    otm_calls: List[OptionContract] = field(default_factory=list)
    otm_puts: List[OptionContract] = field(default_factory=list)

    # Perp metrics
    perp: Optional[PerpMetrics] = None

    # Market structure — ONLY populated from live options exchange (Deribit/OKX), never fabricated
    options_available: bool = False
    options_source: Optional[str] = None
    put_call_ratio: Optional[float] = None
    max_pain_strike: Optional[float] = None
    skew: Optional[float] = None           # Real 25d put-call IV skew (%)

    # Signals
    options_bias: str = "NEUTRAL"
    signals: List[str] = field(default_factory=list)
    confluence_score: int = 0


class OptionsPerpsEngine:
    """
    Options pricing + perpetual futures analysis engine.
    Uses Black-Scholes for option pricing and Greeks.
    """

    def __init__(self, risk_free_rate: float = 0.05):
        self.rf = risk_free_rate

    def analyze(
        self,
        spot_price: float,
        iv_30d: Optional[float] = None,     # Real implied vol (decimal) if live options exist
        funding_rate_8h: Optional[float] = None,
        long_short_ratio: Optional[float] = None,
        perp_price: Optional[float] = None,
        oi_trend: str = "STABLE",
        live_options: Optional[Dict] = None,
    ) -> OptionsAnalysisResult:
        """
        Full options + perpetuals analysis using real market feeds.
        Never fabricates Max Pain, Put/Call Ratio, or Skew from flat-IV Black-Scholes.
        """
        has_live_opt = bool(live_options and live_options.get("available"))
        opt_source = live_options.get("source") if has_live_opt else None
        pcr: Optional[float] = live_options.get("put_call_ratio") if has_live_opt else None
        max_pain: Optional[float] = live_options.get("max_pain") if has_live_opt else None
        skew: Optional[float] = live_options.get("skew_pct") if has_live_opt else None
        live_iv_pct: Optional[float] = live_options.get("iv_30d_pct") if has_live_opt else None

        # Only compute Black-Scholes theoretical reference contracts if real IV is available
        atm_call = None
        atm_put = None
        otm_calls: List[OptionContract] = []
        otm_puts: List[OptionContract] = []
        sigma = (live_iv_pct / 100.0) if (live_iv_pct and live_iv_pct > 0) else (iv_30d if (iv_30d and iv_30d > 0) else None)
        if has_live_opt and sigma:
            T_primary = 30 / 365
            atm_call = self._price_option(spot_price, spot_price, T_primary, sigma, "CALL")
            atm_put  = self._price_option(spot_price, spot_price, T_primary, sigma, "PUT")
            for pct in [0.05, 0.10, 0.15, 0.20]:
                otm_calls.append(self._price_option(spot_price, spot_price * (1 + pct), T_primary, sigma, "CALL"))
                otm_puts.append(self._price_option(spot_price, spot_price * (1 - pct), T_primary, sigma, "PUT"))

        # Perp metrics (only score real perp metrics)
        perp = self._analyze_perp(
            funding_rate_8h if funding_rate_8h is not None else 0.0,
            long_short_ratio if long_short_ratio is not None else 1.0,
            spot_price,
            perp_price,
            oi_trend=oi_trend,
        )

        # Signals + Bias — strictly driven by REAL market data
        signals = []
        bias_score = 0

        if has_live_opt:
            if pcr is not None:
                if pcr > 1.25:
                    signals.append(f"🐻 Live Put/Call OI Ratio {pcr:.2f} ({opt_source}) — heavy put hedging (contrarian bullish watch)")
                    bias_score += 1
                elif pcr < 0.65:
                    signals.append(f"🐂 Live Put/Call OI Ratio {pcr:.2f} ({opt_source}) — call-heavy / complacent")
                    bias_score -= 1

            if skew is not None:
                if skew > 3.0:
                    signals.append(f"⚠️ Put IV Skew +{skew:.1f}% ({opt_source}) — downside protection bid (fear)")
                    bias_score -= 1
                elif skew < -3.0:
                    signals.append(f"🚀 Call IV Skew {skew:.1f}% ({opt_source}) — upside call demand dominant")
                    bias_score += 1

            if max_pain is not None and spot_price > 0:
                mp_dist = ((max_pain - spot_price) / spot_price) * 100
                if abs(mp_dist) >= 1.5:
                    signals.append(f"🧲 Live Options Max Pain ${max_pain:,.2f} ({mp_dist:+.1f}% vs spot)")

        if funding_rate_8h is not None and perp:
            if perp.funding_annualized > 35:
                signals.append(f"💰 High Funding {perp.funding_annualized:.1f}% APR — longs overcrowded (squeeze risk)")
                bias_score -= 2
            elif perp.funding_annualized < -15:
                signals.append(f"💸 Negative Funding {perp.funding_annualized:.1f}% APR — shorts paying (short-squeeze watch)")
                bias_score += 2

        if long_short_ratio is not None and perp:
            if perp.long_short_ratio > 1.6:
                signals.append(f"🔴 Retail L/S Ratio {perp.long_short_ratio:.2f} — crowded long (contrarian caution)")
                bias_score -= 1
            elif perp.long_short_ratio < 0.7:
                signals.append(f"🟢 Retail L/S Ratio {perp.long_short_ratio:.2f} — crowded short (contrarian bullish)")
                bias_score += 1

        if oi_trend == "RISING":
            signals.append("📈 Open Interest rising — fresh leveraged participation entering")
        elif oi_trend == "FALLING":
            signals.append("📉 Open Interest falling — position unwinding / deleveraging")

        # Bias
        if bias_score >= 2:
            options_bias = "BULLISH"
        elif bias_score <= -2:
            options_bias = "BEARISH"
        else:
            options_bias = "NEUTRAL"

        cscore = min(5, abs(bias_score))

        return OptionsAnalysisResult(
            spot_price=spot_price,
            iv_30d=round(live_iv_pct, 2) if live_iv_pct is not None else None,
            atm_call=atm_call,
            atm_put=atm_put,
            otm_calls=otm_calls,
            otm_puts=otm_puts,
            perp=perp,
            options_available=has_live_opt,
            options_source=opt_source,
            put_call_ratio=round(pcr, 3) if pcr is not None else None,
            max_pain_strike=round(max_pain, 4) if max_pain is not None else None,
            skew=round(skew, 2) if skew is not None else None,
            options_bias=options_bias,
            signals=signals,
            confluence_score=cscore,
        )

    def _price_option(
        self, S: float, K: float, T: float, sigma: float, opt_type: str
    ) -> OptionContract:
        """Black-Scholes option pricing with Greeks."""
        # Handle edge cases
        if T <= 0 or sigma <= 0 or S <= 0 or K <= 0:
            g = OptionGreeks(0, 0, 0, 0, 0)
            return OptionContract(K, opt_type, 0, 0, 0, 0, g, sigma * 100, "ATM", 0)

        r = self.rf

        d1 = (math.log(S / K) + (r + 0.5 * sigma**2) * T) / (sigma * math.sqrt(T))
        d2 = d1 - sigma * math.sqrt(T)

        N_d1  = self._norm_cdf(d1)
        N_d2  = self._norm_cdf(d2)
        Nm_d1 = self._norm_cdf(-d1)
        Nm_d2 = self._norm_cdf(-d2)
        n_d1  = self._norm_pdf(d1)

        if opt_type == "CALL":
            price    = S * N_d1 - K * math.exp(-r * T) * N_d2
            delta    = N_d1
            intrinsic = max(0, S - K)
        else:
            price    = K * math.exp(-r * T) * Nm_d2 - S * Nm_d1
            delta    = N_d1 - 1
            intrinsic = max(0, K - S)

        gamma = n_d1 / (S * sigma * math.sqrt(T))
        theta = (-(S * n_d1 * sigma) / (2 * math.sqrt(T))
                 - r * K * math.exp(-r * T) * (N_d2 if opt_type == "CALL" else Nm_d2)) / 365
        vega  = S * n_d1 * math.sqrt(T) / 100
        rho   = (K * T * math.exp(-r * T) * (N_d2 if opt_type == "CALL" else -Nm_d2)) / 100

        time_value = max(0, price - intrinsic)

        # Moneyness
        m_pct = (S - K) / K * 100 if K > 0 else 0
        if abs(m_pct) < 1:
            moneyness = "ATM"
        elif (opt_type == "CALL" and m_pct > 0) or (opt_type == "PUT" and m_pct < 0):
            moneyness = "ITM"
        else:
            moneyness = "OTM"

        prec = 2 if K >= 10 else (4 if K >= 0.1 else 8)
        price_prec = 4 if S >= 1 else 8
        return OptionContract(
            strike=round(K, prec),
            option_type=opt_type,
            expiry_days=round(T * 365, 1),
            theoretical_price=round(max(0, price), price_prec),
            intrinsic_value=round(intrinsic, price_prec),
            time_value=round(time_value, price_prec),
            greeks=OptionGreeks(
                delta=round(delta, 4),
                gamma=round(gamma, 6),
                theta=round(theta, 4),
                vega=round(vega, 4),
                rho=round(rho, 4),
            ),
            iv=round(sigma * 100, 2),
            moneyness=moneyness,
            moneyness_pct=round(m_pct, 2),
        )

    def _analyze_perp(
        self, funding_8h: float, ls_ratio: float, spot: float, perp_price: float = None, oi_trend: str = "STABLE"
    ) -> PerpMetrics:
        # Funding rate analysis
        annual = funding_8h * 3 * 365  # 3 periods per day, 365 days

        if funding_8h > 0.03:
            f_sentiment = "BULLISH_CAUTION"  # Longs paying a lot = crowded
        elif funding_8h > 0:
            f_sentiment = "BULLISH"
        elif funding_8h < -0.01:
            f_sentiment = "BEARISH_CAUTION"
        elif funding_8h < 0:
            f_sentiment = "BEARISH"
        else:
            f_sentiment = "NEUTRAL"

        # Long/short
        if ls_ratio > 1.5:
            ls_signal = "CONTRARIAN_SELL — Too many longs"
        elif ls_ratio < 0.7:
            ls_signal = "CONTRARIAN_BUY — Too many shorts"
        else:
            ls_signal = "NEUTRAL"

        # OI trend & interpretation
        if oi_trend == "RISING":
            oi_signal = "Rising OI — new leverage entering current move"
        elif oi_trend == "FALLING":
            oi_signal = "Falling OI — position unwinding / short covering"
        else:
            oi_signal = "No strong OI directional signal"

        # Basis
        basis = 0.0
        carry = "FLAT"
        if perp_price and spot:
            basis = (perp_price - spot) / spot * 100
            if basis > 0.2:
                carry = "CONTANGO"
            elif basis < -0.2:
                carry = "BACKWARDATION"

        return PerpMetrics(
            funding_rate_8h=round(funding_8h, 4),
            funding_annualized=round(annual, 2),
            funding_sentiment=f_sentiment,
            oi_trend=oi_trend,
            oi_signal=oi_signal,
            long_short_ratio=round(ls_ratio, 3),
            ls_signal=ls_signal,
            basis_pct=round(basis, 4),
            carry_signal=carry,
        )

    def _norm_cdf(self, x: float) -> float:
        """Cumulative standard normal distribution (Hart approximation)."""
        return 0.5 * (1 + math.erf(x / math.sqrt(2)))

    def _norm_pdf(self, x: float) -> float:
        """Standard normal PDF."""
        return math.exp(-0.5 * x ** 2) / math.sqrt(2 * math.pi)

    def option_to_dict(self, o: OptionContract) -> dict:
        return {
            "strike":        o.strike,
            "type":          o.option_type,
            "expiry_days":   o.expiry_days,
            "price":         o.theoretical_price,
            "intrinsic":     o.intrinsic_value,
            "time_value":    o.time_value,
            "iv_pct":        o.iv,
            "moneyness":     o.moneyness,
            "moneyness_pct": o.moneyness_pct,
            "greeks": {
                "delta": o.greeks.delta,
                "gamma": o.greeks.gamma,
                "theta": o.greeks.theta,
                "vega":  o.greeks.vega,
                "rho":   o.greeks.rho,
            },
        }

    def to_dict(self, r: OptionsAnalysisResult) -> dict:
        return {
            "spot_price":    r.spot_price,
            "iv_30d_pct":    r.iv_30d,
            "put_call_ratio": r.put_call_ratio,
            "max_pain":      r.max_pain_strike,
            "skew_pct":      r.skew,
            "options_bias":  r.options_bias,
            "atm_call":      self.option_to_dict(r.atm_call) if r.atm_call else None,
            "atm_put":       self.option_to_dict(r.atm_put) if r.atm_put else None,
            "otm_calls":     [self.option_to_dict(o) for o in r.otm_calls],
            "otm_puts":      [self.option_to_dict(o) for o in r.otm_puts],
            "perp": {
                "funding_8h_pct":      r.perp.funding_rate_8h if r.perp else 0,
                "funding_annual_pct":  r.perp.funding_annualized if r.perp else 0,
                "funding_sentiment":   r.perp.funding_sentiment if r.perp else "NEUTRAL",
                "long_short_ratio":    r.perp.long_short_ratio if r.perp else 1.0,
                "ls_signal":           r.perp.ls_signal if r.perp else "",
                "basis_pct":           r.perp.basis_pct if r.perp else 0,
                "carry":               r.perp.carry_signal if r.perp else "FLAT",
            } if r.perp else {},
            "signals":          r.signals,
            "confluence_score": r.confluence_score,
        }
