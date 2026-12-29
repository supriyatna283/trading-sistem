"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import { API_URL } from "@/lib/utils";

export type ProChartMode =
  | "pd-zones"
  | "ob-strength"
  | "sweep"
  | "fvg-breaker"
  | "market-structure"
  | "wyckoff"
  | "killzone"
  | "full";

interface ProChartProps {
  symbol: string;
  timeframe: string;
  htf?: string;
  mode: ProChartMode;
  height?: number;
}

interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

const MODE_META: Record<ProChartMode, { color: string; icon: string; label: string; legend: { color: string; label: string }[] }> = {
  "full":             { color: "#10b981", icon: "⚡", label: "ICT Confluence Visual", legend: [{ color: "#6366f1", label: "Entry" }, { color: "#ef4444", label: "Stop Loss / Premium" }, { color: "#10b981", label: "TP / Discount" }, { color: "#a78bfa", label: "OTE (0.62–0.79)" }] },
  "pd-zones":         { color: "#6366f1", icon: "📊", label: "P/D Zones + OTE", legend: [{ color: "#ef4444", label: "Range High / Premium" }, { color: "#f59e0b", label: "Equilibrium 50%" }, { color: "#a78bfa", label: "OTE 0.62–0.79" }, { color: "#10b981", label: "Range Low / Discount" }] },
  "ob-strength":      { color: "#f59e0b", icon: "🧱", label: "Order Block Strength", legend: [{ color: "#10b981", label: "Bullish OB" }, { color: "#ef4444", label: "Bearish OB" }] },
  "sweep":            { color: "#ef4444", icon: "🌊", label: "Liquidity Sweep Pools", legend: [{ color: "#ef4444", label: "Equal Highs / Bear Sweep" }, { color: "#10b981", label: "Equal Lows / Bull Sweep" }] },
  "fvg-breaker":      { color: "#6366f1", icon: "⬜", label: "FVG + Breaker Levels", legend: [{ color: "#10b981", label: "Bull FVG / Breaker" }, { color: "#ef4444", label: "Bear FVG / Breaker" }, { color: "#f59e0b", label: "CE 50% Midpoint" }] },
  "market-structure": { color: "#ec4899", icon: "📈", label: "Market Structure (BOS/CHoCH)", legend: [{ color: "#10b981", label: "HH / HL" }, { color: "#ef4444", label: "LH / LL" }, { color: "#3b82f6", label: "BOS" }, { color: "#a78bfa", label: "CHoCH" }] },
  "wyckoff":          { color: "#8b5cf6", icon: "🏛️", label: "Wyckoff Trading Range", legend: [{ color: "#10b981", label: "TR High / Spring" }, { color: "#ef4444", label: "TR Low / UTAD" }, { color: "#f59e0b", label: "Cause→Effect Target" }] },
  "killzone":         { color: "#f59e0b", icon: "⏰", label: "Session Range", legend: [{ color: "#06b6d4", label: "Recent Session High / Low" }] },
};

