"use client";

import { useEffect, useMemo, useState } from "react";
import { NY_KILLZONES, getNYClock, getActiveNYKillzones } from "@/lib/killzones";

interface FibData {
  levels: { ratio?: number; label: string; price: number; isKey: boolean; isExtension: boolean; isGolden: boolean }[];
  direction: "UP" | "DOWN";
  swingHigh: number;
  swingLow: number;
}

interface ConfluenceZoneItem {
  priceCenter: number;
  priceHigh: number;
  priceLow: number;
  score: number;
  sources: string[];
  label: string;
  isMajor: boolean;
}

interface Props {
  symbol: string;
  currentPrice: number | null;
  fibData: FibData | null;
  adr?: number;
  atr?: number;
  vpLevels?: { poc: number; vah: number; val: number } | null;
  confluenceZones?: ConfluenceZoneItem[];
  smcSummary?: {
    bullOBs: number;
    bearOBs: number;
    bullFVGs: number;
    bearFVGs: number;
    sweptPools: number;
    lastStructure: string | null;
  };
  pattern?: {
    candle: string | null;
    divergence: string | null;
  };
  onOpenAI?: () => void;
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

function fmtPx(v: number | null | undefined): string {
  if (v == null || Number.isNaN(v)) return "—";
  const a = Math.abs(v);
  const d = a >= 1000 ? 2 : a >= 1 ? 4 : a >= 0.01 ? 5 : 6;
  return v.toLocaleString("en-US", { maximumFractionDigits: d });
}

function getPremiumDiscountAndOTE(currentPrice: number, fibData: FibData) {
  const range = fibData.swingHigh - fibData.swingLow;
  if (range <= 0) {
    return {
      zone: "Equilibrium" as const,
      pct: 50,
      color: "#facc15",
      oteLow: currentPrice,
      oteHigh: currentPrice,
      inOte: false,
      oteDistPct: 0,
    };
  }
  const posFromLow = ((currentPrice - fibData.swingLow) / range) * 100;
  const pct = Math.max(0, Math.min(100, posFromLow));

  // OTE (61.8% - 78.6% retracement of active impulse leg)
  const oteA = fibData.direction === "UP"
    ? fibData.swingHigh - 0.786 * range
    : fibData.swingLow + 0.618 * range;
  const oteB = fibData.direction === "UP"
    ? fibData.swingHigh - 0.618 * range
    : fibData.swingLow + 0.786 * range;
  const oteLow = Math.min(oteA, oteB);
  const oteHigh = Math.max(oteA, oteB);
  const inOte = currentPrice >= oteLow && currentPrice <= oteHigh;
  const oteDistPct = inOte || currentPrice <= 0
    ? 0
    : (Math.min(Math.abs(currentPrice - oteLow), Math.abs(currentPrice - oteHigh)) / currentPrice) * 100;

  if (pct > 61.8) return { zone: "Premium" as const, pct, color: "#f87171", oteLow, oteHigh, inOte, oteDistPct };
  if (pct < 38.2) return { zone: "Discount" as const, pct, color: "#34d399", oteLow, oteHigh, inOte, oteDistPct };
  return { zone: "Equilibrium" as const, pct, color: "#facc15", oteLow, oteHigh, inOte, oteDistPct };
}

function Section({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between",
        fontSize: "0.58rem", fontWeight: 800, letterSpacing: "0.09em",
        color: "var(--text-muted)", textTransform: "uppercase" as const,
        borderBottom: "1px solid rgba(255,255,255,0.05)", paddingBottom: 4,
      }}>
        <span>{title}</span>
        {right}
      </div>
      {children}
    </div>
  );
}

