"use client";

import { useEffect, useMemo, useState } from "react";
import { NY_KILLZONES, getNYClock, getActiveNYKillzones } from "@/lib/killzones";

interface FibData {
  levels: { label: string; price: number; isKey: boolean; isExtension: boolean; isGolden: boolean }[];
  direction: "UP" | "DOWN";
  swingHigh: number;
  swingLow: number;
}

interface Props {
  symbol: string;
  currentPrice: number | null;
  fibData: FibData | null;
  adr?: number;
}

const DOW_BIAS = [
  { day: 0, name: "Sun", bias: "Weekend",  color: "#94a3b8", note: "24/7 Crypto — lower liquidity, watch CME gap open" },
  { day: 1, name: "Mon", bias: "Range",    color: "#f59e0b", note: "Weekly range set / Monday high-low sweep" },
  { day: 2, name: "Tue", bias: "Trend",    color: "#34d399", note: "Expansion day — best trend entries" },
  { day: 3, name: "Wed", bias: "Trend",    color: "#34d399", note: "Continuation or mid-week reversal" },
  { day: 4, name: "Thu", bias: "Reversal", color: "#f87171", note: "London sets high/low, NY reverses" },
  { day: 5, name: "Fri", bias: "Close",    color: "#a78bfa", note: "Profit taking / weekly close rebalance" },
  { day: 6, name: "Sat", bias: "Weekend",  color: "#94a3b8", note: "24/7 Crypto — lower liquidity, avoid over-leveraging" },
] as const;

function getPremiumDiscount(currentPrice: number, fibData: FibData) {
  const range = fibData.swingHigh - fibData.swingLow;
  if (range <= 0) return { zone: "Equilibrium" as const, pct: 50, color: "#facc15" };
  const posFromLow = ((currentPrice - fibData.swingLow) / range) * 100;
  const pct = Math.max(0, Math.min(100, posFromLow));
  if (pct > 62) return { zone: "Premium"     as const, pct, color: "#f87171" };
  if (pct < 38) return { zone: "Discount"    as const, pct, color: "#34d399" };
  return               { zone: "Equilibrium" as const, pct, color: "#facc15" };
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{
        fontSize: "0.6rem", fontWeight: 800, letterSpacing: "0.1em",
        color: "var(--text-muted)", textTransform: "uppercase" as const,
        borderBottom: "1px solid rgba(255,255,255,0.04)", paddingBottom: 4,
      }}>{title}</div>
      {children}
    </div>
  );
}

