"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { API_URL } from "@/lib/utils";

// ─────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────
interface SetupData {
  symbol: string;
  timeframe: string;
  signal: "BUY" | "SELL" | "WAIT";
  confidence: "LOW" | "MEDIUM" | "HIGH";
  signal_grade?: "A+" | "A" | "B" | "C" | "WAIT";
  confluence_score: number;
  max_score: number;
  confluence_pct: number;
  recommendation: string;
  session?: string;
  quality_gates?: Record<string, boolean>;
  veto_reasons?: string[];
  entry: number | null;
  entry_low: number | null;
  entry_high: number | null;
  stop_loss: number | null;
  tp1: number | null;
  tp2: number | null;
  tp3: number | null;
  tp_probability?: Record<string, number>;
  risk_reward: number | null;
  risk_per_unit?: number | null;
  invalidation_level?: number | null;
  atr?: number | null;
  htf_biases: Record<string, string>;
  indicators: Record<string, any>;
  smc: Record<string, any>;
  highlights?: Record<string, boolean>;
  win_rate?: Record<string, any>;
  // FIX #4: Sample data flags from backend
  is_sample_data?: boolean;
  sample_data_tfs?: string[];
}

interface ChatMessage { role: "user" | "assistant"; content: string; }
interface Props {
  symbol: string;
  timeframe: string;
  isOpen: boolean;
  onClose: () => void;
  onSetupChange?: (setup: {
    direction: "BUY" | "SELL";
    entry_low: number;
    entry_high: number;
    stop_loss: number;
    take_profit_1?: number;
    take_profit_2?: number;
    take_profit_3?: number;
  } | null) => void;
}
const AI_API_KEY = process.env.NEXT_PUBLIC_API_KEY || "";
function aiAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = { ...(extra || {}) };
  if (AI_API_KEY) h["X-API-Key"] = AI_API_KEY;
  return h;
}
type AIStatus = "idle" | "computing" | "thinking" | "streaming" | "done" | "error" | "cached";

// ─────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────
function fmt(v: number | null | undefined, dec = 4): string {
  if (v == null) return "—";
  return v.toLocaleString("en-US", { maximumFractionDigits: dec, minimumFractionDigits: dec });
}

// ─────────────────────────────────────────────────
// Sub-components
// ─────────────────────────────────────────────────

function GradeTag({ grade }: { grade?: "A+" | "A" | "B" | "C" | "WAIT" | string }) {
  if (!grade) return null;
  const cfg: Record<string, { bg: string; color: string; glow: string }> = {
    "A+":   { bg: "linear-gradient(135deg,#064e3b,#10b981)", color: "#6ee7b7", glow: "rgba(16,185,129,0.4)" },
    "A":    { bg: "linear-gradient(135deg,#1e3a5f,#3b82f6)", color: "#93c5fd", glow: "rgba(59,130,246,0.35)" },
    "B":    { bg: "linear-gradient(135deg,#451a03,#f59e0b)", color: "#fcd34d", glow: "rgba(245,158,11,0.35)" },
    "C":    { bg: "linear-gradient(135deg,#450a0a,#ef4444)", color: "#fca5a5", glow: "rgba(239,68,68,0.3)" },
    "WAIT": { bg: "linear-gradient(135deg,#1e293b,#334155)", color: "#cbd5e1", glow: "rgba(100,116,139,0.25)" },
  };
  const c = cfg[grade] ?? cfg["WAIT"];
  return (
    <div style={{
      background: c.bg, boxShadow: `0 0 10px ${c.glow}`,
      borderRadius: 6, padding: "3px 9px", display: "flex", alignItems: "center", gap: 4,
    }}>
      <span style={{ fontSize: "0.58rem", fontWeight: 700, color: c.color, letterSpacing: "0.04em" }}>GRADE</span>
      <span style={{ fontSize: "0.88rem", fontWeight: 900, color: c.color, fontFamily: "'JetBrains Mono',monospace" }}>{grade}</span>
    </div>
  );
}

function WinRateChip({ winRate }: { winRate?: Record<string, any> }) {
  if (!winRate || winRate.win_rate == null) return null;
  const wr = winRate.win_rate as number;
  const verdict = winRate.verdict as string || "";
  const wins = winRate.wins as number || 0;
  const losses = winRate.losses as number || 0;
  const color = wr >= 55 ? "#4ade80" : wr >= 45 ? "#fbbf24" : "#f87171";
  const bg = wr >= 55 ? "rgba(34,197,94,0.08)" : wr >= 45 ? "rgba(245,158,11,0.08)" : "rgba(239,68,68,0.08)";
  const border = wr >= 55 ? "rgba(34,197,94,0.2)" : wr >= 45 ? "rgba(245,158,11,0.2)" : "rgba(239,68,68,0.2)";
  return (
    <div style={{
      background: bg, border: `1px solid ${border}`, borderRadius: 8,
      padding: "7px 12px", display: "flex", alignItems: "center", justifyContent: "space-between",
      margin: "4px 10px",
    }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <span style={{ fontSize: "0.55rem", fontWeight: 800, color: "var(--text-muted)", letterSpacing: "0.07em", textTransform: "uppercase" }}>Est. Win Rate (Local)</span>
        <span style={{ fontSize: "0.62rem", color: "var(--text-muted)" }}>{wins}W / {losses}L · {verdict}</span>
      </div>
      <span style={{ fontSize: "1.15rem", fontWeight: 900, fontFamily: "'JetBrains Mono',monospace", color }}>{wr}%</span>
    </div>
  );
}

function SignalPill({ signal, pct }: { signal: "BUY" | "SELL" | "WAIT"; pct: number }) {
  const cfg = {
    BUY: { grad: "linear-gradient(135deg,#15803d,#22c55e)", glow: "rgba(34,197,94,0.35)", icon: "↑", label: "LONG" },
    SELL: { grad: "linear-gradient(135deg,#991b1b,#ef4444)", glow: "rgba(239,68,68,0.35)", icon: "↓", label: "SHORT" },
    WAIT: { grad: "linear-gradient(135deg,#92400e,#f59e0b)", glow: "rgba(245,158,11,0.25)", icon: "—", label: "WAIT" },
  };
  const c = cfg[signal];
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
      <div style={{
        background: c.grad, boxShadow: `0 0 20px ${c.glow}`,
        borderRadius: 10, padding: "10px 18px",
        display: "flex", alignItems: "center", gap: 8,
      }}>
        <span style={{ fontSize: "1.4rem", fontWeight: 900, color: "#fff", lineHeight: 1 }}>{c.icon}</span>
        <span style={{ fontSize: "1rem", fontWeight: 900, color: "#fff", letterSpacing: "0.08em" }}>{c.label}</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <span style={{ fontSize: "0.58rem", color: "var(--text-muted)", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em" }}>Confluence</span>
        <span style={{
          fontSize: "1.05rem", fontWeight: 900, fontFamily: "'JetBrains Mono',monospace",
          color: pct >= 60 ? "#4ade80" : pct >= 35 ? "#fbbf24" : "#f87171",
        }}>{pct}%</span>
      </div>
    </div>
  );
}

function PriceRow({ label, value, color, mono = true, bold = false }: { label: string; value: string; color?: string; mono?: boolean; bold?: boolean }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "5px 0", borderBottom: "1px solid rgba(255,255,255,0.04)" }}>
      <span style={{ fontSize: "0.63rem", color: "var(--text-muted)", fontWeight: 600 }}>{label}</span>
      <span style={{
        fontSize: bold ? "0.78rem" : "0.72rem",
        fontWeight: bold ? 900 : 700,
        fontFamily: mono ? "'JetBrains Mono','Fira Code',monospace" : "inherit",
        color: color || "var(--text-primary)",
      }}>{value}</span>
    </div>
  );
}

function GaugeMeter({ value, max, label, color }: { value: number; max: number; label: string; color: string }) {
  const pct = Math.min(100, (value / max) * 100);
  const r = 22;
  const circ = 2 * Math.PI * r;
  const dash = (pct / 100) * circ;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4 }}>
      <svg width="56" height="56" viewBox="0 0 56 56">
        <circle cx="28" cy="28" r={r} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="5" />
        <circle cx="28" cy="28" r={r} fill="none" stroke={color} strokeWidth="5"
          strokeDasharray={`${dash} ${circ - dash}`} strokeLinecap="round"
          transform="rotate(-90 28 28)" style={{ transition: "stroke-dasharray 0.8s ease" }}
        />
        <text x="28" y="32" textAnchor="middle" fill={color} fontSize="10" fontWeight="800" fontFamily="'JetBrains Mono',monospace">{value}</text>
      </svg>
      <span style={{ fontSize: "0.55rem", color: "var(--text-muted)", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em" }}>{label}</span>
    </div>
  );
}

function BiasChip({ tf, bias }: { tf: string; bias: string }) {
  const clr = bias === "BULLISH" ? "#22c55e" : bias === "BEARISH" ? "#ef4444" : "#94a3b8";
  const bg = bias === "BULLISH" ? "rgba(34,197,94,0.1)" : bias === "BEARISH" ? "rgba(239,68,68,0.1)" : "rgba(148,163,184,0.08)";
  return (
    <div style={{
      display: "flex", alignItems: "center", justifyContent: "space-between",
      padding: "4px 8px", borderRadius: 6, background: bg, border: `1px solid ${clr}30`
    }}>
      <span style={{ fontSize: "0.54rem", color: "var(--text-muted)", fontWeight: 800, letterSpacing: "0.04em" }}>{tf.toUpperCase()}</span>
      <span style={{ fontSize: "0.56rem", fontWeight: 900, color: clr }}>
        {bias === "BULLISH" ? "▲ BULL" : bias === "BEARISH" ? "▼ BEAR" : "— SIDE"}
      </span>
    </div>
  );
}

function IndicatorBar({ label, value, min, max, color, displayVal }: {
  label: string; value: number | null; min: number; max: number; color: string; displayVal?: string;
}) {
  const pct = value != null ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100)) : 0;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
      <div style={{ display: "flex", justifyContent: "space-between" }}>
        <span style={{ fontSize: "0.56rem", color: "var(--text-muted)", fontWeight: 700 }}>{label}</span>
        <span style={{ fontSize: "0.6rem", fontWeight: 800, color, fontFamily: "monospace" }}>
          {displayVal ?? (value != null ? value.toFixed(1) : "—")}
        </span>
      </div>
      <div style={{ height: 4, borderRadius: 2, background: "rgba(255,255,255,0.06)", overflow: "hidden" }}>
        <div style={{ width: `${pct}%`, height: "100%", borderRadius: 2, background: color, transition: "width 0.6s ease" }} />
      </div>
    </div>
  );
}

function CheckItem({ label, active }: { label: string; active: boolean }) {
  return (
    <div style={{
      display: "flex", alignItems: "center", gap: 8, padding: "5px 8px",
      borderRadius: 6, background: active ? "rgba(34,197,94,0.04)" : "transparent",
      border: `1px solid ${active ? "rgba(34,197,94,0.12)" : "rgba(255,255,255,0.04)"}`,
      transition: "all 0.2s",
    }}>
      <div style={{
        width: 14, height: 14, borderRadius: "50%", flexShrink: 0,
        background: active ? "rgba(34,197,94,0.15)" : "rgba(255,255,255,0.04)",
        border: `1.5px solid ${active ? "#22c55e" : "rgba(255,255,255,0.1)"}`,
        display: "flex", alignItems: "center", justifyContent: "center",
      }}>
        {active && <svg width="7" height="7" viewBox="0 0 10 10"><path d="M1.5 5.5L4 8l4.5-5.5" stroke="#22c55e" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>}
      </div>
      <span style={{ fontSize: "0.61rem", color: active ? "var(--text-primary)" : "var(--text-muted)", fontWeight: active ? 600 : 400 }}>
        {label.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase())}
      </span>
    </div>
  );
}