export function ProChart({ symbol, timeframe, htf = "4h", mode, height = 380 }: ProChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef     = useRef<any>(null);
  const seriesRef    = useRef<any>(null);
  const volSeriesRef = useRef<any>(null);
  const linesRef     = useRef<any[]>([]);

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [chartReady, setChartReady] = useState(false);
  const [isSynthetic, setIsSynthetic] = useState(false);
  const [sourceLabel, setSourceLabel] = useState("");

  // 1. Initialize Lightweight Charts once
  useEffect(() => {
    if (!containerRef.current) return;
    let disposed = false;
    let ro: ResizeObserver | null = null;

    import("lightweight-charts").then(({ createChart, CrosshairMode }) => {
      if (disposed || !containerRef.current) return;
      const chart = createChart(containerRef.current, {
        width: containerRef.current.clientWidth || 700,
        height: height - 54,
        layout: {
          background: { color: "transparent" },
          textColor: "#94a3b8",
          fontFamily: "'JetBrains Mono', monospace",
          fontSize: 11,
        },
        grid: {
          vertLines: { color: "rgba(255,255,255,0.03)" },
          horzLines: { color: "rgba(255,255,255,0.03)" },
        },
        crosshair: {
          mode: CrosshairMode.Normal,
          vertLine: { color: "rgba(99,102,241,0.3)", labelBackgroundColor: "#1e293b" },
          horzLine: { color: "rgba(99,102,241,0.3)", labelBackgroundColor: "#1e293b" },
        },
        rightPriceScale: {
          borderColor: "rgba(255,255,255,0.08)",
          scaleMargins: { top: 0.08, bottom: 0.18 },
        },
        timeScale: {
          borderColor: "rgba(255,255,255,0.08)",
          timeVisible: true,
          secondsVisible: false,
        },
      });

      const candleSeries = chart.addCandlestickSeries({
        upColor: "rgba(16,185,129,0.45)",
        downColor: "rgba(239,68,68,0.65)",
        borderUpColor: "#10b981",
        borderDownColor: "#ef4444",
        wickUpColor: "#34d399",
        wickDownColor: "#f87171",
      });

      const volSeries = chart.addHistogramSeries({
        color: "rgba(59,130,246,0.2)",
        priceFormat: { type: "volume" },
        priceScaleId: "volume",
      });
      chart.priceScale("volume").applyOptions({
        scaleMargins: { top: 0.84, bottom: 0 },
      });

      chartRef.current = chart;
      seriesRef.current = candleSeries;
      volSeriesRef.current = volSeries;
      setChartReady(true);

      ro = new ResizeObserver(entries => {
        for (const entry of entries) {
          if (entry.contentRect.width > 0) {
            chart.resize(entry.contentRect.width, height - 54);
          }
        }
      });
      ro.observe(containerRef.current);
    });

    return () => {
      disposed = true;
      ro?.disconnect();
      if (chartRef.current) {
        try { chartRef.current.remove(); } catch {}
      }
      chartRef.current = null;
      seriesRef.current = null;
      volSeriesRef.current = null;
      linesRef.current = [];
      setChartReady(false);
    };
  }, [height]);

  const clearOverlays = useCallback(() => {
    if (!seriesRef.current) return;
    linesRef.current.forEach(pl => {
      try { seriesRef.current.removePriceLine(pl); } catch {}
    });
    linesRef.current = [];
    try { seriesRef.current.setMarkers([]); } catch {}
  }, []);

  const addLine = useCallback((price: number | null | undefined, title: string, color: string, style = 2, width: 1 | 2 = 1) => {
    if (!seriesRef.current || price == null || isNaN(price) || price <= 0) return;
    try {
      const pl = seriesRef.current.createPriceLine({
        price,
        color,
        lineWidth: width,
        lineStyle: style,
        axisLabelVisible: true,
        title,
      });
      linesRef.current.push(pl);
    } catch {}
  }, []);

  // 2. Auto-load candles + active tab's exact backend overlays whenever symbol/tf/mode changes
  const loadData = useCallback(async () => {
    if (!chartReady || !seriesRef.current) return;
    setStatus("loading");
    setError("");
    clearOverlays();

    try {
      const cRes = await fetch(`${API_URL}/api/v1/market/candles/${encodeURIComponent(symbol)}?timeframe=${timeframe}&limit=200`);
      if (!cRes.ok) throw new Error(`HTTP ${cRes.status}`);
      const cJson = await cRes.json();
      setIsSynthetic(Boolean(cJson.is_synthetic || cJson.source === "synthetic"));
      setSourceLabel(String(cJson.source || "live").toUpperCase());

      const raw: any[] = cJson.candles ?? [];
      const candles: Candle[] = raw
        .map((c: any) => ({
          time: Math.floor(new Date(c.open_time).getTime() / 1000),
          open: parseFloat(c.open),
          high: parseFloat(c.high),
          low: parseFloat(c.low),
          close: parseFloat(c.close),
          volume: parseFloat(c.volume || 0),
        }))
        .filter(c => !isNaN(c.open) && c.time > 0)
        .sort((a, b) => a.time - b.time)
        .filter((d, i, arr) => i === arr.length - 1 || d.time !== arr[i + 1].time);

      if (candles.length === 0) throw new Error("No candle data");

      seriesRef.current.setData(candles.map(c => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })));
      volSeriesRef.current?.setData(candles.map(c => ({
        time: c.time,
        value: c.volume ?? 0,
        color: c.close >= c.open ? "rgba(16,185,129,0.22)" : "rgba(239,68,68,0.22)",
      })));

      const markers: any[] = [];

      if (mode === "pd-zones") {
        const r = await fetch(`${API_URL}/api/v1/pro/pd-zones`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol, timeframe, htf }),
        });
        if (r.ok) {
          const d = await r.json();
          const lv = d.pd_zone?.levels;
          if (lv) {
            addLine(lv.range_high, "RANGE HIGH", "#ef4444", 0, 2);
            addLine(lv.range_low, "RANGE LOW", "#10b981", 0, 2);
            addLine(lv.equilibrium, "EQ 50%", "#f59e0b", 1, 1);
            addLine(lv.ote_high, "OTE 0.79", "#a78bfa", 2, 1);
            addLine(lv.ote_low, "OTE 0.62", "#a78bfa", 2, 1);
          }
        }
      } else if (mode === "ob-strength") {
        const r = await fetch(`${API_URL}/api/v1/pro/ob-strength`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol, timeframe, htf }),
        });
        if (r.ok) {
          const d = await r.json();
          (d.order_blocks ?? []).slice(0, 4).forEach((ob: any) => {
            const c = ob.type === "BULLISH" ? "#10b981" : "#ef4444";
            addLine(ob.high, `${ob.type === "BULLISH" ? "Bull" : "Bear"} OB ${ob.grade} Hi`, c, 2, 1);
            addLine(ob.low, `OB ${ob.grade} Lo`, c, 2, 1);
          });
        }
      } else if (mode === "sweep") {
        const r = await fetch(`${API_URL}/api/v1/pro/liquidity-sweep`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol, timeframe, lookback: 100 }),
        });
        if (r.ok) {
          const d = await r.json();
          (d.pools ?? []).slice(0, 6).forEach((p: any) => {
            addLine(p.price, `${p.type === "EQUAL_HIGH" ? "EQH" : "EQL"}${p.swept ? " · SWEPT" : ""}`, p.type === "EQUAL_HIGH" ? "#ef4444" : "#10b981", 1, 1);
          });
          if (d.latest_sweep?.invalidation) {
            addLine(d.latest_sweep.invalidation, "⛔ Sweep Invalidation", "#f97316", 0, 2);
          }
        }
      } else if (mode === "fvg-breaker") {
        const r = await fetch(`${API_URL}/api/v1/pro/fvg-breaker`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol, timeframe, limit: 150 }),
        });
        if (r.ok) {
          const d = await r.json();
          const bFvg = d.nearest?.bullish_fvg;
          const sFvg = d.nearest?.bearish_fvg;
          const brk = d.nearest?.breaker;
          if (bFvg) {
            addLine(bFvg.gap_high, "Bull FVG Hi", "#10b981", 2, 1);
            addLine(bFvg.ce_level, "Bull FVG CE 50%", "#f59e0b", 1, 1);
            addLine(bFvg.gap_low, "Bull FVG Lo", "#10b981", 2, 1);
          }
          if (sFvg) {
            addLine(sFvg.gap_high, "Bear FVG Hi", "#ef4444", 2, 1);
            addLine(sFvg.ce_level, "Bear FVG CE 50%", "#f59e0b", 1, 1);
            addLine(sFvg.gap_low, "Bear FVG Lo", "#ef4444", 2, 1);
          }
          if (brk) {
            addLine(brk.midpoint, `${brk.type === "BULLISH_BREAKER" ? "Bull" : "Bear"} Breaker`, brk.type === "BULLISH_BREAKER" ? "#34d399" : "#f87171", 0, 2);
          }
        }
      } else if (mode === "market-structure") {
        const r = await fetch(`${API_URL}/api/v1/pro/market-structure`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol, timeframe, lookback: 200, swing_lookback: 5 }),
        });
        if (r.ok) {
          const d = await r.json();
          (d.structure_labels ?? []).forEach((l: any) => {
            if (!l.time) return;
            const ts = Math.floor(new Date(l.time).getTime() / 1000);
            if (!ts || isNaN(ts)) return;
            const label = l.is_break ? l.break_type : l.label;
            const isBull = l.direction === "BULLISH" || label === "HH" || label === "HL";
            markers.push({
              time: ts,
              position: label === "HL" || label === "LL" ? "belowBar" : "aboveBar",
              color: label === "CHOCH" ? "#a78bfa" : label === "BOS" ? "#3b82f6" : isBull ? "#10b981" : "#ef4444",
              shape: l.is_break ? "circle" : (label === "HL" || label === "LL" ? "arrowUp" : "arrowDown"),
              text: label,
              size: l.is_break ? 2 : 1,
            });
          });
        }
      } else if (mode === "wyckoff") {
        const r = await fetch(`${API_URL}/api/v1/pro/wyckoff`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol, timeframe: htf, limit: 150 }),
        });
        if (r.ok) {
          const d = await r.json();
          if (d.schematic && d.schematic !== "NONE") {
            addLine(d.range_high, `Wyckoff TR High (${d.phase})`, "#10b981", 0, 2);
            addLine(d.range_low, `Wyckoff TR Low (${d.phase})`, "#ef4444", 0, 2);
            if (d.spring_price) addLine(d.spring_price, d.spring_detected ? "🌱 Spring" : "⚡ UTAD", "#a78bfa", 2, 1);
            if (d.effect_projection) addLine(d.effect_projection, "🎯 Effect Target", "#f59e0b", 1, 1);
          }
        }
      } else if (mode === "killzone") {
        const recent = candles.slice(-12);
        addLine(Math.max(...recent.map(c => c.high)), "Session High", "#06b6d4", 2, 1);
        addLine(Math.min(...recent.map(c => c.low)), "Session Low", "#06b6d4", 2, 1);
      } else {
        // full confluence
        const r = await fetch(`${API_URL}/api/v1/pro/full-analysis`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol, timeframe, htf }),
        });
        if (r.ok) {
          const d = await r.json();
          const lv = d.pd_zone?.levels;
          if (lv) {
            addLine(lv.equilibrium, "EQ 50%", "rgba(245,158,11,0.7)", 1, 1);
            addLine(lv.ote_low, "OTE Lo", "rgba(167,139,250,0.65)", 2, 1);
            addLine(lv.ote_high, "OTE Hi", "rgba(167,139,250,0.65)", 2, 1);
          }
          const tp = d.trade_plan;
          if (tp) {
            addLine(tp.entry, `▶ ENTRY (${tp.level_source || "ICT"})`, "#6366f1", 0, 2);
            addLine(tp.stop_loss, "⛔ SL", "#ef4444", 2, 2);
            addLine(tp.tp1, "🎯 TP1", "#10b981", 2, 1);
            addLine(tp.tp2, "🎯 TP2", "#34d399", 2, 1);
          }
        }
      }

      if (markers.length > 0) {
        markers.sort((a, b) => a.time - b.time);
        seriesRef.current.setMarkers(markers);
      }
      chartRef.current?.timeScale().fitContent();
      setStatus("ready");
    } catch (e: any) {
      setError(e.message || "Chart load failed");
      setStatus("error");
    }
  }, [chartReady, symbol, timeframe, htf, mode, clearOverlays, addLine]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const cfg = MODE_META[mode];

  return (
    <div style={{ borderRadius: 16, background: "rgba(255,255,255,0.015)", border: "1px solid rgba(255,255,255,0.08)", overflow: "hidden", marginBottom: 18 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 16px", borderBottom: "1px solid rgba(255,255,255,0.05)", background: "rgba(0,0,0,0.2)", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span>{cfg.icon}</span>
          <span style={{ fontWeight: 800, fontSize: "0.8rem", color: cfg.color }}>{cfg.label}</span>
          <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: "0.7rem", color: "#e2e8f0", background: "rgba(255,255,255,0.06)", padding: "2px 7px", borderRadius: 5 }}>
            {symbol} · {timeframe.toUpperCase()}
          </span>
          {sourceLabel && (
            <span style={{
              fontSize: "0.58rem", fontWeight: 800, padding: "2px 6px", borderRadius: 4,
              background: isSynthetic ? "rgba(239,68,68,0.2)" : "rgba(16,185,129,0.12)",
              color: isSynthetic ? "#fca5a5" : "#34d399",
            }}>
              {isSynthetic ? "⚠️ SIMULATED" : sourceLabel}
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {cfg.legend.map(({ color, label }) => (
            <div key={label} style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <span style={{ width: 8, height: 3, borderRadius: 2, background: color, display: "inline-block" }} />
              <span style={{ fontSize: "0.58rem", color: "var(--text-muted)" }}>{label}</span>
            </div>
          ))}
          <button onClick={loadData} disabled={status === "loading"} style={{ padding: "4px 10px", borderRadius: 6, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", color: "#cbd5e1", fontSize: "0.68rem", fontWeight: 700, cursor: "pointer" }}>
            {status === "loading" ? "⟳" : "↻ Refresh"}
          </button>
        </div>
      </div>

      <div ref={containerRef} style={{ width: "100%", height: height - 54, position: "relative" }}>
        {status === "loading" && (
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(10,14,23,0.45)", zIndex: 10, fontSize: "0.75rem", color: "var(--text-muted)" }}>
            ⟳ Loading {symbol} ({timeframe}) visual overlay…
          </div>
        )}
        {status === "error" && (
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 10, background: "rgba(10,14,23,0.7)", zIndex: 10, fontSize: "0.75rem", color: "#f87171" }}>
            ⚠️ {error}
            <button onClick={loadData} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid #ef4444", background: "rgba(239,68,68,0.12)", color: "#f87171", cursor: "pointer", fontSize: "0.68rem" }}>Retry</button>
          </div>
        )}
      </div>
    </div>
  );
}