export default function ICTContextPanel({ symbol: _symbol, currentPrice, fibData, adr }: Props) {
  const [clock, setClock] = useState(() => getNYClock());
  useEffect(() => {
    const id = setInterval(() => setClock(getNYClock()), 30_000);
    return () => clearInterval(id);
  }, []);

  const { active: activeKZs, next: nextKZ } = useMemo(() => getActiveNYKillzones(clock.nyHour), [clock.nyHour]);
  const dowInfo = DOW_BIAS[clock.nyDay];

  const pd = useMemo(() => {
    if (!currentPrice || !fibData) return null;
    return getPremiumDiscount(currentPrice, fibData);
  }, [currentPrice, fibData]);

  return (
    <div style={{
      background: "rgba(255,255,255,0.02)",
      border: "1px solid var(--border)",
      borderRadius: 10, padding: "12px 14px",
      display: "flex", flexDirection: "column", gap: 10,
      fontSize: "0.72rem", fontFamily: "'Inter', sans-serif",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ fontWeight: 800, color: "var(--text-primary)", fontSize: "0.78rem" }}>
          ICT Context
        </span>
        <span style={{ color: "#f59e0b", fontSize: "0.62rem", fontFamily: "'JetBrains Mono', monospace", fontWeight: 700 }}>
          {clock.nyTimeStr}
        </span>
      </div>

      <Section title={`Kill Zones (${clock.tzAbbr} Auto-DST)`}>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {NY_KILLZONES.map(kz => {
            const isActive = clock.nyHour >= kz.nyStart && clock.nyHour < kz.nyEnd;
            return (
              <div key={kz.name} style={{
                display: "flex", alignItems: "center", justifyContent: "space-between",
                padding: "4px 8px", borderRadius: 6,
                background: isActive ? `${kz.color}14` : "transparent",
                border: isActive ? `1px solid ${kz.color}40` : "1px solid transparent",
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                  <span style={{ color: isActive ? kz.color : "var(--text-muted)", fontWeight: isActive ? 800 : 400 }}>
                    {kz.label}
                  </span>
                  {isActive && (
                    <span style={{
                      background: `${kz.color}25`, color: kz.color,
                      fontSize: "0.55rem", fontWeight: 800, padding: "1px 5px",
                      borderRadius: 10, letterSpacing: "0.08em",
                    }}>LIVE</span>
                  )}
                </div>
                <span style={{ color: "var(--text-muted)", fontSize: "0.58rem", fontFamily: "'JetBrains Mono', monospace" }}>
                  {String(kz.nyStart).padStart(2, "0")}-{String(kz.nyEnd).padStart(2, "0")} {clock.tzAbbr}
                </span>
              </div>
            );
          })}
          {activeKZs.length === 0 && nextKZ && (
            <div style={{ color: "var(--text-muted)", fontSize: "0.63rem", textAlign: "center", marginTop: 2 }}>
              Next: <span style={{ color: nextKZ.color }}>{nextKZ.label}</span> @ {String(nextKZ.nyStart).padStart(2, "0")}:00 {clock.tzAbbr}
            </div>
          )}
        </div>
      </Section>

      <Section title="Premium / Discount">
        {pd ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span style={{
                color: pd.color, fontWeight: 800, fontSize: "0.75rem",
                background: `${pd.color}15`, border: `1px solid ${pd.color}40`,
                borderRadius: 6, padding: "2px 9px",
              }}>
                {pd.zone === "Premium" ? "Premium - Short Bias"
                  : pd.zone === "Discount" ? "Discount - Long Bias"
                  : "Equilibrium"}
              </span>
              <span style={{ color: pd.color, fontFamily: "'JetBrains Mono', monospace", fontWeight: 700 }}>
                {pd.pct.toFixed(1)}%
              </span>
            </div>
            <div style={{ position: "relative", height: 6, borderRadius: 3, overflow: "hidden", background: "rgba(255,255,255,0.06)" }}>
              <div style={{ position: "absolute", left: "38%", width: "24%", height: "100%", background: "rgba(250,204,21,0.18)" }} />
              <div style={{
                position: "absolute", left: `${Math.max(0, Math.min(96, pd.pct))}%`,
                width: "4%", height: "100%", background: pd.color, borderRadius: 3,
              }} />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", color: "var(--text-muted)", fontSize: "0.57rem" }}>
              <span>Low (0%)</span><span style={{ color: "#facc15" }}>EQ 50%</span><span>High (100%)</span>
            </div>
            <div style={{ color: "var(--text-muted)", fontSize: "0.62rem" }}>
              {pd.zone === "Premium" ? "Seek shorts from OB/FVG in premium. Avoid longs."
                : pd.zone === "Discount" ? "Seek longs from OB/FVG in discount. Avoid shorts."
                : "At equilibrium -- wait for expansion or HTF bias."}
            </div>
          </div>
        ) : (
          <span style={{ color: "var(--text-muted)", fontSize: "0.65rem" }}>
            Enable FIB overlay to see Premium/Discount
          </span>
        )}
      </Section>

      <Section title="Day-of-Week Tendency">
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{
              color: dowInfo.color, fontWeight: 800, fontSize: "0.77rem",
              background: `${dowInfo.color}15`, border: `1px solid ${dowInfo.color}35`,
              borderRadius: 6, padding: "2px 10px",
            }}>{dowInfo.name} - {dowInfo.bias}</span>
          </div>
          <div style={{ color: "var(--text-muted)", fontSize: "0.62rem" }}>{dowInfo.note}</div>
          <div style={{ display: "flex", gap: 3, marginTop: 3 }}>
            {DOW_BIAS.map(d => (
              <div key={d.day} style={{
                flex: 1, height: 4, borderRadius: 2,
                background: d.day === clock.nyDay ? d.color : "rgba(255,255,255,0.08)",
              }} />
            ))}
          </div>
          <div style={{ display: "flex", gap: 3 }}>
            {["S","M","T","W","T","F","S"].map((d, i) => (
              <span key={i} style={{
                flex: 1, textAlign: "center" as const, fontSize: "0.55rem",
                color: i === clock.nyDay ? "var(--text-primary)" : "var(--text-muted)",
                fontWeight: i === clock.nyDay ? 800 : 400,
              }}>{d}</span>
            ))}
          </div>
        </div>
      </Section>

      {adr !== undefined && adr > 0 && (
        <Section title="ADR Consumed (14D)">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ flex: 1, height: 6, borderRadius: 3, overflow: "hidden", background: "rgba(255,255,255,0.06)" }}>
              <div style={{
                width: `${Math.min(100, adr)}%`, height: "100%",
                background: adr > 80 ? "#ef4444" : adr > 50 ? "#f59e0b" : "#22c55e",
                borderRadius: 3, transition: "width 0.5s",
              }} />
            </div>
            <span style={{
              color: adr > 80 ? "#ef4444" : adr > 50 ? "#f59e0b" : "#22c55e",
              fontWeight: 700, fontFamily: "'JetBrains Mono', monospace", fontSize: "0.73rem",
            }}>{adr.toFixed(1)}%</span>
            <span style={{ color: "var(--text-muted)", fontSize: "0.6rem" }}>
              {adr > 80 ? "extended" : adr > 50 ? "halfway" : "early"}
            </span>
          </div>
        </Section>
      )}
    </div>
  );
}