// ─────────────────────────────────────────────────
// Rich Inline & Section Markdown Renderer for AI Output
// ─────────────────────────────────────────────────
function renderInlineRich(line: string) {
  // Split by **bold** segments
  const parts = line.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      const inner = part.slice(2, -2);
      const upper = inner.trim().toUpperCase();
      if (upper === "BUY" || upper === "LONG" || upper === "STRONG_BUY") {
        return (
          <span key={i} style={{
            padding: "1px 6px", borderRadius: 4, fontSize: "0.66rem", fontWeight: 900,
            background: "rgba(34,197,94,0.16)", color: "#4ade80", border: "1px solid rgba(34,197,94,0.35)",
            margin: "0 2px", fontFamily: "'JetBrains Mono', monospace"
          }}>{inner}</span>
        );
      }
      if (upper === "SELL" || upper === "SHORT" || upper === "STRONG_SELL") {
        return (
          <span key={i} style={{
            padding: "1px 6px", borderRadius: 4, fontSize: "0.66rem", fontWeight: 900,
            background: "rgba(239,68,68,0.16)", color: "#f87171", border: "1px solid rgba(239,68,68,0.35)",
            margin: "0 2px", fontFamily: "'JetBrains Mono', monospace"
          }}>{inner}</span>
        );
      }
      if (upper === "WAIT" || upper === "NEUTRAL") {
        return (
          <span key={i} style={{
            padding: "1px 6px", borderRadius: 4, fontSize: "0.66rem", fontWeight: 900,
            background: "rgba(245,158,11,0.16)", color: "#fbbf24", border: "1px solid rgba(245,158,11,0.35)",
            margin: "0 2px", fontFamily: "'JetBrains Mono', monospace"
          }}>{inner}</span>
        );
      }
      return <strong key={i} style={{ color: "#f8fafc", fontWeight: 800 }}>{inner}</strong>;
    }
    return <span key={i}>{part}</span>;
  });
}

function FormattedBlock({ content, accent }: { content: string; accent: string }) {
  const lines = content.split("\n").map(l => l.trim()).filter(Boolean);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {lines.map((line, i) => {
        const isBullet = /^[-•*]\s+/.test(line);
        const numMatch = line.match(/^(\d+)\.\s+(.*)/);
        if (isBullet) {
          const clean = line.replace(/^[-•*]\s+/, "");
          return (
            <div key={i} style={{
              display: "flex", alignItems: "flex-start", gap: 8,
              padding: "5px 8px", borderRadius: 7,
              background: "rgba(255,255,255,0.025)", border: "1px solid rgba(255,255,255,0.04)"
            }}>
              <span style={{
                width: 6, height: 6, borderRadius: "50%", background: accent,
                marginTop: 6, flexShrink: 0, boxShadow: `0 0 6px ${accent}80`
              }} />
              <div style={{ fontSize: "0.73rem", color: "#cbd5e1", lineHeight: 1.65, flex: 1 }}>
                {renderInlineRich(clean)}
              </div>
            </div>
          );
        }
        if (numMatch) {
          return (
            <div key={i} style={{
              display: "flex", alignItems: "flex-start", gap: 8,
              padding: "5px 8px", borderRadius: 7,
              background: "rgba(255,255,255,0.025)", border: "1px solid rgba(255,255,255,0.04)"
            }}>
              <span style={{
                fontSize: "0.6rem", fontWeight: 900, color: accent,
                background: `${accent}18`, border: `1px solid ${accent}40`,
                borderRadius: 4, padding: "1px 5px", fontFamily: "'JetBrains Mono', monospace",
                marginTop: 2, flexShrink: 0
              }}>{numMatch[1]}</span>
              <div style={{ fontSize: "0.73rem", color: "#cbd5e1", lineHeight: 1.65, flex: 1 }}>
                {renderInlineRich(numMatch[2])}
              </div>
            </div>
          );
        }
        return (
          <p key={i} style={{ margin: 0, fontSize: "0.74rem", color: "#cbd5e1", lineHeight: 1.72 }}>
            {renderInlineRich(line)}
          </p>
        );
      })}
    </div>
  );
}