export default function ICTContextPanel({
  symbol: _symbol,
  currentPrice,
  fibData,
  adr,
  vpLevels,
  confluenceZones = [],
  smcSummary,
  pattern,
  onOpenAI,
}: Props) {
  const [clock, setClock] = useState(() => getNYClock());
  useEffect(() => {
    const id = setInterval(() => setClock(getNYClock()), 30_000);
    return () => clearInterval(id);
  }, []);

  const { active: activeKZs, next: nextKZ } = useMemo(() => getActiveNYKillzones(clock.nyHour), [clock.nyHour]);
  const dowInfo = DOW_BIAS[clock.nyDay];

  const pd = useMemo(() => {
    if (!currentPrice || !fibData) return null;
    return getPremiumDiscountAndOTE(currentPrice, fibData);
  }, [currentPrice, fibData]);

  // Live Multi-Pillar Instant Quant Verdict (zero token cost, updates in real time)
  const liveVerdict = useMemo(() => {
    if (!currentPrice) return null;
    let votes = 0;
    const reasons: string[] = [];

    if (fibData && pd) {
      if (fibData.direction === "UP" && pd.zone === "Discount") {
        votes += pd.inOte ? 3 : 2;
        reasons.push(pd.inOte ? "Bullish OTE Discount" : "Bullish Discount");
      } else if (fibData.direction === "DOWN" && pd.zone === "Premium") {
        votes -= pd.inOte ? 3 : 2;
        reasons.push(pd.inOte ? "Bearish OTE Premium" : "Bearish Premium");
      } else if (pd.zone === "Discount") {
        votes += 1;
      } else if (pd.zone === "Premium") {
        votes -= 1;
      }
    }

    if (vpLevels) {
      if (currentPrice <= vpLevels.val) {
        votes += 1.5;
        reasons.push("Below VP VAL");
      } else if (currentPrice >= vpLevels.vah) {
        votes -= 1.5;
        reasons.push("Above VP VAH");
      }
    }

    if (smcSummary) {
      if (smcSummary.bullOBs > smcSummary.bearOBs) votes += 1;
      else if (smcSummary.bearOBs > smcSummary.bullOBs) votes -= 1;

      if (smcSummary.bullFVGs > smcSummary.bearFVGs) votes += 0.5;
      else if (smcSummary.bearFVGs > smcSummary.bullFVGs) votes -= 0.5;

      const ls = smcSummary.lastStructure;
      if (ls && (ls === "HH" || ls === "HL" || ls === "BOS") && fibData?.direction === "UP") {
        votes += 1;
        reasons.push(`Struct ${ls}`);
      } else if (ls && (ls === "LH" || ls === "LL" || ls === "BOS") && fibData?.direction === "DOWN") {
        votes -= 1;
        reasons.push(`Struct ${ls}`);
      }
    }

    if (pattern?.divergence) {
      if (pattern.divergence.toLowerCase().includes("bull")) {
        votes += 2;
        reasons.push("Bullish Div");
      } else if (pattern.divergence.toLowerCase().includes("bear")) {
        votes -= 2;
        reasons.push("Bearish Div");
      }
    }
    if (pattern?.candle) {
      if (pattern.candle.toLowerCase().includes("bull")) votes += 1;
      else if (pattern.candle.toLowerCase().includes("bear")) votes -= 1;
    }

    const adrExhausted = adr !== undefined && adr > 85;
    const confidence = Math.min(96, Math.round(42 + Math.abs(votes) * 9 + (activeKZs.length > 0 ? 7 : 0)));

    let label = "WAIT / EQUILIBRIUM";
    let color = "#facc15";
    if (votes >= 4) { label = "STRONG LONG BIAS"; color = "#10b981"; }
    else if (votes >= 1.8) { label = "LONG BIAS"; color = "#34d399"; }
    else if (votes <= -4) { label = "STRONG SHORT BIAS"; color = "#ef4444"; }
    else if (votes <= -1.8) { label = "SHORT BIAS"; color = "#f87171"; }

    return { label, color, votes, confidence, reasons: reasons.slice(0, 3), adrExhausted };
  }, [currentPrice, fibData, pd, vpLevels, smcSummary, pattern, adr, activeKZs.length]);

  const nearestSupportZone = useMemo(() => {
    if (!currentPrice || confluenceZones.length === 0) return null;
    const below = confluenceZones.filter(z => z.priceCenter <= currentPrice * 1.001);
    return below.sort((a, b) => Math.abs(currentPrice - a.priceCenter) - Math.abs(currentPrice - b.priceCenter))[0] || null;
  }, [currentPrice, confluenceZones]);

  const nearestResistZone = useMemo(() => {
    if (!currentPrice || confluenceZones.length === 0) return null;
    const above = confluenceZones.filter(z => z.priceCenter > currentPrice * 1.001);
    return above.sort((a, b) => Math.abs(currentPrice - a.priceCenter) - Math.abs(currentPrice - b.priceCenter))[0] || null;
  }, [currentPrice, confluenceZones]);

  return (
    <div style={{
      background: "rgba(255,255,255,0.02)",
      border: "1px solid var(--border)",
      borderRadius: 10, padding: "12px 13px",
      display: "flex", flexDirection: "column", gap: 11,
      fontSize: "0.72rem", fontFamily: "'Inter', sans-serif",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ fontWeight: 800, color: "var(--text-primary)", fontSize: "0.78rem" }}>
          🧭 Live ICT & Quant
        </span>
        <span style={{ color: "#f59e0b", fontSize: "0.6rem", fontFamily: "'JetBrains Mono', monospace", fontWeight: 700 }}>
          {clock.nyTimeStr}
        </span>
      </div>

      {/* 1. Instant Multi-Pillar Quant Bias */}
      {liveVerdict && (
        <div style={{
          padding: "9px 10px",
          borderRadius: 8,
          background: `${liveVerdict.color}12`,
          border: `1px solid ${liveVerdict.color}38`,
          display: "flex",
          flexDirection: "column",
          gap: 5,
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontWeight: 900, fontSize: "0.72rem", color: liveVerdict.color }}>
              {liveVerdict.label}
            </span>
            <span style={{
              fontFamily: "'JetBrains Mono', monospace", fontSize: "0.64rem", fontWeight: 800,
              color: liveVerdict.color, background: `${liveVerdict.color}20`, padding: "1px 6px", borderRadius: 4,
            }}>
              {liveVerdict.confidence}%
            </span>
          </div>
          {liveVerdict.reasons.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {liveVerdict.reasons.map((r, idx) => (
                <span key={idx} style={{
                  fontSize: "0.56rem", fontWeight: 700, padding: "1px 5px", borderRadius: 4,
                  background: "rgba(255,255,255,0.06)", color: "#cbd5e1",
                }}>
                  {r}
                </span>
              ))}
            </div>
          )}
          {liveVerdict.adrExhausted && (
            <div style={{ fontSize: "0.58rem", color: "#fca5a5", fontWeight: 700 }}>
              ⚠️ ADR &gt; 85% habis — hindari FOMO breakout, tunggu pullback
            </div>
          )}
          {onOpenAI && (
            <button
              onClick={onOpenAI}
              style={{
                marginTop: 2, padding: "5px 8px", borderRadius: 6, cursor: "pointer",
                background: "rgba(139,92,246,0.16)", border: "1px solid rgba(139,92,246,0.4)",
                color: "#c4b5fd", fontSize: "0.62rem", fontWeight: 800, textAlign: "center",
              }}
            >
              🧠 Buka Rencana Entry DeepSeek R1
            </button>
          )}
        </div>
      )}

      {/* 2. Premium / Discount + OTE Sweet Spot */}
      <Section
        title="Dealing Range & OTE"
        right={fibData ? (
          <span style={{ color: fibData.direction === "UP" ? "#34d399" : "#f87171", fontSize: "0.56rem", fontWeight: 800 }}>
            {fibData.direction === "UP" ? "▲ BULL LEG" : "▼ BEAR LEG"}
          </span>
        ) : undefined}
      >
        {pd ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
              <span style={{
                color: pd.color, fontWeight: 800, fontSize: "0.68rem",
                background: `${pd.color}15`, border: `1px solid ${pd.color}40`,
                borderRadius: 6, padding: "2px 7px",
              }}>
                {pd.zone === "Premium" ? "Premium (Sell)"
                  : pd.zone === "Discount" ? "Discount (Buy)"
                  : "Equilibrium"}
              </span>
              {pd.inOte ? (
                <span style={{
                  color: "#c4b5fd", background: "rgba(167,139,250,0.18)", border: "1px solid rgba(167,139,250,0.45)",
                  fontSize: "0.58rem", fontWeight: 800, padding: "2px 6px", borderRadius: 5,
                }}>
                  ✨ IN OTE
                </span>
              ) : (
                <span style={{ color: pd.color, fontFamily: "'JetBrains Mono', monospace", fontWeight: 700, fontSize: "0.66rem" }}>
                  {pd.pct.toFixed(1)}%
                </span>
              )}
            </div>
            <div style={{ position: "relative", height: 6, borderRadius: 3, overflow: "hidden", background: "rgba(255,255,255,0.06)" }}>
              <div style={{ position: "absolute", left: "38.2%", width: "23.6%", height: "100%", background: "rgba(250,204,21,0.18)" }} />
              <div style={{
                position: "absolute", left: `${Math.max(0, Math.min(96, pd.pct))}%`,
                width: "4%", height: "100%", background: pd.color, borderRadius: 3,
              }} />
            </div>
            <div style={{
              padding: "5px 7px", borderRadius: 6, background: "rgba(167,139,250,0.07)",
              border: "1px solid rgba(167,139,250,0.2)", fontSize: "0.6rem",
              display: "flex", justifyContent: "space-between", alignItems: "center",
            }}>
              <span style={{ color: "#c4b5fd", fontWeight: 700 }}>OTE (61.8–78.6%)</span>
              <span style={{ fontFamily: "'JetBrains Mono', monospace", color: "#e2e8f0", fontWeight: 700, fontSize: "0.58rem" }}>
                {fmtPx(pd.oteLow)} – {fmtPx(pd.oteHigh)}
              </span>
            </div>
          </div>
        ) : (
          <span style={{ color: "var(--text-muted)", fontSize: "0.63rem" }}>
            Menunggu data Auto Fibonacci…
          </span>
        )}
      </Section>

      {/* 3. Volume Profile & Multi-Source Confluence Magnets */}
      {(vpLevels || nearestSupportZone || nearestResistZone) && (
        <Section title="Volume Profile & Confluence">
          {vpLevels && currentPrice && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 4, textAlign: "center" }}>
              {[
                { lbl: "VAL", px: vpLevels.val, clr: "#34d399" },
                { lbl: "POC", px: vpLevels.poc, clr: "#f59e0b" },
                { lbl: "VAH", px: vpLevels.vah, clr: "#f87171" },
              ].map(item => (
                <div key={item.lbl} style={{ padding: "4px", borderRadius: 5, background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.06)" }}>
                  <div style={{ fontSize: "0.5rem", color: "var(--text-muted)", fontWeight: 800 }}>{item.lbl}</div>
                  <div style={{ fontSize: "0.58rem", color: item.clr, fontWeight: 800, fontFamily: "'JetBrains Mono', monospace" }}>{fmtPx(item.px)}</div>
                </div>
              ))}
            </div>
          )}
          {nearestResistZone && (
            <div style={{ padding: "5px 7px", borderRadius: 6, background: "rgba(239,68,68,0.07)", border: "1px solid rgba(239,68,68,0.2)", fontSize: "0.58rem" }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 800, color: "#fca5a5" }}>
                <span>🧱 Supply Cluster ({nearestResistZone.sources.length}×)</span>
                <span style={{ fontFamily: "'JetBrains Mono', monospace" }}>{fmtPx(nearestResistZone.priceCenter)}</span>
              </div>
              <div style={{ color: "var(--text-muted)", fontSize: "0.54rem", marginTop: 2 }}>
                {nearestResistZone.sources.slice(0, 3).join(" + ")}
              </div>
            </div>
          )}
          {nearestSupportZone && (
            <div style={{ padding: "5px 7px", borderRadius: 6, background: "rgba(16,185,129,0.07)", border: "1px solid rgba(16,185,129,0.2)", fontSize: "0.58rem" }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 800, color: "#6ee7b7" }}>
                <span>🛡️ Demand Cluster ({nearestSupportZone.sources.length}×)</span>
                <span style={{ fontFamily: "'JetBrains Mono', monospace" }}>{fmtPx(nearestSupportZone.priceCenter)}</span>
              </div>
              <div style={{ color: "var(--text-muted)", fontSize: "0.54rem", marginTop: 2 }}>
                {nearestSupportZone.sources.slice(0, 3).join(" + ")}
              </div>
            </div>
          )}
        </Section>
      )}

      {/* 4. SMC & Pattern Telemetry */}
      {smcSummary && (
        <Section title="SMC & Pattern Telemetry">
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4, fontSize: "0.58rem" }}>
            <div style={{ padding: "4px 6px", borderRadius: 5, background: "rgba(16,185,129,0.06)", color: "#6ee7b7", fontWeight: 700 }}>
              Bull: {smcSummary.bullOBs} OB · {smcSummary.bullFVGs} FVG
            </div>
            <div style={{ padding: "4px 6px", borderRadius: 5, background: "rgba(239,68,68,0.06)", color: "#fca5a5", fontWeight: 700 }}>
              Bear: {smcSummary.bearOBs} OB · {smcSummary.bearFVGs} FVG
            </div>
          </div>
          {(pattern?.divergence || pattern?.candle || smcSummary.sweptPools > 0) && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {smcSummary.sweptPools > 0 && (
                <span style={{ fontSize: "0.55rem", fontWeight: 800, padding: "2px 6px", borderRadius: 4, background: "rgba(245,158,11,0.14)", color: "#fbbf24" }}>
                  💧 {smcSummary.sweptPools} Swept Pool
                </span>
              )}
              {pattern?.divergence && (
                <span style={{ fontSize: "0.55rem", fontWeight: 800, padding: "2px 6px", borderRadius: 4, background: "rgba(167,139,250,0.15)", color: "#c4b5fd" }}>
                  ⚡ {pattern.divergence}
                </span>
              )}
              {pattern?.candle && (
                <span style={{ fontSize: "0.55rem", fontWeight: 800, padding: "2px 6px", borderRadius: 4, background: "rgba(56,189,248,0.14)", color: "#7dd3fc" }}>
                  🕯️ {pattern.candle}
                </span>
              )}
            </div>
          )}
        </Section>
      )}

      {/* 5. Kill Zones */}
      <Section title={`Kill Zones (${clock.tzAbbr} Auto-DST)`}>
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          {NY_KILLZONES.map(kz => {
            const isActive = clock.nyHour >= kz.nyStart && clock.nyHour < kz.nyEnd;
            return (
              <div key={kz.name} style={{
                display: "flex", alignItems: "center", justifyContent: "space-between",
                padding: "3px 7px", borderRadius: 6,
                background: isActive ? `${kz.color}14` : "transparent",
                border: isActive ? `1px solid ${kz.color}40` : "1px solid transparent",
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                  <span style={{ color: isActive ? kz.color : "var(--text-muted)", fontWeight: isActive ? 800 : 400, fontSize: "0.66rem" }}>
                    {kz.label}
                  </span>
                  {isActive && (
                    <span style={{
                      background: `${kz.color}25`, color: kz.color,
                      fontSize: "0.52rem", fontWeight: 800, padding: "1px 4px",
                      borderRadius: 8, letterSpacing: "0.06em",
                    }}>LIVE</span>
                  )}
                </div>
                <span style={{ color: "var(--text-muted)", fontSize: "0.56rem", fontFamily: "'JetBrains Mono', monospace" }}>
                  {String(kz.nyStart).padStart(2, "0")}-{String(kz.nyEnd).padStart(2, "0")} {clock.tzAbbr}
                </span>
              </div>
            );
          })}
          {activeKZs.length === 0 && nextKZ && (
            <div style={{ color: "var(--text-muted)", fontSize: "0.6rem", textAlign: "center", marginTop: 2 }}>
              Next: <span style={{ color: nextKZ.color, fontWeight: 700 }}>{nextKZ.label}</span> @ {String(nextKZ.nyStart).padStart(2, "0")}:00 {clock.tzAbbr}
            </div>
          )}
        </div>
      </Section>

      {/* 6. Day-of-Week + ADR */}
      <Section title="Day-of-Week & ADR (14D)">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <span style={{
            color: dowInfo.color, fontWeight: 800, fontSize: "0.68rem",
            background: `${dowInfo.color}15`, border: `1px solid ${dowInfo.color}35`,
            borderRadius: 5, padding: "2px 8px",
          }}>{dowInfo.name} · {dowInfo.bias}</span>
          {adr !== undefined && adr > 0 && (
            <span style={{
              color: adr > 80 ? "#ef4444" : adr > 50 ? "#f59e0b" : "#22c55e",
              fontWeight: 800, fontFamily: "'JetBrains Mono', monospace", fontSize: "0.68rem",
            }}>ADR {adr.toFixed(0)}%</span>
          )}
        </div>
        <div style={{ color: "var(--text-muted)", fontSize: "0.58rem" }}>{dowInfo.note}</div>
      </Section>
    </div>
  );
}
