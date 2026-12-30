"use client";

import { useEffect, useState, useCallback } from "react";
import { API_URL } from "@/lib/utils";

interface DerivData {
  source?: string;
  fundingRate: number | null;
  nextFundingTime: number | null;
  openInterest: number | null;
  openInterestChange: number | null;
  longRatio: number | null;
  shortRatio: number | null;
  markPrice: number | null;
  indexPrice: number | null;
  hasFutures: boolean;
}

function fmt$(v: number): string {
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  return `$${v.toFixed(0)}`;
}

function useCountdown(targetMs: number | null): string {
  const [remaining, setRemaining] = useState("");
  useEffect(() => {
    if (!targetMs) { setRemaining(""); return; }
    const tick = () => {
      const diff = targetMs - Date.now();
      if (diff <= 0) { setRemaining("00:00"); return; }
      const totalSec = Math.floor(diff / 1000);
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      // Show "6j 44m" when more than 60 min remain, else "44m 50d"
      if (h > 0) {
        setRemaining(`${h}j ${String(m).padStart(2, "0")}m`);
      } else if (m > 0) {
        setRemaining(`${m}m ${String(s).padStart(2, "0")}d`);
      } else {
        setRemaining(`${String(s).padStart(2, "0")}d`);
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [targetMs]);
  return remaining;
}

interface Props {
  symbol: string;
}

export default function DerivativesBar({ symbol }: Props) {
  const [data, setData] = useState<DerivData>({
    fundingRate: null, nextFundingTime: null,
    openInterest: null, openInterestChange: null,
    longRatio: null, shortRatio: null,
    markPrice: null, indexPrice: null,
    hasFutures: true,
  });
  const [loading, setLoading] = useState(true);
  const countdown = useCountdown(data.nextFundingTime);

  const fetchData = useCallback(async () => {
    const sym = symbol.toUpperCase();
    try {
      // Backend proxy (OKX Swap -> Binance Futures fallback) — works even if Binance is ISP-blocked
      const res = await fetch(`${API_URL}/api/v1/market/derivatives/${encodeURIComponent(sym)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setData({
        source: json.source,
        hasFutures: Boolean(json.hasFutures),
        fundingRate: json.fundingRate ?? null,
        nextFundingTime: json.nextFundingTime ?? null,
        markPrice: json.markPrice ?? null,
        indexPrice: json.indexPrice ?? null,
        openInterest: json.openInterest ?? null,
        openInterestChange: json.openInterestChange ?? null,
        longRatio: json.longRatio ?? null,
        shortRatio: json.shortRatio ?? null,
      });
    } catch {
      setData(d => ({ ...d, hasFutures: false }));
    } finally {
      setLoading(false);
    }
  }, [symbol]);

  useEffect(() => {
    setLoading(true);
    setData({ fundingRate: null, nextFundingTime: null, openInterest: null, openInterestChange: null, longRatio: null, shortRatio: null, markPrice: null, indexPrice: null, hasFutures: true });
    fetchData();
    const id = setInterval(fetchData, 30000);
    return () => clearInterval(id);
  }, [fetchData]);

  if (loading) {
    return (
      <div style={barStyle}>
        <span style={{ color: "var(--text-muted)", fontSize: "0.72rem" }}>Loading derivatives data…</span>
      </div>
    );
  }

  if (!data.hasFutures) {
    return (
      <div style={barStyle}>
        <span style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
          📊 No Binance Futures data for <strong style={{ color: "var(--text-secondary)" }}>{symbol}</strong>
        </span>
      </div>
    );
  }

  const fr = data.fundingRate;
  const frColor = fr === null ? "var(--text-muted)" : fr > 0 ? "#ef4444" : fr < 0 ? "#22c55e" : "var(--text-muted)";
  const frLabel = fr === null ? "—" : `${fr > 0 ? "+" : ""}${fr.toFixed(4)}%`;
  const frBias = fr === null ? "" : fr > 0.01 ? "⬆ Long-biased" : fr < -0.01 ? "⬇ Short-biased" : "➡ Neutral";

  const oiChg = data.openInterestChange;
  const oiChgColor = (oiChg ?? 0) >= 0 ? "#22c55e" : "#ef4444";
  const basis = data.markPrice && data.indexPrice
    ? ((data.markPrice - data.indexPrice) / data.indexPrice) * 100
    : null;

  // Synthesize institutional perpetual positioning verdict (FR + OI Delta + L/S Ratio)
  let derivVerdict: { label: string; color: string; tip: string } | null = null;
  if (fr !== null || oiChg !== null) {
    if ((fr !== null && fr <= -0.015) && (oiChg ?? 0) >= 0) {
      derivVerdict = { label: "🔥 Short Squeeze Fuel", color: "#22c55e", tip: "Negative funding + steady/rising OI: aggressive shorts paying longs, prime short-squeeze fuel" };
    } else if ((fr !== null && fr >= 0.05) || ((data.longRatio ?? 50) >= 68 && (fr ?? 0) > 0.02)) {
      derivVerdict = { label: "⚠️ Crowded Longs", color: "#f59e0b", tip: "High positive funding / heavy retail long skew — elevated long-liquidation squeeze risk" };
    } else if ((oiChg ?? 0) >= 0.4 && (fr === null || Math.abs(fr) < 0.04)) {
      derivVerdict = { label: "📈 Fresh OI Inflow", color: "#38bdf8", tip: "Open Interest expanding without extreme funding — healthy institutional participation" };
    } else if ((oiChg ?? 0) <= -0.5) {
      derivVerdict = { label: "📉 OI De-leveraging", color: "#94a3b8", tip: "Open Interest contracting — position closing / liquidation flush underway" };
    } else {
      derivVerdict = { label: "⚖️ Balanced Perps", color: "#94a3b8", tip: "Funding rate and Open Interest are in equilibrium" };
    }
  }

  return (
    <div style={barStyle}>
      {/* Funding Rate */}
      <Chip label="FR" title="Funding Rate — positive = longs pay shorts (bearish signal), negative = shorts pay longs (bullish signal)">
        <span style={{ color: frColor, fontWeight: 800 }}>{frLabel}</span>
        {countdown && <span style={{ color: "var(--text-muted)", fontSize: "0.65rem" }}>in {countdown}</span>}
        {frBias && <span style={{ color: frColor, fontSize: "0.65rem", opacity: 0.85 }}>{frBias}</span>}
      </Chip>

      <Sep />

      {/* Open Interest */}
      <Chip label="OI" title="Open Interest — total value of open positions">
        <span style={{ fontWeight: 700, color: "var(--text-primary)" }}>
          {data.openInterest ? fmt$(data.openInterest) : "—"}
        </span>
        {data.openInterestChange !== null && (
          <span style={{ color: oiChgColor, fontSize: "0.65rem", fontWeight: 700 }}>
            {data.openInterestChange >= 0 ? "+" : ""}{data.openInterestChange.toFixed(2)}%
          </span>
        )}
      </Chip>

      <Sep />

      {/* Long / Short Ratio */}
      {data.longRatio !== null && data.shortRatio !== null && (
        <>
          <Chip label="L/S" title="Global Long/Short Account Ratio (5m)">
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {/* Mini bar */}
              <div style={{ width: 60, height: 6, borderRadius: 3, background: "rgba(255,255,255,0.08)", overflow: "hidden", flexShrink: 0 }}>
                <div style={{ width: `${data.longRatio}%`, height: "100%", background: "linear-gradient(90deg, #22c55e, #16a34a)", borderRadius: 3 }} />
              </div>
              <span style={{ color: "#22c55e", fontWeight: 800, fontSize: "0.75rem" }}>{data.longRatio.toFixed(1)}%</span>
              <span style={{ color: "var(--text-muted)", fontSize: "0.65rem" }}>/</span>
              <span style={{ color: "#ef4444", fontWeight: 800, fontSize: "0.75rem" }}>{data.shortRatio.toFixed(1)}%</span>
            </div>
          </Chip>
          <Sep />
        </>
      )}

      {/* Basis */}
      {basis !== null && (
        <>
          <Chip label="Basis" title="Mark Price vs Index Price spread">
            <span style={{ color: basis >= 0 ? "#22c55e" : "#ef4444", fontWeight: 700 }}>
              {basis >= 0 ? "+" : ""}{basis.toFixed(4)}%
            </span>
          </Chip>
          <Sep />
        </>
      )}

      {/* Synthesized Positioning Regime */}
      {derivVerdict && (
        <span
          title={derivVerdict.tip}
          style={{
            fontSize: "0.66rem", fontWeight: 800, color: derivVerdict.color,
            background: `${derivVerdict.color}14`, border: `1px solid ${derivVerdict.color}38`,
            padding: "2px 8px", borderRadius: 5, cursor: "help",
          }}
        >
          {derivVerdict.label}
        </span>
      )}

      {data.source && data.source !== "none" && (
        <span style={{ marginLeft: "auto", fontSize: "0.58rem", fontWeight: 800, color: "#34d399", background: "rgba(16,185,129,0.1)", border: "1px solid rgba(16,185,129,0.25)", padding: "1px 6px", borderRadius: 4, fontFamily: "'JetBrains Mono', monospace" }}>
          {data.source.toUpperCase()} PERP
        </span>
      )}
    </div>
  );
}

function Sep() {
  return <div style={{ width: 1, height: 16, background: "var(--border)", flexShrink: 0 }} />;
}

function Chip({ label, title, children }: { label: string; title: string; children: React.ReactNode }) {
  return (
    <div
      title={title}
      style={{ display: "flex", alignItems: "center", gap: 5, cursor: "help" }}
    >
      <span style={{ fontSize: "0.65rem", fontWeight: 700, color: "var(--text-muted)", letterSpacing: "0.06em", flexShrink: 0 }}>
        {label}
      </span>
      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
        {children}
      </div>
    </div>
  );
}

const barStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 14,
  padding: "5px 14px",
  background: "rgba(255,255,255,0.02)",
  borderRadius: 8,
  border: "1px solid var(--border)",
  marginBottom: 8,
  flexShrink: 0,
  flexWrap: "wrap",
  fontSize: "0.78rem",
  minHeight: 32,
};