function ParsedAnalysis({ text, isStreaming = false }: { text: string; isStreaming?: boolean }) {
  const [copied, setCopied] = useState(false);
  if (!text) return null;

  const sectionColors: Record<string, { color: string; badge: string }> = {
    "Struktur": { color: "#38bdf8", badge: "STRUKTUR & VP" },
    "Pembacaan": { color: "#38bdf8", badge: "STRUKTUR" },
    "Narasi": { color: "#38bdf8", badge: "NARASI" },
    "Konfluensi": { color: "#a78bfa", badge: "FIB & SMC" },
    "Justifikasi": { color: "#a78bfa", badge: "KONFLUENSI" },
    "Rencana": { color: "#34d399", badge: "TRADE PLAN" },
    "Setup": { color: "#34d399", badge: "EKSEKUSI" },
    "Skenario Gagal": { color: "#f87171", badge: "INVALIDASI" },
    "Invalidasi": { color: "#f87171", badge: "RISIKO" },
    "Devil": { color: "#fb923c", badge: "DEVIL'S ADVOCATE" },
    "Self-Critique": { color: "#fb923c", badge: "KRITIK" },
    "Risiko": { color: "#f87171", badge: "RISIKO" },
    "Kesimpulan": { color: "#4ade80", badge: "VERDICT" },
    "Timing": { color: "#94a3b8", badge: "TIMING" },
  };

  const sections = text.split(/(?=### \d\.)/g);

  const handleCopy = () => {
    navigator.clipboard?.writeText(text.replace(/\*\*/g, ""));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 11 }}>
      {/* Top Action Bar for Report */}
      <div style={{
        display: "flex", justifyContent: "space-between", alignItems: "center",
        padding: "6px 10px", borderRadius: 8,
        background: "rgba(56,189,248,0.06)", border: "1px solid rgba(56,189,248,0.18)"
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: "0.72rem" }}>📑</span>
          <span style={{ fontSize: "0.62rem", fontWeight: 800, color: "#38bdf8", letterSpacing: "0.04em" }}>
            LAPORAN KUANTITATIF &amp; SMC
          </span>
          {isStreaming && (
            <span style={{
              fontSize: "0.55rem", fontWeight: 800, padding: "1px 6px", borderRadius: 4,
              background: "rgba(167,139,250,0.2)", color: "#c4b5fd"
            }}>LIVE STREAMING…</span>
          )}
        </div>
        <button
          onClick={handleCopy}
          style={{
            background: copied ? "rgba(34,197,94,0.18)" : "rgba(255,255,255,0.06)",
            border: `1px solid ${copied ? "rgba(34,197,94,0.4)" : "rgba(255,255,255,0.12)"}`,
            color: copied ? "#4ade80" : "#cbd5e1",
            borderRadius: 6, padding: "3px 8px", fontSize: "0.58rem", fontWeight: 700, cursor: "pointer",
            transition: "all 0.15s"
          }}
        >
          {copied ? "✓ Tersalin" : "📋 Salin"}
        </button>
      </div>

      {sections.map((sec, idx) => {
        const titleMatch = sec.match(/### (\d+)\.\s*(.*)/);
        const secNum = titleMatch ? titleMatch[1] : "";
        const rawTitle = titleMatch ? titleMatch[2].trim() : "";
        const content = sec.replace(/### \d+\.\s*.*\n?/, "").trim();
        const isLast = idx === sections.length - 1;

        const accentKey = Object.keys(sectionColors).find(k => rawTitle.includes(k));
        const meta = accentKey ? sectionColors[accentKey] : { color: "#94a3b8", badge: "ANALISIS" };
        const accent = meta.color;

        if (!rawTitle) {
          return content ? (
            <div key={idx} style={{
              padding: "10px 12px", borderRadius: 10,
              background: "rgba(255,255,255,0.02)", border: "1px solid rgba(255,255,255,0.06)"
            }}>
              <FormattedBlock content={content} accent="#38bdf8" />
            </div>
          ) : null;
        }

        const isRisk = rawTitle.includes("Self-Critique") || rawTitle.includes("Risiko") || rawTitle.includes("Skenario Gagal") || rawTitle.includes("Invalidasi") || rawTitle.includes("Devil");
        const isSummary = rawTitle.includes("Kesimpulan");

        if (isSummary) {
          return (
            <div key={idx} style={{
              background: "linear-gradient(135deg, rgba(16,185,129,0.12), rgba(6,78,59,0.25))",
              border: "1px solid rgba(52,211,153,0.35)",
              boxShadow: "0 4px 20px rgba(16,185,129,0.1)",
              borderRadius: 12, padding: "13px 15px",
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <span style={{
                    fontSize: "0.58rem", fontWeight: 900, padding: "2px 6px", borderRadius: 4,
                    background: "rgba(52,211,153,0.2)", color: "#6ee7b7", fontFamily: "'JetBrains Mono', monospace"
                  }}>0{secNum}</span>
                  <span style={{ fontSize: "0.68rem", fontWeight: 900, color: "#4ade80", letterSpacing: "0.04em", textTransform: "uppercase" }}>
                    {rawTitle}
                  </span>
                </div>
                <span style={{
                  fontSize: "0.52rem", fontWeight: 800, padding: "2px 6px", borderRadius: 4,
                  background: "rgba(52,211,153,0.15)", color: "#34d399", border: "1px solid rgba(52,211,153,0.3)"
                }}>{meta.badge}</span>
              </div>
              <FormattedBlock content={content} accent="#4ade80" />
              {isStreaming && isLast && <span id="ai-cursor">▌</span>}
            </div>
          );
        }

        return (
          <div key={idx} style={{
            background: isRisk
              ? "linear-gradient(145deg, rgba(239,68,68,0.06), rgba(15,23,42,0.6))"
              : "linear-gradient(145deg, rgba(30,41,59,0.45), rgba(15,23,42,0.65))",
            border: `1px solid ${isRisk ? "rgba(239,68,68,0.22)" : "rgba(255,255,255,0.07)"}`,
            borderLeft: `3.5px solid ${accent}`,
            borderRadius: 11, padding: "11px 13px",
          }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span style={{
                  fontSize: "0.56rem", fontWeight: 900, padding: "1px 5px", borderRadius: 4,
                  background: `${accent}18`, color: accent, border: `1px solid ${accent}35`,
                  fontFamily: "'JetBrains Mono', monospace"
                }}>0{secNum}</span>
                <span style={{ fontSize: "0.67rem", fontWeight: 800, color: accent, letterSpacing: "0.03em", textTransform: "uppercase" }}>
                  {rawTitle}
                </span>
              </div>
              <span style={{
                fontSize: "0.5rem", fontWeight: 800, padding: "1px 6px", borderRadius: 4,
                background: `${accent}12`, color: accent, letterSpacing: "0.04em"
              }}>{meta.badge}</span>
            </div>
            <FormattedBlock content={content} accent={accent} />
            {isStreaming && isLast && <span id="ai-cursor">▌</span>}
          </div>
        );
      })}
    </div>
  );
}

// ─────────────────────────────────────────────────
// Main Component
// ─────────────────────────────────────────────────
export default function AIAnalysisPanel({ symbol, timeframe, isOpen, onClose, onSetupChange }: Props) {
  const onSetupChangeRef = useRef(onSetupChange);
  onSetupChangeRef.current = onSetupChange;
  const [status, setStatus] = useState<AIStatus>("idle");
  const [answer, setAnswer] = useState("");
  const [reasoning, setReasoning] = useState("");  // AI thinking tokens
  const [context, setContext] = useState<any>(null);
  const [alertEnabled, setAlertEnabled] = useState(false);
  const alertEnabledRef = useRef(false);
  const [setup, setSetup] = useState<SetupData | null>(null);
  const [whaleIntel, setWhaleIntel] = useState<any>(null);
  const [whaleLoading, setWhaleLoading] = useState(false);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<"setup" | "macro" | "score" | "analysis">("setup");
  const [analysisNewContent, setAnalysisNewContent] = useState(false); // dot notif

  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [isChatting, setIsChatting] = useState(false);
  const [showThinking, setShowThinking] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [accountSize, setAccountSize] = useState<number>(1000);
  const [riskPct, setRiskPct] = useState<number>(1);

  // DeepSeek-R1 API Key management state
  const [dsKeyInput, setDsKeyInput] = useState("");
  const [dsKeyConfigured, setDsKeyConfigured] = useState<boolean>(true);
  const [dsMaskedKey, setDsMaskedKey] = useState<string>("");
  const [showKeyModal, setShowKeyModal] = useState<boolean>(false);
  const [savingKey, setSavingKey] = useState<boolean>(false);
  const [keyStatusMsg, setKeyStatusMsg] = useState<string>("");
  const dsKeyRef = useRef<string>("");

  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const streamDoneRef = useRef<boolean>(false);

  const cancelStream = useCallback(() => {
    if (abortRef.current) { abortRef.current.abort(); abortRef.current = null; }
  }, []);

  const startAnalysis = useCallback((sym: string, tf: string, force: boolean = false) => {
    cancelStream();
    streamDoneRef.current = false;
    setStatus("computing");
    setAnswer(""); setError(""); setSetup(null); setContext(null);
    onSetupChangeRef.current?.(null);
    setReasoning(""); setAnalysisNewContent(false);
    setChatHistory([]); setChatInput(""); setIsChatting(false);

    const controller = new AbortController();
    abortRef.current = controller;

    // Stream SSE via fetch + X-DeepSeek-Key header (NEVER exposes API key in URL query params!)
    const runStream = async () => {
      const savedKey = dsKeyRef.current || (typeof window !== "undefined" ? localStorage.getItem("deepseek_api_key") || "" : "");
      const headers: Record<string, string> = { Accept: "text/event-stream" };
      if (savedKey) headers["X-DeepSeek-Key"] = savedKey;
      const url = `${API_URL}/api/v1/ai/analyze?symbol=${encodeURIComponent(sym)}&timeframe=${encodeURIComponent(tf)}${force ? "&force=true" : ""}`;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (controller.signal.aborted) return;
        try {
          const resp = await fetch(url, { headers, signal: controller.signal });
          if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);

          const reader = resp.body.getReader();
          const dec = new TextDecoder();
          let buf = "";

          const dispatchEvent = (evtType: string, rawData: string) => {
            const unescaped = rawData.replace(/\\n/g, "\n");
            if (evtType === "status") {
              if (rawData === "computing_indicators") setStatus("computing");
              else if (rawData === "ai_thinking") setStatus("thinking");
              else if (rawData === "cache_hit") setStatus("cached");
            } else if (evtType === "context") {
              try { setContext(JSON.parse(unescaped)); } catch {}
            } else if (evtType === "setup_data") {
              try {
                const data = JSON.parse(unescaped);
                setSetup(data);
                if (
                  !data.is_sample_data &&
                  (data.signal === "BUY" || data.signal === "SELL") &&
                  typeof data.entry_low === "number" &&
                  typeof data.stop_loss === "number"
                ) {
                  onSetupChangeRef.current?.({
                    direction: data.signal,
                    entry_low: data.entry_low,
                    entry_high: typeof data.entry_high === "number" ? data.entry_high : data.entry_low,
                    stop_loss: data.stop_loss,
                    take_profit_1: typeof data.tp1 === "number" ? data.tp1 : undefined,
                    take_profit_2: typeof data.tp2 === "number" ? data.tp2 : undefined,
                    take_profit_3: typeof data.tp3 === "number" ? data.tp3 : undefined,
                  });
                } else {
                  onSetupChangeRef.current?.(null);
                }
                if (alertEnabledRef.current && (data.signal_grade === "A+" || data.signal_grade === "A")) {
                  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
                    new Notification(`AI Signal: ${data.symbol} - Grade ${data.signal_grade}`, {
                      body: `${data.signal} | Score: ${data.confluence_pct}%\nEntry: ${fmt(data.entry_low)} - ${fmt(data.entry_high)}\nSL: ${fmt(data.stop_loss)}`,
                    });
                  }
                }
              } catch {}
            } else if (evtType === "analyzed_at") {
              try {
                const d = JSON.parse(unescaped);
                if (d.ts) setContext((prev: any) => ({ ...prev, analyzed_at: d.ts }));
              } catch {}
            } else if (evtType === "reasoning") {
              setReasoning(prev => prev + unescaped);
            } else if (evtType === "token") {
              setStatus("streaming");
              setAnswer(prev => prev + unescaped);
            } else if (evtType === "done") {
              streamDoneRef.current = true;
              setStatus("done");
              setAnalysisNewContent(true);
            } else if (evtType === "error") {
              if (unescaped.includes("DEEPSEEK_KEY_MISSING")) {
                setDsKeyConfigured(false);
                setShowKeyModal(true);
                setError(unescaped.replace("DEEPSEEK_KEY_MISSING: ", ""));
              } else {
                setError(unescaped || "Connection error");
              }
              setStatus("error");
            }
          };

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const blocks = buf.split("\n\n");
            buf = blocks.pop() || "";
            for (const block of blocks) {
              let evtType = "message";
              let dataStr = "";
              for (const line of block.split("\n")) {
                if (line.startsWith("event:")) evtType = line.slice(6).trim();
                else if (line.startsWith("data:")) dataStr += (dataStr ? "\n" : "") + line.slice(5).trimStart();
              }
              if (dataStr) dispatchEvent(evtType, dataStr);
            }
          }
          if (!streamDoneRef.current && !controller.signal.aborted) {
            streamDoneRef.current = true;
            setStatus("done");
          }
          return;
        } catch (err: any) {
          if (controller.signal.aborted) return;
          if (attempt < 2) {
            await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
            continue;
          }
          setError(err?.message || "Stream disconnected");
          setStatus("error");
        }
      }
    };

    runStream();
  }, [cancelStream]);

  const submitChat = useCallback(async (overrideQuestion?: string) => {
    const rawMsg = typeof overrideQuestion === "string" ? overrideQuestion : chatInput;
    if (!rawMsg.trim() || isChatting) return;
    const msg = rawMsg.trim();
    setChatInput(""); setIsChatting(true);
    setChatHistory(prev => [...prev, { role: "user", content: msg }]);
    try {
      const savedKey = dsKeyRef.current || (typeof window !== "undefined" ? localStorage.getItem("deepseek_api_key") || "" : "");
      const resp = await fetch(`${API_URL}/api/v1/ai/chat`, {
        method: "POST",
        headers: aiAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          symbol,
          timeframe,
          question: msg,
          history: chatHistory.slice(-10),
          market_context: context,
          api_key: savedKey || undefined,
        }),
      });
      if (!resp.body) throw new Error("No body");
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let ai = "";
      setChatHistory(prev => [...prev, { role: "assistant", content: "" }]);
      let sseBuffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += dec.decode(value, { stream: true });
        // SSE events are separated by double newlines
        const events = sseBuffer.split("\n\n");
        sseBuffer = events.pop() || ""; // keep incomplete last chunk
        for (const evt of events) {
          const lines = evt.split("\n");
          let eventType = "";
          let data = "";
          for (const line of lines) {
            if (line.startsWith("event: ")) eventType = line.slice(7).trim();
            else if (line.startsWith("data: ")) data += line.slice(6);
          }
          if (eventType === "done" || eventType === "status") continue;
          if (data) {
            ai += data.replace(/\\n/g, "\n");
            setChatHistory(prev => { const n = [...prev]; n[n.length - 1].content = ai; return n; });
          }
        }
      }
    } catch (e) {
      setChatHistory(prev => [...prev, { role: "assistant", content: "⚠️ Maaf, server error." }]);
    } finally { setIsChatting(false); }
  }, [chatInput, isChatting, symbol, timeframe, chatHistory, context]);

  // Load stored DeepSeek key & check backend status on open
  useEffect(() => {
    if (!isOpen) return;
    const localKey = typeof window !== "undefined" ? localStorage.getItem("deepseek_api_key") || "" : "";
    if (localKey) {
      dsKeyRef.current = localKey;
      setDsKeyConfigured(true);
      setDsMaskedKey(`${localKey.slice(0, 5)}••••${localKey.slice(-4)}`);
    }
    fetch(`${API_URL}/api/v1/ai/deepseek-status`)
      .then(r => r.json())
      .then(d => {
        if (d.configured) {
          setDsKeyConfigured(true);
          if (d.masked_key) setDsMaskedKey(d.masked_key);
        } else if (!localKey) {
          setDsKeyConfigured(false);
          setShowKeyModal(true);
        }
      })
      .catch(() => {});
  }, [isOpen]);

  const handleSaveDeepSeekKey = useCallback(async () => {
    const trimmed = dsKeyInput.trim();
    if (!trimmed || trimmed.length < 10) {
      setKeyStatusMsg("⚠️ Masukkan DeepSeek API Key yang valid (contoh: sk-...)");
      return;
    }
    setSavingKey(true);
    setKeyStatusMsg("");
    try {
      if (typeof window !== "undefined") {
        localStorage.setItem("deepseek_api_key", trimmed);
      }
      dsKeyRef.current = trimmed;
      const res = await fetch(`${API_URL}/api/v1/ai/deepseek-key`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      setDsKeyConfigured(true);
      setDsMaskedKey(data.masked_key || `${trimmed.slice(0, 5)}••••${trimmed.slice(-4)}`);
      setDsKeyInput("");
      setShowKeyModal(false);
      setKeyStatusMsg("✅ DeepSeek API Key tersimpan!");
      startAnalysis(symbol, timeframe, true);
    } catch (err) {
      setDsKeyConfigured(true);
      setShowKeyModal(false);
      startAnalysis(symbol, timeframe, true);
    } finally {
      setSavingKey(false);
    }
  }, [dsKeyInput, startAnalysis, symbol, timeframe]);

  useEffect(() => {
    if (!isOpen) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => startAnalysis(symbol, timeframe), 800);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, timeframe, isOpen]);

  // ── Whale Intel: fetch independently from SSE pipeline ──
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const fetchWhale = async () => {
      setWhaleLoading(true);
      try {
        const r = await fetch(`${API_URL}/api/v1/orderflow/whale-intel/${symbol}`);
        if (!cancelled && r.ok) {
          const data = await r.json();
          setWhaleIntel(data);
        }
      } catch (_) {} finally {
        if (!cancelled) setWhaleLoading(false);
      }
    };
    fetchWhale();
    const interval = setInterval(fetchWhale, 60_000); // refresh every 60s
    return () => { cancelled = true; clearInterval(interval); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, isOpen]);

  useEffect(() => { if (!isOpen) cancelStream(); }, [isOpen, cancelStream]);
  useEffect(() => { if (answerRef.current && tab === "analysis") answerRef.current.scrollTop = answerRef.current.scrollHeight; }, [answer, tab]);
  useEffect(() => { if (chatEndRef.current && tab === "analysis") chatEndRef.current.scrollIntoView({ behavior: "smooth" }); }, [chatHistory, isChatting, tab]);

  if (!isOpen) return null;

  const isPulsing = status === "computing" || status === "thinking" || status === "streaming";
  const htfCtx = context?.htf_biases || setup?.htf_biases || {};
  const ind = setup?.indicators || context?.indicators || {};
  const smc = setup?.smc || context?.smc || {};
  const macro = context?.macro || {};
  const news = context?.news || {};
  const orderFlow = context?.order_flow || {};
  const highlights = setup?.highlights || {};
  const score = setup?.confluence_score ?? 0;
  const maxScore = setup?.max_score ?? 33;
  const pct = setup?.confluence_pct ?? 0;
  // FIX #4: Detect sample/fake data from backend flag
  const isSampleData = !!(setup?.is_sample_data || context?.is_sample_data);
  const sampleDataTfs: string[] = setup?.sample_data_tfs || context?.sample_data_tfs || [];

  const statusLabel: Record<AIStatus, string> = {
    idle: "DeepSeek-R1 Ready", computing: "Computing quant pipeline…", thinking: "DeepSeek-R1 thinking (CoT)…",
    streaming: "DeepSeek-R1 streaming…", done: "DeepSeek-R1 Complete", error: "Error", cached: "Cached (DeepSeek-R1)",
  };

  const rsiVal = ind.rsi;
  const rsiClr = rsiVal == null ? "#60a5fa" : rsiVal > 70 ? "#ef4444" : rsiVal < 30 ? "#22c55e" : "#60a5fa";
  const adxVal = ind.adx;
  const stochK = ind.stoch_k;
  const stochClr = stochK == null ? "#a78bfa" : stochK > 80 ? "#ef4444" : stochK < 20 ? "#22c55e" : "#a78bfa";

  return (
    <div id="ai-panel" className="glass-card" style={{ width: isExpanded ? 520 : 390, transition: "width 0.25s cubic-bezier(0.22, 1, 0.36, 1)" }}>
      {/* ── Header ── */}
      <div id="ai-panel-header">
        <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
          <div id={isPulsing ? "ai-icon-pulse" : "ai-icon"} style={{
            width: 26, height: 26, borderRadius: 7,
            background: "linear-gradient(135deg, rgba(56,189,248,0.2), rgba(139,92,246,0.2))",
            border: "1px solid rgba(56,189,248,0.35)",
            display: "flex", alignItems: "center", justifyContent: "center", color: "#38bdf8", flexShrink: 0
          }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="3" fill="currentColor" />
              <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span id="ai-panel-title">DeepSeek R1</span>
              <span id="ai-symbol-badge">{symbol.replace("USDT", "")} · {timeframe.toUpperCase()}</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: "0.52rem", color: "#38bdf8", fontWeight: 700 }}>Quant &amp; ICT Copilot</span>
              {setup?.session && (
                <span className="ai-session-tag">{setup.session.split("/")[0]}</span>
              )}
              {context?.analyzed_at && (
                <span style={{ fontSize: "0.52rem", color: "var(--text-muted)" }}>
                  · {(() => {
                    const diff = Math.floor(Date.now() / 1000) - context.analyzed_at;
                    if (diff < 60) return "Baru saja";
                    const m = Math.floor(diff / 60);
                    return `${m}m lalu`;
                  })()}
                </span>
              )}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 4, alignItems: "center", flexShrink: 0 }}>
          <button
            onClick={() => setIsExpanded(v => !v)}
            className="ai-icon-btn"
            title={isExpanded ? "Perkecil panel (Compact)" : "Lebarkan panel baca (Wide Mode)"}
            style={{ color: isExpanded ? "#38bdf8" : "var(--text-muted)" }}
          >
            {isExpanded ? "⇥" : "⇤"}
          </button>
          <button 
            onClick={() => {
              if (!alertEnabled) {
                if ("Notification" in window) {
                  Notification.requestPermission().then(perm => {
                    if (perm === "granted") {
                      setAlertEnabled(true);
                      alertEnabledRef.current = true;
                    }
                  });
                }
              } else {
                setAlertEnabled(false);
                alertEnabledRef.current = false;
              }
            }} 
            className="ai-icon-btn" 
            title={alertEnabled ? "Browser alerts enabled (A+/A signals)" : "Enable browser alerts"}
            style={{ color: alertEnabled ? "#fbbf24" : "var(--text-muted)", opacity: 1 }}
          >
            {alertEnabled ? (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
                <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
              </svg>
            )}
          </button>
          <button
            onClick={() => setShowKeyModal(v => !v)}
            className="ai-icon-btn"
            title={dsKeyConfigured ? `DeepSeek API Key aktif (${dsMaskedKey || "Configured"}) — Klik untuk ubah` : "Masukkan DeepSeek API Key"}
            style={{
              color: dsKeyConfigured ? "#38bdf8" : "#fbbf24",
              borderColor: dsKeyConfigured ? "rgba(56,189,248,0.35)" : "rgba(251,191,36,0.5)",
              background: dsKeyConfigured ? "rgba(56,189,248,0.12)" : "rgba(251,191,36,0.15)",
            }}
          >
            🔑
          </button>
          <button onClick={() => {
            // FIX #5: Clear backend cache for this symbol before force refresh
            fetch(`${API_URL}/api/v1/ai/cache?symbol=${symbol}&timeframe=${timeframe}`, { method: 'DELETE', headers: aiAuthHeaders() }).catch(() => {});
            startAnalysis(symbol, timeframe, true);
          }} className="ai-icon-btn" disabled={isPulsing} title="Re-analyze (clear cache + force refresh)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              <path d="M3 3v5h5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
          <button onClick={onClose} className="ai-close-btn">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
              <path d="M18 6L6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>

      {/* ── DeepSeek API Key Drawer ── */}
      {showKeyModal && (
        <div style={{
          padding: "10px 12px",
          background: "linear-gradient(135deg, rgba(15,23,42,0.96), rgba(30,41,59,0.92))",
          borderBottom: "1px solid rgba(56,189,248,0.3)",
          display: "flex",
          flexDirection: "column",
          gap: 7,
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: "0.65rem", fontWeight: 800, color: "#38bdf8", letterSpacing: "0.04em" }}>
              🔑 KONFIGURASI DEEPSEEK-R1 API KEY
            </span>
            {dsMaskedKey && (
              <span style={{ fontSize: "0.58rem", color: "#4ade80", fontFamily: "monospace", fontWeight: 700 }}>
                Aktif: {dsMaskedKey}
              </span>
            )}
          </div>
          <div style={{ fontSize: "0.6rem", color: "var(--text-muted)", lineHeight: 1.4 }}>
            Masukkan API Key dari <strong style={{ color: "#e2e8f0" }}>platform.deepseek.com</strong>. Key akan disimpan otomatis di browser &amp; server (`.env`).
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              type="password"
              placeholder="sk-..."
              value={dsKeyInput}
              onChange={e => setDsKeyInput(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") handleSaveDeepSeekKey(); }}
              style={{
                flex: 1, padding: "6px 10px", borderRadius: 6,
                background: "rgba(0,0,0,0.35)", border: "1px solid rgba(56,189,248,0.35)",
                color: "#f8fafc", fontSize: "0.68rem", fontFamily: "monospace", outline: "none",
              }}
            />
            <button
              onClick={handleSaveDeepSeekKey}
              disabled={savingKey}
              style={{
                padding: "6px 12px", borderRadius: 6, cursor: savingKey ? "not-allowed" : "pointer",
                background: "linear-gradient(135deg, #0284c7, #4f46e5)",
                border: "none", color: "#fff", fontSize: "0.65rem", fontWeight: 800,
              }}
            >
              {savingKey ? "Menyimpan…" : "Simpan"}
            </button>
          </div>
          {keyStatusMsg && (
            <div style={{ fontSize: "0.6rem", color: keyStatusMsg.startsWith("⚠️") ? "#f87171" : "#4ade80", fontWeight: 700 }}>
              {keyStatusMsg}
            </div>
          )}
        </div>
      )}

      {/* ── Status bar ── */}
      <div id="ai-status-bar">
        <div id="ai-status-dot" className={isPulsing ? "dot-pulse" : status === "done" ? "dot-green" : status === "error" ? "dot-red" : "dot-idle"} />
        <span id="ai-status-text">{statusLabel[status]}</span>
        {setup && (
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
            <div style={{ width: 60, height: 4, borderRadius: 2, background: "rgba(255,255,255,0.08)", overflow: "hidden" }}>
              <div style={{
                width: `${pct}%`, height: "100%", borderRadius: 2, transition: "width 1s ease",
                background: pct >= 60 ? "#22c55e" : pct >= 35 ? "#f59e0b" : "#ef4444",
              }} />
            </div>
            {/* FIX #3c: display confluence as % — consistent with all other score displays */}
            <span style={{ fontSize: "0.58rem", fontWeight: 700, color: pct >= 60 ? "#4ade80" : pct >= 35 ? "#fbbf24" : "#f87171" }}>
              {pct}%
            </span>
          </div>
        )}
      </div>

      {/* ── HTF Bias Row ── */}
      {Object.keys(htfCtx).length > 0 && (
        <div id="ai-htf-row">
          {Object.entries(htfCtx).map(([tf, bias]) => (
            <BiasChip key={tf} tf={tf} bias={bias as string} />
          ))}
        </div>
      )}

      {/* ── Sample Data Warning Banner (FIX #4) ── */}
      {isSampleData && (
        <div style={{
          margin: "6px 10px", padding: "8px 12px", borderRadius: 8,
          background: "linear-gradient(135deg, rgba(239,68,68,0.15), rgba(220,38,38,0.08))",
          border: "1px solid rgba(239,68,68,0.45)",
          display: "flex", alignItems: "flex-start", gap: 8,
        }}>
          <span style={{ fontSize: "1rem", flexShrink: 0 }}>⚠️</span>
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ fontSize: "0.63rem", fontWeight: 800, color: "#f87171", letterSpacing: "0.04em" }}>
              DATA TIDAK REAL — SAMPLE/FAKE DATA
            </span>
            <span style={{ fontSize: "0.58rem", color: "#fca5a5", lineHeight: 1.5 }}>
              API exchange gagal. Data yang digunakan adalah data simulasi acak.
              {sampleDataTfs.length > 0 && ` TF: ${sampleDataTfs.join(", ")}.`}
              {" "}Jangan gunakan sinyal ini untuk trading nyata.
            </span>
          </div>
        </div>
      )}

      {/* ── Error ── */}
      {status === "error" && (
        <div id="ai-error-box">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="10" stroke="#f87171" strokeWidth="2" />
            <path d="M12 8v4M12 16h.01" stroke="#f87171" strokeWidth="2" strokeLinecap="round" />
          </svg>
          <span>{error}</span>
        </div>
      )}

      {/* ── Tabs ── */}
      {(setup || answer) && (
        <div id="ai-tabs">
          {(["setup", "score", "macro", "analysis"] as const).map(t => {
            const icons = { setup: "⚡", score: "◎", macro: "🌐", analysis: "🧠" };
            const labels = { setup: "Setup", score: "Score", macro: "Macro", analysis: "Analisis" };
            const isAnalysis = t === "analysis";
            return (
              <button
                key={t}
                className={`ai-tab${tab === t ? " ai-tab-active" : ""}`}
                onClick={() => { setTab(t); if (isAnalysis) setAnalysisNewContent(false); }}
                style={{ position: "relative" }}
              >
                <span className="tab-icon">{icons[t]}</span>
                <span>{labels[t]}</span>
                {/* Notification dot when analysis has new content */}
                {isAnalysis && analysisNewContent && tab !== "analysis" && (
                  <span style={{
                    position: "absolute", top: 4, right: 4,
                    width: 6, height: 6, borderRadius: "50%",
                    background: "#a78bfa", boxShadow: "0 0 6px #a78bfa",
                    animation: "dotPulse 1.2s ease-in-out infinite",
                  }} />
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* ═══════════════════════════════════
           TAB: SETUP
      ═══════════════════════════════════ */}
      {tab === "setup" && (
        <div id="ai-setup-tab">
          {setup ? (
            <>
              {/* Signal Hero */}
              <div id="ai-signal-hero">
                <SignalPill signal={setup.signal} pct={pct} />
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
                  {/* Grade Badge */}
                  {setup.signal_grade && <GradeTag grade={setup.signal_grade} />}
                  {/* Risk Reward */}
                  {setup.signal !== "WAIT" && setup.risk_reward && (
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
                      <span style={{ fontSize: "0.55rem", color: "var(--text-muted)", fontWeight: 700, letterSpacing: "0.05em" }}>RISK REWARD</span>
                      <span style={{
                        fontSize: "1.1rem", fontWeight: 900, fontFamily: "monospace",
                        color: setup.risk_reward >= 2 ? "#4ade80" : setup.risk_reward >= 1.5 ? "#fbbf24" : "#f87171",
                      }}>1:{setup.risk_reward.toFixed(1)}</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Quality Gates / Risk Veto Strip */}
              {((setup.veto_reasons && setup.veto_reasons.length > 0) || (setup.quality_gates && Object.keys(setup.quality_gates).length > 0)) && (
                <div style={{
                  margin: "6px 10px",
                  padding: "8px 10px",
                  borderRadius: 8,
                  background: setup.veto_reasons && setup.veto_reasons.length > 0 ? "rgba(245,158,11,0.08)" : "rgba(16,185,129,0.07)",
                  border: `1px solid ${setup.veto_reasons && setup.veto_reasons.length > 0 ? "rgba(245,158,11,0.3)" : "rgba(16,185,129,0.25)"}`,
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}>
                  <div style={{ fontSize: "0.56rem", fontWeight: 800, color: setup.veto_reasons && setup.veto_reasons.length > 0 ? "#fbbf24" : "#34d399", letterSpacing: "0.05em", textTransform: "uppercase" }}>
                    {setup.veto_reasons && setup.veto_reasons.length > 0
                      ? `🛡️ Risk Gate Warnings (${setup.veto_reasons.length})`
                      : "🛡️ All Hard Risk Gates Passed"}
                  </div>
                  {setup.veto_reasons && setup.veto_reasons.map((reason, idx) => (
                    <div key={idx} style={{ fontSize: "0.6rem", color: "#fde68a", lineHeight: 1.35 }}>• {reason}</div>
                  ))}
                </div>
              )}

              {/* Gauges Row — always shown (including WAIT) with real ADX + Stoch RSI data */}
              <div id="ai-gauges-row">
                <GaugeMeter value={Math.round(pct)} max={100} label="Confluence" color={pct >= 60 ? "#22c55e" : pct >= 35 ? "#f59e0b" : "#ef4444"} />
                <GaugeMeter value={rsiVal ? Math.round(rsiVal) : 0} max={100} label="RSI" color={rsiClr} />
                <GaugeMeter value={adxVal ? Math.round(adxVal) : 0} max={60} label="ADX" color={adxVal > 25 ? "#a78bfa" : "#71717a"} />
                {stochK != null && (
                  <GaugeMeter value={Math.round(stochK)} max={100} label="Stoch" color={stochClr} />
                )}
              </div>

              {/* Price Levels */}
              {setup.signal !== "WAIT" ? (
                <div id="ai-levels-card">
                  <div className="levels-title">Trade Levels</div>
                  <PriceRow label="Entry Zone" value={`${fmt(setup.entry_low)} – ${fmt(setup.entry_high)}`} color="#60a5fa" bold />
                  <PriceRow label="Stop Loss" value={fmt(setup.stop_loss)} color="#f87171" bold />
                  {/* FIX #10: Invalidation Level in AI Panel */}
                  {setup.invalidation_level != null && (
                    <PriceRow label="Invalidation" value={fmt(setup.invalidation_level)} color="#f43f5e" />
                  )}
                  <div style={{ height: 6 }} />
                  {/* TP with probability chips (only shown when backend provides a real estimate) */}
                  {(["tp1", "tp2", "tp3"] as const).map((key, idx) => {
                    const val = setup[key];
                    const prob = setup.tp_probability?.[key] ?? null;  // no fabricated fallback
                    const tpColors = ["#4ade80", "#34d399", "#10b981"];
                    if (!val) return null;
                    return (
                      <div key={key} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "5px 0", borderBottom: "1px solid rgba(255,255,255,0.04)" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: "0.63rem", color: "var(--text-muted)", fontWeight: 600 }}>Take Profit {idx + 1}</span>
                          {prob != null && (
                            <span title="Estimasi probabilitas tembus TP (heuristik, bukan backtest)" style={{ fontSize: "0.5rem", fontWeight: 800, padding: "1px 5px", borderRadius: 4,
                              background: prob >= 70 ? "rgba(34,197,94,0.15)" : prob >= 50 ? "rgba(245,158,11,0.15)" : "rgba(239,68,68,0.15)",
                              color: prob >= 70 ? "#22c55e" : prob >= 50 ? "#f59e0b" : "#f87171",
                            }}>{prob}%</span>
                          )}
                        </div>
                        <span style={{ fontSize: "0.72rem", fontWeight: 700, fontFamily: "'JetBrains Mono','Fira Code',monospace", color: tpColors[idx] }}>{fmt(val)}</span>
                      </div>
                    );
                  })}
                  <div style={{ height: 4 }} />
                  <PriceRow label="ATR (volatility)" value={fmt(setup.atr, 6)} color="var(--text-muted)" />
                  {/* FIX #5: Risk Per Unit for position sizing */}
                  {setup.risk_per_unit != null && (
                    <PriceRow label="Risk/Unit" value={fmt(setup.risk_per_unit, 6)} color="#fb923c" />
                  )}
                  {/* FIX #6: Position Size Calculator Widget */}
                  {setup.entry_low && setup.stop_loss && (
                    <div style={{ marginTop: 10, padding: 10, background: "rgba(0,0,0,0.2)", borderRadius: 8, border: "1px solid rgba(255,255,255,0.05)" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                        <span style={{ fontSize: "0.58rem", fontWeight: 700, color: "var(--text-muted)" }}>POSITION SIZING</span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
                        <span style={{ fontSize: "0.6rem", color: "var(--text-secondary)" }}>Balance $</span>
                        <input
                          type="number"
                          value={accountSize}
                          onChange={(e) => setAccountSize(Number(e.target.value))}
                          style={{
                            background: "rgba(255,255,255,0.05)", border: "1px solid var(--border)", borderRadius: 4,
                            padding: "2px 6px", color: "var(--text-primary)", fontSize: "0.65rem", width: 70, outline: "none"
                          }}
                        />
                        <span style={{ fontSize: "0.6rem", color: "var(--text-secondary)", marginLeft: 4 }}>Risk %</span>
                        <div style={{ display: "flex", gap: 2 }}>
                          {[0.5, 1, 2, 3, 5].map(pctVal => (
                            <button key={pctVal} onClick={() => setRiskPct(pctVal)} style={{
                              padding: "2px 6px", borderRadius: 4, fontSize: "0.58rem", fontWeight: riskPct === pctVal ? 800 : 600,
                              border: `1px solid ${riskPct === pctVal ? "rgba(167,139,250,0.5)" : "var(--border)"}`,
                              background: riskPct === pctVal ? "rgba(167,139,250,0.15)" : "rgba(255,255,255,0.03)",
                              color: riskPct === pctVal ? "#c4b5fd" : "var(--text-muted)", cursor: "pointer",
                            }}>{pctVal}%</button>
                          ))}
                        </div>
                      </div>
                      {(() => {
                        const riskAmount = accountSize * (riskPct / 100);
                        const entry = setup.signal === "BUY"
                          ? (setup.entry_high ?? setup.entry_low!)
                          : (setup.entry_low ?? setup.entry_high!);
                        const slDistance = Math.abs(entry - setup.stop_loss!);
                        const slPct = (slDistance / entry) * 100;
                        const posSizeUSD = slPct > 0 ? riskAmount / (slPct / 100) : 0;
                        const qty = posSizeUSD / entry;
                        
                        return (
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.65rem" }}>
                            <div style={{ display: "flex", flexDirection: "column" }}>
                              <span style={{ color: "var(--text-muted)", fontSize: "0.55rem" }}>Leveraged Size</span>
                              <span style={{ fontWeight: 800, color: "var(--text-primary)", fontFamily: "monospace" }}>${posSizeUSD.toFixed(2)}</span>
                            </div>
                            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
                              <span style={{ color: "var(--text-muted)", fontSize: "0.55rem" }}>Quantity ({symbol.replace("USDT","")})</span>
                              <span style={{ fontWeight: 800, color: "#60a5fa", fontFamily: "monospace" }}>{qty.toFixed(4)}</span>
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              ) : (
                <div id="ai-wait-box" style={{ alignItems: "stretch", textAlign: "left", padding: "14px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
                    <div style={{
                      width: 34, height: 34, borderRadius: 9, background: "rgba(245,158,11,0.15)",
                      border: "1px solid rgba(245,158,11,0.35)", display: "flex", alignItems: "center",
                      justifyContent: "center", fontSize: "1.1rem", flexShrink: 0
                    }}>⏸</div>
                    <div>
                      <div style={{ fontWeight: 900, color: "#fbbf24", fontSize: "0.8rem", letterSpacing: "0.02em" }}>
                        ZONA TUNGGU (WAIT / NO INSTANT EDGE)
                      </div>
                      <div style={{ fontSize: "0.62rem", color: "var(--text-muted)" }}>
                        Confluence {pct}% ({score}/{maxScore}) — tunggu harga menjemput zona likuiditas/trigger.
                      </div>
                    </div>
                  </div>

                  {/* Key Reference Levels while Waiting */}
                  <div style={{
                    background: "rgba(0,0,0,0.28)", borderRadius: 8, padding: "8px 10px",
                    border: "1px solid rgba(255,255,255,0.06)", marginBottom: 8
                  }}>
                    <div style={{ fontSize: "0.54rem", fontWeight: 800, color: "#94a3b8", letterSpacing: "0.06em", textTransform: "uppercase", marginBottom: 4 }}>
                      📍 Level Referensi Kunci Saat Ini
                    </div>
                    {ind.va_high != null && ind.poc != null && ind.va_low != null && (
                      <PriceRow label="Volume Profile (VAL / POC / VAH)" value={`${fmt(ind.va_low, 2)} / ${fmt(ind.poc, 2)} / ${fmt(ind.va_high, 2)}`} color="#38bdf8" />
                    )}
                    {ind.vwap != null && (
                      <PriceRow label="Session VWAP" value={fmt(ind.vwap)} color="#a78bfa" />
                    )}
                    {(ind.ema20 != null || ind.ema50 != null) && (
                      <PriceRow label="EMA 20 / EMA 50 / EMA 200" value={`${fmt(ind.ema20, 2)} / ${fmt(ind.ema50, 2)} / ${fmt(ind.ema200, 2)}`} color="#cbd5e1" />
                    )}
                    {ind.fib_nearest_level && (
                      <PriceRow label="Nearest Fibonacci" value={`${ind.fib_nearest_level} (${ind.fib_nearest_dist_pct ?? 0}%)`} color="#fbbf24" />
                    )}
                  </div>

                  <button
                    onClick={() => { setTab("analysis"); setAnalysisNewContent(false); }}
                    style={{
                      width: "100%", padding: "8px 12px", borderRadius: 8, cursor: "pointer",
                      background: "linear-gradient(135deg, rgba(139,92,246,0.22), rgba(56,189,248,0.18))",
                      border: "1px solid rgba(167,139,250,0.4)", color: "#e2e8f0",
                      fontSize: "0.66rem", fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", gap: 6
                    }}
                  >
                    <span>🧠</span>
                    <span>Buka Skenario Trigger BUY &amp; SELL di Tab Analisis →</span>
                  </button>
                </div>
              )}

              {/* SMC Summary */}
              {setup.smc && (
                <div id="ai-smc-strip">
                  {[
                    { label: "Order Blocks", val: smc.unmitigated_ob_count ?? "—", color: "#a78bfa" },
                    { label: "FVGs", val: smc.unfilled_fvg_count ?? "—", color: "#60a5fa" },
                    { label: "Liq. Levels", val: smc.liquidity_levels_count ?? "—", color: "#f59e0b" },
                    { label: "P/D Zone", val: smc.pd_zone || "—", color: smc.pd_zone === "DISCOUNT" ? "#22c55e" : smc.pd_zone === "PREMIUM" ? "#ef4444" : "var(--text-muted)" },
                  ].map(({ label, val, color }) => (
                    <div 
                      key={label} 
                      className="smc-cell"
                      onClick={() => {
                        // FIX #13: Interactive SMC Strip - Dispatch event to chart
                        window.dispatchEvent(new CustomEvent("chart:highlightSMC", { detail: { type: label } }));
                      }}
                      style={{ cursor: "pointer" }}
                      title={`Click to show ${label} on chart`}
                    >
                      <span className="smc-val" style={{ color }}>{val}</span>
                      <span className="smc-label">{label}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Indicator Bars */}
              <div id="ai-ind-bars">
                <IndicatorBar label="RSI (14)" value={rsiVal} min={0} max={100} color={rsiClr} />
                <IndicatorBar label="ADX (Trend Strength)" value={adxVal} min={0} max={60} color={adxVal > 25 ? "#a78bfa" : "#71717a"} />
                <IndicatorBar label="Stoch RSI %K" value={stochK} min={0} max={100} color={stochClr} />
                {ind.macd_histogram != null && (
                  <IndicatorBar
                    label="MACD Histogram"
                    value={Math.abs(ind.macd_histogram)}
                    min={0} max={Math.abs(ind.macd_histogram) * 3 || 1}
                    color={ind.macd_histogram > 0 ? "#22c55e" : "#ef4444"}
                    displayVal={`${ind.macd_histogram > 0 ? "▲" : "▼"} ${Math.abs(ind.macd_histogram).toFixed(4)}`}
                  />
                )}
                {ind.candle_pattern && ind.candle_pattern !== "None" && (
                  <div style={{ padding: "5px 0", display: "flex", justifyContent: "space-between" }}>
                    <span style={{ fontSize: "0.56rem", color: "var(--text-muted)", fontWeight: 700 }}>Candle Pattern</span>
                    <span style={{ fontSize: "0.62rem", fontWeight: 800, color: "#f59e0b" }}>{ind.candle_pattern}</span>
                  </div>
                )}
                {/* Market Regime badge */}
                {ind.market_regime && ind.market_regime !== "RANGING" && (
                  <div style={{ padding: "4px 0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: "0.56rem", color: "var(--text-muted)", fontWeight: 700 }}>Market Regime</span>
                    <span style={{
                      fontSize: "0.58rem", fontWeight: 800, padding: "2px 6px", borderRadius: 4,
                      background: ind.market_regime.includes("BULL") ? "rgba(34,197,94,0.12)" : ind.market_regime.includes("BEAR") ? "rgba(239,68,68,0.12)" : ind.market_regime === "HIGH_VOLATILITY" ? "rgba(245,158,11,0.12)" : "rgba(255,255,255,0.06)",
                      color: ind.market_regime.includes("BULL") ? "#4ade80" : ind.market_regime.includes("BEAR") ? "#f87171" : ind.market_regime === "HIGH_VOLATILITY" ? "#fbbf24" : "#a78bfa",
                    }}>{ind.market_regime.replace("_", " ")}</span>
                  </div>
                )}
              </div>

              {/* Win Rate chip — now shown from backend data */}
              <WinRateChip winRate={setup.win_rate} />
            </>
          ) : isPulsing ? (
            <div id="ai-loading-state">
              <div className="ai-orbital">
                <div className="orbital-ring" />
                <div className="orbital-dot" />
              </div>
              <span style={{ color: "var(--text-muted)", fontSize: "0.75rem", fontWeight: 600 }}>
                {status === "computing" ? "Running engine pipeline…" : "AI analyst reasoning…"}
              </span>
            </div>
          ) : null}
        </div>
      )}

      {/* ═══════════════════════════════════
           TAB: SCORE
      ═══════════════════════════════════ */}
      {tab === "score" && (
        <div id="ai-score-tab">
          {setup && Object.keys(highlights).length > 0 ? (
            <>
              <div id="ai-score-header">
                <div>
                  <div style={{ fontSize: "0.62rem", color: "var(--text-muted)", fontWeight: 700, marginBottom: 4 }}>TOTAL SCORE</div>
                  <div style={{ fontSize: "1.6rem", fontWeight: 900, fontFamily: "monospace", color: pct >= 60 ? "#4ade80" : pct >= 35 ? "#fbbf24" : "#f87171" }}>
                    {score}<span style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontWeight: 500 }}>/{maxScore}</span>
                  </div>
                </div>
                <svg width="70" height="70" viewBox="0 0 70 70">
                  <circle cx="35" cy="35" r="29" fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="7" />
                  <circle cx="35" cy="35" r="29" fill="none"
                    stroke={pct >= 60 ? "#22c55e" : pct >= 35 ? "#f59e0b" : "#ef4444"}
                    strokeWidth="7" strokeLinecap="round"
                    strokeDasharray={`${(pct / 100) * 2 * Math.PI * 29} ${2 * Math.PI * 29 - (pct / 100) * 2 * Math.PI * 29}`}
                    transform="rotate(-90 35 35)" style={{ transition: "stroke-dasharray 1s ease" }}
                  />
                  <text x="35" y="40" textAnchor="middle" fill="var(--text-primary)" fontSize="13" fontWeight="800" fontFamily="monospace">{pct}%</text>
                </svg>
              </div>
              <div id="ai-checklist">
                {Object.entries(highlights).map(([key, val]) => (
                  <CheckItem key={key} label={key} active={val as boolean} />
                ))}
              </div>
            </>
          ) : (
            <div id="ai-loading-state">
              <div className="ai-spinner" />
              <span style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>Loading confluence data…</span>
            </div>
          )}
        </div>
      )}

      {/* ═══════════════════════════════════
           TAB: MACRO
      ═══════════════════════════════════ */}
      {tab === "macro" && (
        <div id="ai-macro-tab">
          {macro && Object.keys(macro).length > 0 ? (
            <>
              {/* ─── WHALE INTEL PANEL (independent fetch) ─── */}
              {(() => {
                const wi = whaleIntel;
                const maxScore = wi?.max_score || 1;
                const dp = wi?.dominant_position ?? "";
                const isBull = dp.includes("LONG");
                const isBear = dp.includes("SHORT");
                const dpColor = isBull ? "#4ade80" : isBear ? "#f87171" : "#94a3b8";
                const panelBg = isBull
                  ? "linear-gradient(135deg, rgba(34,197,94,0.08), rgba(16,185,129,0.03))"
                  : isBear
                  ? "linear-gradient(135deg, rgba(239,68,68,0.08), rgba(220,38,38,0.03))"
                  : "rgba(255,255,255,0.03)";
                const panelBorder = isBull ? "rgba(34,197,94,0.3)" : isBear ? "rgba(239,68,68,0.3)" : "var(--border)";
                const of = wi?.order_flow ?? {};
                const signals: any[] = wi?.signals ?? [];

                return (
                  <div style={{
                    marginBottom: 12, borderRadius: 10,
                    background: panelBg, border: `1px solid ${panelBorder}`,
                    overflow: "hidden",
                  }}>
                    {/* Header row */}
                    <div style={{ padding: "9px 12px", display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid rgba(255,255,255,0.06)" }}>
                      <span style={{ fontSize: "0.62rem", fontWeight: 800, letterSpacing: "0.06em", color: "var(--text-primary)" }}>🐋 WHALE POSITION DETECTOR</span>
                      {whaleLoading && !wi && (
                        <span style={{ fontSize: "0.55rem", color: "var(--text-muted)", animation: "pulse 1.5s infinite" }}>⟳ Fetching Binance…</span>
                      )}
                      {wi && (
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: "0.7rem", fontWeight: 900, color: dpColor, letterSpacing: "0.04em" }}>{dp || "NEUTRAL"}</span>
                          <div style={{
                            background: `${dpColor}22`, border: `1px solid ${dpColor}66`,
                            borderRadius: 4, padding: "1px 6px", fontSize: "0.58rem", fontWeight: 800, color: dpColor,
                          }}>{wi.confidence_pct}%</div>
                        </div>
                      )}
                    </div>

                    {wi ? (
                      <div style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
                        {/* Score bar */}
                        <div>
                          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 3 }}>
                            <span style={{ fontSize: "0.52rem", color: "var(--text-muted)", fontWeight: 700 }}>SHORT DOMINANCE</span>
                            <span style={{ fontSize: "0.52rem", color: "var(--text-muted)", fontWeight: 700 }}>LONG DOMINANCE</span>
                          </div>
                          <div style={{ height: 6, borderRadius: 3, background: "rgba(255,255,255,0.07)", position: "relative", overflow: "hidden" }}>
                            {/* Center line */}
                            <div style={{ position: "absolute", left: "50%", top: 0, bottom: 0, width: 1, background: "rgba(255,255,255,0.2)" }} />
                            {/* Score fill */}
                            <div style={{
                              position: "absolute",
                              left: wi.score >= 0 ? "50%" : `${50 + (wi.score / maxScore) * 50}%`,
                              width: `${Math.abs(wi.score) / maxScore * 50}%`,
                              top: 0, bottom: 0,
                              background: wi.score >= 0 ? "#22c55e" : "#ef4444",
                              transition: "all 0.8s ease",
                            }} />
                          </div>
                          <div style={{ textAlign: "center", fontSize: "0.55rem", color: "var(--text-muted)", marginTop: 2 }}>
                            Score: {wi.score > 0 ? "+" : ""}{wi.score} / {wi.max_score} — {wi.long_signal_count}L vs {wi.short_signal_count}S signals
                          </div>
                        </div>

                        {/* AggTrades row */}
                        <div style={{ display: "flex", gap: 8 }}>
                          <div style={{ flex: 1, background: "rgba(255,255,255,0.04)", borderRadius: 6, padding: "6px 8px" }}>
                            <div style={{ fontSize: "0.5rem", color: "var(--text-muted)", marginBottom: 2 }}>BUY/SELL PRESSURE</div>
                            <div style={{ height: 4, borderRadius: 2, display: "flex", overflow: "hidden", marginBottom: 3 }}>
                              <div style={{ width: `${of.buy_pct ?? 50}%`, background: "#22c55e", transition: "width 0.8s ease" }} />
                              <div style={{ width: `${of.sell_pct ?? 50}%`, background: "#ef4444", transition: "width 0.8s ease" }} />
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between" }}>
                              <span style={{ fontSize: "0.6rem", fontWeight: 800, color: "#4ade80" }}>B {of.buy_pct ?? 50}%</span>
                              <span style={{ fontSize: "0.6rem", fontWeight: 800, color: "#f87171" }}>S {of.sell_pct ?? 50}%</span>
                            </div>
                          </div>
                          <div style={{ flex: 1, background: "rgba(255,255,255,0.04)", borderRadius: 6, padding: "6px 8px" }}>
                            <div style={{ fontSize: "0.5rem", color: "var(--text-muted)", marginBottom: 2 }}>VOL DELTA (USD)</div>
                            <div style={{ fontSize: "0.82rem", fontWeight: 900, fontFamily: "monospace", color: (of.delta_usd ?? 0) >= 0 ? "#4ade80" : "#f87171" }}>
                              {(of.delta_usd ?? 0) >= 0 ? "+" : ""}{(of.delta_usd ?? 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}
                            </div>
                            <div style={{ fontSize: "0.5rem", color: "var(--text-muted)" }}>{of.total_trades ?? 0} trades analyzed</div>
                          </div>
                        </div>

                        {/* Whale/Shark counts */}
                        <div style={{ display: "flex", gap: 4 }}>
                          {[
                            { emoji: "🐋", label: "Whale (>$50k)", buy: of.whale_buy_count ?? 0, sell: of.whale_sell_count ?? 0 },
                            { emoji: "🦈", label: "Shark (>$10k)", buy: of.shark_buy_count ?? 0, sell: of.shark_sell_count ?? 0 },
                          ].map(({ emoji, label, buy, sell }) => (
                            <div key={label} style={{ flex: 1, background: "rgba(255,255,255,0.04)", borderRadius: 6, padding: "5px 7px", display: "flex", flexDirection: "column", gap: 1 }}>
                              <div style={{ fontSize: "0.5rem", color: "var(--text-muted)" }}>{emoji} {label}</div>
                              <div style={{ display: "flex", gap: 6 }}>
                                <span style={{ fontSize: "0.75rem", fontWeight: 800, color: buy > sell ? "#4ade80" : "var(--text-primary)" }}>↑{buy}B</span>
                                <span style={{ fontSize: "0.75rem", fontWeight: 800, color: sell > buy ? "#f87171" : "var(--text-primary)" }}>↓{sell}S</span>
                                <span style={{ fontSize: "0.62rem", color: buy > sell ? "#4ade80" : sell > buy ? "#f87171" : "var(--text-muted)", fontWeight: 700, marginLeft: "auto" }}>
                                  {buy > sell ? "NET LONG" : sell > buy ? "NET SHORT" : "EVEN"}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>

                        {/* Signal breakdown */}
                        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                          <div style={{ fontSize: "0.5rem", color: "var(--text-muted)", fontWeight: 700, letterSpacing: "0.05em" }}>SIGNAL BREAKDOWN</div>
                          {signals.map((sig: any) => (
                            <div key={sig.key} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "3px 6px", borderRadius: 4,
                              background: sig.direction === "LONG" ? "rgba(34,197,94,0.06)" : sig.direction === "SHORT" ? "rgba(239,68,68,0.06)" : "rgba(255,255,255,0.02)" }}>
                              <span style={{ fontSize: "0.58rem", color: "var(--text-muted)", fontWeight: 700 }}>{sig.label}</span>
                              <span style={{ fontSize: "0.58rem", fontWeight: 800, color: sig.direction === "LONG" ? "#4ade80" : sig.direction === "SHORT" ? "#f87171" : "#94a3b8" }}>
                                {sig.direction !== "NEUTRAL" && (sig.direction === "LONG" ? "▲" : "▼")} {sig.value}
                              </span>
                            </div>
                          ))}
                        </div>

                        {/* Data source badges */}
                        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                          {Object.entries(wi.data_sources ?? {}).map(([k, v]: any) => (
                            <span key={k} style={{
                              fontSize: "0.5rem", fontWeight: 700, padding: "1px 5px", borderRadius: 3,
                              background: v ? "rgba(34,197,94,0.1)" : "rgba(255,255,255,0.05)",
                              color: v ? "#4ade80" : "var(--text-muted)",
                              border: `1px solid ${v ? "rgba(34,197,94,0.2)" : "rgba(255,255,255,0.08)"}`,
                            }}>{v ? "✓" : "✗"} {k.replace("_", " ")}</span>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div style={{ padding: "12px", fontSize: "0.65rem", color: "var(--text-muted)", fontStyle: "italic" }}>
                        {whaleLoading ? "Menghubungi Binance API…" : "Data tidak tersedia — pastikan backend aktif"}
                      </div>
                    )}
                  </div>
                );
              })()}



              {/* Macro cards */}
              <div id="ai-macro-grid">
                {[
                  {
                    label: "BTC Dominance", val: macro.btc_dominance ? `${macro.btc_dominance}%` : "N/A",
                    sub: macro.btc_dominance > 52 ? "Altcoin pressure ↑" : macro.btc_dominance < 45 ? "Alt season signal" : "Neutral",
                    color: macro.btc_dominance > 52 ? "#ef4444" : macro.btc_dominance < 45 ? "#22c55e" : "var(--text-muted)",
                  },
                  {
                    label: "Fear & Greed", val: macro.fear_greed_value ?? "—",
                    sub: macro.fear_greed_label || "N/A",
                    color: macro.fear_greed_value > 75 ? "#ef4444" : macro.fear_greed_value < 30 ? "#22c55e" : "#f59e0b",
                  },
                  {
                    label: "Funding Rate", val: macro.funding_rate ? `${(macro.funding_rate * 100).toFixed(4)}%` : "N/A",
                    sub: macro.funding_label || "N/A",
                    color: macro.funding_rate > 0.0005 ? "#ef4444" : macro.funding_rate < -0.0005 ? "#22c55e" : "var(--text-muted)",
                  },
                  {
                    label: "DXY Index", val: macro.dxy_value ?? "N/A",
                    sub: macro.dxy_change_1d ? `${macro.dxy_change_1d > 0 ? "+" : ""}${macro.dxy_change_1d}% 1d` : "N/A",
                    color: (macro.dxy_change_1d || 0) > 0 ? "#ef4444" : "#22c55e",
                  },
                  {
                    label: "L/S Ratio", val: macro.ls_ratio ?? "N/A",
                    sub: macro.ls_interpretation || "N/A",
                    color: "var(--text-primary)",
                  },
                  {
                    label: "Market Cap", val: macro.total_market_cap_b ? `$${macro.total_market_cap_b}B` : "N/A",
                    sub: macro.market_cap_change_24h ? `${macro.market_cap_change_24h > 0 ? "+" : ""}${macro.market_cap_change_24h}% 24h` : "",
                    color: (macro.market_cap_change_24h || 0) > 0 ? "#22c55e" : "#ef4444",
                  },
                ].map(({ label, val, sub, color }) => (
                  <div key={label} className="macro-card">
                    <span className="macro-label">{label}</span>
                    <span className="macro-val" style={{ color }}>{val}</span>
                    <span className="macro-sub">{sub}</span>
                  </div>
                ))}
              </div>

              {/* Forex News */}
              <div className="news-section-title">Forex High Impact</div>
              {news.high_impact_forex?.length > 0 ? news.high_impact_forex.map((n: any, i: number) => (
                <div key={i} className="news-item">
                  <span className="news-badge fx">{n.currency}</span>
                  <div className="news-body">
                    <div className="news-title">{n.title}</div>
                    <div className="news-meta">{n.time}{n.forecast ? ` · F: ${n.forecast}` : ""}</div>
                  </div>
                </div>
              )) : <div className="news-empty">Tidak ada event high-impact dalam 24 jam.</div>}

              {/* Crypto News */}
              <div className="news-section-title" style={{ marginTop: 12 }}>Berita Kripto</div>
              {news.crypto_news?.length > 0 ? news.crypto_news.map((n: any, i: number) => (
                <a 
                  key={i} 
                  className="news-item" 
                  href={n.url || "#"} 
                  target={n.url ? "_blank" : "_self"}
                  rel="noopener noreferrer"
                  style={{ textDecoration: "none", display: "flex", cursor: n.url ? "pointer" : "default" }}
                >
                  <span className={`news-badge ${n.sentiment === "POSITIF" ? "bull" : n.sentiment === "NEGATIF" ? "bear" : "neut"}`}>
                    {n.sentiment === "POSITIF" ? "↑" : n.sentiment === "NEGATIF" ? "↓" : "–"}
                  </span>
                  <div className="news-body">
                    <div className="news-title">{n.title}</div>
                    <div className="news-meta">{n.source}</div>
                  </div>
                </a>
              )) : <div className="news-empty">Tidak ada berita relevan.</div>}
            </>
          ) : (
            <div id="ai-loading-state">
              <div className="ai-spinner" />
              <span style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>Memuat data makro…</span>
            </div>
          )}
        </div>
      )}

      {/* ═══════════════════════════════════
           TAB: ANALYSIS + CHAT
      ═══════════════════════════════════ */}
      {tab === "analysis" && (
        <div id="ai-analysis-tab">
          <div id="ai-answer-box" ref={answerRef}>

            {/* AI Thinking Panel — shows reasoning tokens from Nemotron (persists after stream done) */}
            {reasoning && (
              <div id="ai-thinking-panel" style={{ 
                background: "rgba(15,23,42,0.4)", borderRadius: 8, border: "1px solid rgba(139,92,246,0.15)",
                marginBottom: 10, overflow: "hidden"
              }}>
                <div 
                  className="thinking-header" 
                  onClick={() => setShowThinking(!showThinking)}
                  style={{ 
                    display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", 
                    background: "rgba(139,92,246,0.08)", cursor: "pointer", borderBottom: showThinking ? "1px solid rgba(139,92,246,0.1)" : "none"
                  }}
                >
                  {status === "thinking" ? (
                    <div className="thinking-dots" style={{ display: "flex", gap: 4 }}>
                      <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#a78bfa", animation: "blink 1s infinite" }} />
                      <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#a78bfa", animation: "blink 1.2s infinite" }} />
                      <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#a78bfa", animation: "blink 1.4s infinite" }} />
                    </div>
                  ) : (
                    <span style={{ fontSize: "0.7rem" }}>🧠</span>
                  )}
                  <span style={{ fontSize: "0.65rem", color: "#38bdf8", fontWeight: 700, flex: 1 }}>
                    {status === "thinking" ? "DeepSeek-R1 sedang menyusun analisis…" : `Proses Berpikir Internal AI (${reasoning.length} karakter)`}
                  </span>
                  <span style={{ fontSize: "0.6rem", color: "var(--text-muted)" }}>{showThinking ? "▲" : "▼"}</span>
                </div>
                {showThinking && (
                  <div className="thinking-body" style={{ 
                    padding: "10px 12px", fontSize: "0.68rem", color: "var(--text-muted)", 
                    fontFamily: "monospace", maxHeight: 150, overflowY: "auto", whiteSpace: "pre-wrap"
                  }}>
                    {reasoning}
                  </div>
                )}
              </div>
            )}

            {answer ? (
              <ParsedAnalysis text={answer} isStreaming={status === "streaming" || status === "thinking"} />
            ) : isPulsing ? (
              <div style={{
                padding: "16px 14px", borderRadius: 12,
                background: "linear-gradient(145deg, rgba(30,41,59,0.5), rgba(15,23,42,0.75))",
                border: "1px solid rgba(139,92,246,0.25)",
                display: "flex", flexDirection: "column", gap: 12
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div className="ai-spinner" style={{ width: 22, height: 22, flexShrink: 0 }} />
                  <div>
                    <div style={{ fontSize: "0.74rem", fontWeight: 800, color: "#f8fafc" }}>
                      DeepSeek-R1 Sedang Merumuskan Analisis…
                    </div>
                    <div style={{ fontSize: "0.6rem", color: "var(--text-muted)" }}>
                      Laporan 5 bagian dalam Bahasa Indonesia akan tampil otomatis.
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: "0.63rem" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, color: "#4ade80" }}>
                    <span>✓</span>
                    <span>1. Telemetri Multi-Timeframe (1W/1D/4H/1H/15M), EMA Stack &amp; Volume Profile</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, color: "#4ade80" }}>
                    <span>✓</span>
                    <span>2. Pemetaan Fibonacci OTE, Order Block, FVG &amp; Liquidity Sweep</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, color: "#38bdf8", fontWeight: 700 }}>
                    <span style={{ animation: "blink 1s infinite" }}>⚡</span>
                    <span>3. Menyusun Rencana Eksekusi &amp; Skenario Invalidasi…</span>
                  </div>
                </div>
              </div>
            ) : null}

            {chatHistory.map((msg, idx) => (
              <div key={idx} className={`chat-bubble ${msg.role === "user" ? "user-bubble" : "ai-bubble"}`}>
                <div className="bubble-header">{msg.role === "user" ? "🧑 Anda" : "🤖 DeepSeek Quant Analyst"}</div>
                <div className="bubble-content">
                  {msg.content ? (
                    msg.role === "assistant" ? (
                      <FormattedBlock content={msg.content} accent="#a78bfa" />
                    ) : (
                      msg.content
                    )
                  ) : (
                    <span className="ai-cursor">▌</span>
                  )}
                </div>
              </div>
            ))}
            <div ref={chatEndRef} />
          </div>

          {status === "done" && (
            <div id="ai-chat-section">
              {/* Quick Ask Buttons */}
              <div id="ai-quick-ask">
                {[
                  { icon: "📍", label: "Entry optimal?", q: "Di level harga berapa entry paling optimal berdasarkan Fibonacci dan SMC saat ini?" },
                  { icon: "🎯", label: "Target TP?",    q: "Berapa target Take Profit yang paling realistis dan level Fibonacci mana yang menjadi dasarnya?" },
                  { icon: "⚠️", label: "Kapan stop?",   q: "Kapan saya harus keluar (cut loss) dan apa kondisi yang membatalkan setup ini?" },
                  { icon: "📊", label: "HTF Trend?",    q: "Bagaimana tren higher timeframe (1W/1D/4H) dan apakah mendukung atau berlawanan dengan sinyal saat ini?" },
                ].map(({ icon, label, q }) => (
                  <button
                    key={label}
                    className="quick-ask-btn"
                    onClick={() => { submitChat(q); }}
                    disabled={isChatting}
                    title={q}
                  >
                    <span>{icon}</span>{label}
                  </button>
                ))}
              </div>
              {/* Chat input */}
              <div id="ai-chat-bar">
                <input
                  type="text" placeholder="Tanya lebih lanjut…" value={chatInput}
                  onChange={e => setChatInput(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter") submitChat(); }}
                  disabled={isChatting} className="ai-chat-input"
                />
                <button onClick={() => submitChat()} disabled={isChatting || !chatInput.trim()} className="ai-send-btn">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                    <path d="M22 2L11 13M22 2L15 22l-4-9-9-4 20-7z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Styles ── */}
      <style>{`
        #ai-panel {
          width: 340px; flex-shrink: 0; display: flex; flex-direction: column;
          overflow: hidden; padding: 0;
          animation: aiSlideIn 0.25s cubic-bezier(0.22, 1, 0.36, 1);
        }
        @keyframes aiSlideIn { from { opacity:0; transform:translateX(16px); } to { opacity:1; transform:translateX(0); } }

        /* ── Header ── */
        #ai-panel-header {
          display: flex; justify-content: space-between; align-items: center;
          padding: 10px 12px 9px;
          border-bottom: 1px solid var(--border);
          background: linear-gradient(135deg, rgba(139,92,246,0.1), rgba(59,130,246,0.06));
          flex-shrink: 0;
        }
        #ai-panel-title { font-size: 0.75rem; font-weight: 800; color: var(--text-primary); letter-spacing: 0.02em; }
        #ai-symbol-badge {
          font-size: 0.62rem; font-weight: 700; padding: 2px 7px; border-radius: 5px;
          background: rgba(139,92,246,0.15); color: #a78bfa; border: 1px solid rgba(139,92,246,0.3);
        }
        .ai-session-tag {
          font-size: 0.56rem; padding: 1px 6px; border-radius: 4px;
          background: rgba(59,130,246,0.12); color: #60a5fa; border: 1px solid rgba(59,130,246,0.25);
          font-weight: 700;
        }
        #ai-icon { color: #a78bfa; display: flex; align-items: center; }
        #ai-icon-pulse { color: #a78bfa; display: flex; align-items: center; animation: aiIconPulse 1.5s ease-in-out infinite; }
        @keyframes aiIconPulse { 0%,100%{transform:scale(1);opacity:1} 50%{transform:scale(1.3);opacity:0.6} }

        .ai-icon-btn {
          width: 28px; height: 28px; display: flex; align-items: center; justify-content: center;
          border-radius: 7px; border: 1px solid rgba(139,92,246,0.3);
          background: rgba(139,92,246,0.1); color: #a78bfa; cursor: pointer; transition: all 0.15s;
        }
        .ai-icon-btn:hover:not(:disabled) { background: rgba(139,92,246,0.22); transform: rotate(-15deg); }
        .ai-icon-btn:disabled { opacity: 0.35; cursor: not-allowed; }
        .ai-close-btn {
          width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;
          border-radius: 6px; border: 1px solid rgba(255,255,255,0.08);
          background: transparent; color: var(--text-muted); cursor: pointer; transition: all 0.15s;
        }
        .ai-close-btn:hover { color: #f87171; border-color: rgba(239,68,68,0.25); background: rgba(239,68,68,0.08); }

        /* ── Status bar ── */
        #ai-status-bar {
          display: flex; align-items: center; gap: 6px; padding: 5px 12px;
          background: rgba(0,0,0,0.25); flex-shrink: 0; border-bottom: 1px solid var(--border);
        }
        #ai-status-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
        .dot-pulse { background: #a78bfa; animation: dotPulse 1s ease-in-out infinite; }
        .dot-green { background: #22c55e; }
        .dot-red { background: #ef4444; }
        .dot-idle { background: rgba(255,255,255,0.2); }
        @keyframes dotPulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:0.35;transform:scale(0.65)} }
        #ai-status-text { font-size: 0.6rem; font-weight: 600; color: var(--text-muted); letter-spacing: 0.04em; }

        /* ── HTF row ── */
        #ai-htf-row {
          display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px;
          padding: 7px 10px; border-bottom: 1px solid var(--border);
          flex-shrink: 0; background: rgba(0,0,0,0.2); align-items: center;
        }

        /* ── Error ── */
        #ai-error-box {
          display: flex; align-items: center; gap: 8px; padding: 9px 12px; margin: 8px 12px;
          border-radius: 8px; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.2);
          color: #f87171; font-size: 0.72rem; flex-shrink: 0;
        }

        /* ── Tabs ── */
        #ai-tabs { display: flex; border-bottom: 1px solid var(--border); flex-shrink: 0; }
        .ai-tab {
          flex: 1; padding: 8px 2px; font-size: 0.6rem; font-weight: 700; border: none;
          background: transparent; color: var(--text-muted); cursor: pointer;
          border-bottom: 2px solid transparent; display: flex; flex-direction: column;
          align-items: center; gap: 2px; transition: all 0.15s;
        }
        .tab-icon { font-size: 0.8rem; }
        .ai-tab:hover { color: var(--text-primary); background: rgba(255,255,255,0.02); }
        .ai-tab-active { color: #a78bfa; border-bottom-color: #a78bfa; background: rgba(139,92,246,0.06); }

        /* ── SETUP TAB ── */
        #ai-setup-tab { flex: 1; overflow-y: auto; display: flex; flex-direction: column; padding-bottom: 8px; }
        #ai-signal-hero {
          display: flex; align-items: center; justify-content: space-between;
          padding: 12px 14px 10px;
        }
        #ai-gauges-row {
          display: flex; justify-content: space-around; padding: 8px 12px 6px;
          border-top: 1px solid rgba(255,255,255,0.04); border-bottom: 1px solid rgba(255,255,255,0.04);
          background: rgba(0,0,0,0.15);
        }
        #ai-levels-card {
          margin: 8px 10px 4px; padding: 10px 12px;
          background: rgba(0,0,0,0.25); border-radius: 10px; border: 1px solid var(--border);
          display: flex; flex-direction: column; gap: 1px;
        }
        .levels-title {
          font-size: 0.58rem; font-weight: 800; color: var(--text-muted); letter-spacing: 0.07em;
          text-transform: uppercase; margin-bottom: 6px;
        }
        #ai-smc-strip {
          display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin: 4px 10px;
          padding: 7px 8px; background: rgba(0,0,0,0.18); border-radius: 8px; border: 1px solid var(--border);
        }
        .smc-cell { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 3px; }
        .smc-val { font-size: 0.82rem; font-weight: 900; }
        .smc-label { font-size: 0.52rem; color: var(--text-muted); font-weight: 600; text-align: center; }
        #ai-ind-bars { padding: 6px 12px 4px; display: flex; flex-direction: column; gap: 8px; }
        #ai-wait-box {
          display: flex; flex-direction: column; align-items: center; padding: 24px 16px; gap: 8px;
          margin: 10px; border-radius: 12px;
          background: rgba(234,179,8,0.06); border: 1px solid rgba(234,179,8,0.18);
        }

        /* ── SCORE TAB ── */
        #ai-score-tab { flex: 1; overflow-y: auto; display: flex; flex-direction: column; }
        #ai-score-header {
          display: flex; justify-content: space-between; align-items: center;
          padding: 14px 16px; border-bottom: 1px solid var(--border);
          background: rgba(0,0,0,0.2);
        }
        #ai-checklist { padding: 8px 10px; display: flex; flex-direction: column; gap: 4px; }

        /* ── MACRO TAB ── */
        #ai-macro-tab { flex: 1; overflow-y: auto; padding: 10px 10px; display: flex; flex-direction: column; gap: 0; }
        #ai-macro-grid { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; margin-bottom: 14px; }
        .macro-card {
          background: rgba(255,255,255,0.03); border: 1px solid var(--border); border-radius: 9px;
          padding: 9px 8px; display: flex; flex-direction: column; gap: 3px;
        }
        .macro-label { font-size: 0.52rem; color: var(--text-muted); font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; }
        .macro-val { font-size: 0.88rem; font-weight: 900; font-family: 'JetBrains Mono',monospace; }
        .macro-sub { font-size: 0.52rem; color: var(--text-muted); }
        .news-section-title { font-size: 0.58rem; font-weight: 800; color: var(--text-muted); letter-spacing: 0.07em; text-transform: uppercase; margin-bottom: 6px; }
        .news-item { display: flex; gap: 8px; align-items: flex-start; padding: 7px 0; border-bottom: 1px solid rgba(255,255,255,0.04); }
        .news-badge { flex-shrink: 0; padding: 2px 5px; border-radius: 4px; font-size: 0.58rem; font-weight: 800; }
        .news-badge.fx { background: rgba(139,92,246,0.2); color: #a78bfa; border: 1px solid rgba(139,92,246,0.3); }
        .news-badge.bull { background: rgba(34,197,94,0.15); color: #4ade80; }
        .news-badge.bear { background: rgba(239,68,68,0.15); color: #f87171; }
        .news-badge.neut { background: rgba(161,161,170,0.12); color: #a1a1aa; }
        .news-body { display: flex; flex-direction: column; gap: 2px; }
        .news-title { font-size: 0.64rem; color: var(--text-primary); line-height: 1.4; }
        .news-meta { font-size: 0.52rem; color: var(--text-muted); }
        .news-empty { font-size: 0.62rem; color: var(--text-muted); font-style: italic; padding: 8px; text-align: center; border: 1px dashed var(--border); border-radius: 6px; }

        /* ── ANALYSIS TAB ── */
        #ai-analysis-tab { display: flex; flex-direction: column; flex: 1; overflow: hidden; }
        #ai-answer-box { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 12px; }
        .stream-bubble { padding: 10px 14px; border-radius: 10px; background: rgba(167,139,250,0.07); border: 1px solid rgba(167,139,250,0.18); }
        .stream-header { font-size: 0.6rem; font-weight: 700; color: #a78bfa; margin-bottom: 6px; letter-spacing: 0.05em; }
        .chat-bubble { padding: 9px 12px; border-radius: 9px; font-size: 0.72rem; line-height: 1.65; word-break: break-word; }
        .ai-bubble { background: rgba(167,139,250,0.07); border: 1px solid rgba(167,139,250,0.18); color: var(--text-secondary); }
        .user-bubble { background: rgba(255,255,255,0.04); border: 1px solid var(--border); color: var(--text-primary); align-self: flex-end; margin-left: 20px; }
        .bubble-header { font-size: 0.58rem; font-weight: 700; margin-bottom: 5px; color: var(--text-muted); letter-spacing: 0.04em; text-transform: uppercase; }
        .bubble-content { white-space: pre-wrap; }

        #ai-chat-bar {
          display: flex; gap: 8px; padding: 10px 12px;
          border-top: 1px solid var(--border); background: rgba(0,0,0,0.25); flex-shrink: 0;
        }
        .ai-chat-input {
          flex: 1; background: rgba(0,0,0,0.35); border: 1px solid var(--border); border-radius: 20px;
          padding: 8px 14px; color: var(--text-primary); font-size: 0.7rem; outline: none; transition: border-color 0.2s;
        }
        .ai-chat-input:focus { border-color: rgba(139,92,246,0.6); }
        .ai-send-btn {
          width: 34px; height: 34px; border-radius: 50%; background: linear-gradient(135deg,#7c3aed,#a78bfa);
          color: #fff; border: none; cursor: pointer; display: flex; align-items: center; justify-content: center;
          transition: all 0.15s; flex-shrink: 0; box-shadow: 0 0 12px rgba(139,92,246,0.3);
        }
        .ai-send-btn:hover:not(:disabled) { transform: scale(1.08); box-shadow: 0 0 18px rgba(139,92,246,0.45); }
        .ai-send-btn:disabled { opacity: 0.45; cursor: not-allowed; box-shadow: none; }

        /* ── Loading States ── */
        #ai-loading-state {
          flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 40px 20px;
        }
        .ai-orbital { position: relative; width: 40px; height: 40px; }
        .orbital-ring {
          position: absolute; inset: 0; border-radius: 50%;
          border: 2px solid transparent; border-top-color: #a78bfa; border-right-color: rgba(167,139,250,0.3);
          animation: spin 1s linear infinite;
        }
        .orbital-dot {
          position: absolute; top: 3px; left: 50%; transform: translateX(-50%);
          width: 5px; height: 5px; border-radius: 50%; background: #a78bfa;
          box-shadow: 0 0 8px #a78bfa;
        }
        .ai-spinner {
          width: 28px; height: 28px; border: 2.5px solid rgba(255,255,255,0.08);
          border-top-color: #a78bfa; border-radius: 50%; animation: spin 0.9s linear infinite;
        }
        @keyframes spin { to { transform: rotate(360deg); } }

        #ai-thinking-indicator { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 30px; }
        .ai-dots { display: flex; gap: 7px; }
        .ai-dots span { width: 9px; height: 9px; border-radius: 50%; background: #a78bfa; animation: dotBounce 1.2s ease-in-out infinite; }
        .ai-dots span:nth-child(1) { animation-delay: 0s; }
        .ai-dots span:nth-child(2) { animation-delay: 0.22s; }
        .ai-dots span:nth-child(3) { animation-delay: 0.44s; }
        @keyframes dotBounce { 0%,80%,100%{transform:scale(0.55);opacity:0.35} 40%{transform:scale(1);opacity:1} }

        #ai-cursor, .ai-cursor { display: inline-block; color: #a78bfa; animation: blink 1s step-end infinite; }
        @keyframes blink { 50% { opacity: 0; } }

        /* ── AI Thinking Panel (Reasoning Tokens) ── */
        #ai-thinking-panel {
          border-radius: 10px; overflow: hidden;
          border: 1px solid rgba(167,139,250,0.2);
          background: linear-gradient(135deg, rgba(17,4,38,0.9), rgba(30,14,60,0.7));
          flex-shrink: 0;
        }
        .thinking-header {
          display: flex; align-items: center; gap: 8px; padding: 7px 11px;
          background: rgba(167,139,250,0.08); border-bottom: 1px solid rgba(167,139,250,0.15);
          font-size: 0.58rem; font-weight: 700; color: #c4b5fd; letter-spacing: 0.06em;
        }
        .thinking-dots { display: flex; gap: 3px; }
        .thinking-dots span {
          width: 5px; height: 5px; border-radius: 50%; background: #a78bfa;
          animation: dotBounce 1.2s ease-in-out infinite;
        }
        .thinking-dots span:nth-child(2) { animation-delay: 0.2s; }
        .thinking-dots span:nth-child(3) { animation-delay: 0.4s; }
        .thinking-body {
          padding: 8px 11px; max-height: 80px; overflow-y: auto;
          font-size: 0.58rem; color: rgba(167,139,250,0.65); line-height: 1.6;
          font-family: 'JetBrains Mono', monospace; white-space: pre-wrap;
          scroll-behavior: smooth;
        }

        /* ── Quick Ask Buttons ── */
        #ai-chat-section { display: flex; flex-direction: column; flex-shrink: 0; border-top: 1px solid var(--border); }
        #ai-quick-ask {
          display: flex; gap: 4px; padding: 7px 10px 4px; flex-wrap: wrap;
          background: rgba(0,0,0,0.2);
        }
        .quick-ask-btn {
          display: flex; align-items: center; gap: 4px;
          padding: 4px 9px; border-radius: 20px; font-size: 0.58rem; font-weight: 700;
          border: 1px solid rgba(167,139,250,0.25); background: rgba(139,92,246,0.08);
          color: #c4b5fd; cursor: pointer; transition: all 0.15s; white-space: nowrap;
        }
        .quick-ask-btn:hover:not(:disabled) { background: rgba(139,92,246,0.18); border-color: rgba(167,139,250,0.45); transform: translateY(-1px); }
        .quick-ask-btn:disabled { opacity: 0.4; cursor: not-allowed; }
        #ai-chat-bar {
          display: flex; gap: 8px; padding: 8px 12px 10px;
          background: rgba(0,0,0,0.25);
        }
      `}</style>
    </div>
  );
}
