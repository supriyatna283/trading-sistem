"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import {
  createChart,
  IChartApi,
  ISeriesApi,
  CandlestickData,
  Time,
  LineStyle,
  SeriesMarker,
  HistogramData,
  LineData,
  ColorType,
} from "lightweight-charts";
import { formatPrice as fmtPrice, API_URL } from "@/lib/utils";
import { getNYKillzoneUTCRangesForDate } from "@/lib/killzones";
import {
  IndicatorConfig,
  DEFAULT_INDICATOR_CONFIG,
  loadIndicatorConfig,
  saveIndicatorConfig,
  calculateMA,
  calculateRSI,
  calculateMACD,
  calculateBollingerBands,
  calculateATR,
  calculateVWAP,
  calculateVolumeProfile,
  calculateADRConsumedPct,
  IncrementalIndicatorState,
  buildIncrementalState,
  computeTickIndicators,
} from "./chartIndicators";
import {
  DrawingToolMode,
  AnchorPoint,
  DrawingObject,
  loadDrawingsV2,
  saveDrawingsV2,
  snapPriceWithMagnet,
  renderDrawingsOnCanvas,
} from "./chartDrawings";

// ---------------------------------------------------------------
// Prop Types
// ---------------------------------------------------------------
export interface SetupOverlay {
  direction: "BUY" | "SELL";
  entry_low: number;
  entry_high: number;
  stop_loss: number;
  take_profit_1?: number;
  take_profit_2?: number;
  take_profit_3?: number;
}

export interface OrderBlockOverlay {
  type: "BULLISH" | "BEARISH";
  low: number;
  high: number;
  start_index?: number;
  time?: number;
  mitigated?: boolean;
  tested?: boolean;
  status?: string;
  bos_confirmed?: boolean;
}

export interface FVGOverlay {
  type: "BULLISH" | "BEARISH";
  low: number;
  high: number;
  start_index?: number;
  time?: number;
  midpoint?: number;
  fill_pct?: number;
  ce_touched?: boolean;
  status?: string;
}

export interface LiquidityLevelOverlay {
  price: number;
  type: "EQUAL_HIGH" | "EQUAL_LOW";
  swept: boolean;
}

export interface PatternData {
  candle: { pattern: string | null; bullish: boolean; neutral?: boolean; direction?: "bullish" | "bearish" | "neutral" | "none" } | null;
  divergence: { rsi_divergence: boolean; macd_divergence: boolean; type: string; strength: number } | null;
}

export interface StructureMarker {
  time: number;
  label: "BOS" | "CHOCH" | "HH" | "HL" | "LH" | "LL";
  price: number;
}

interface Props {
  symbol?: string;
  data?: any[];
  setup?: SetupOverlay | null;
  orderBlocks?: OrderBlockOverlay[];
  fvgs?: FVGOverlay[];
  structureMarkers?: StructureMarker[];
  autoFetchSMC?: boolean;
  timeframeInterval?: string;
  /** MTF grid: slimmer header, hide indicator/tools bar */
  compactToolbar?: boolean;
  /** Hide duplicate internal timeframe selector when parent renders its own topbar TF buttons */
  hideInternalTimeframes?: boolean;
  /** Optional key levels from SymbolNotesPanel plotted directly onto the chart */
  noteKeyLevels?: { label: string; price: number }[];
  /** Optional provenance passed by parent (e.g. MTF grid) */
  dataSource?: string;
  isSynthetic?: boolean;
  /** Notify parent when timeframe changes via internal chart toolbar */
  onTimeframeChange?: (tf: string) => void;
  /** Notify parent of live price + AutoFib + ADR + Volume Profile + Confluence + SMC state (for ICTContextPanel) */
  onContextChange?: (ctx: {
    lastPrice: number | null;
    fibData: ReturnType<typeof calculateFibonacciAuto>;
    adr?: number;
    atr?: number;
    vpLevels?: { poc: number; vah: number; val: number } | null;
    confluenceZones?: ConfluenceZone[];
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
  }) => void;
}

// Indicator visibility state
interface IndicatorState {
  ema20: boolean;
  ema50: boolean;
  ema200: boolean;
  volume: boolean;
  smcZones: boolean;
  bollingerBands: boolean;
  rsi: boolean;
  macd: boolean;
  autoFib: boolean;
  supportResistance: boolean;
  vwap: boolean;
  volumeProfile: boolean;
  sessions: boolean;
}

type ChartStyle = "candlestick" | "line" | "area";
type CandleTheme = "neon" | "classic" | "ocean" | "monochrome";

const TIMEFRAMES = ["1m", "5m", "15m", "30m", "1h", "2h", "4h", "1d", "1w"];

const CANDLE_THEMES: Record<CandleTheme, any> = {
  neon: {
    upColor: "rgba(34, 197, 94, 0.35)",
    borderUpColor: "#22c55e",
    wickUpColor: "#4ade80",
    downColor: "rgba(239, 68, 68, 0.35)",
    borderDownColor: "#ef4444",
    wickDownColor: "#f87171",
  },
  classic: {
    upColor: "#26a69a",
    borderUpColor: "#26a69a",
    wickUpColor: "#26a69a",
    downColor: "#ef5350",
    borderDownColor: "#ef5350",
    wickDownColor: "#ef5350",
  },
  ocean: {
    upColor: "rgba(14, 165, 233, 0.6)",
    borderUpColor: "#0ea5e9",
    wickUpColor: "#38bdf8",
    downColor: "rgba(249, 115, 22, 0.6)",
    borderDownColor: "#f97316",
    wickDownColor: "#fb923c",
  },
  monochrome: {
    upColor: "transparent",
    borderUpColor: "#d1d5db",
    wickUpColor: "#d1d5db",
    downColor: "#9ca3af",
    borderDownColor: "#9ca3af",
    wickDownColor: "#9ca3af",
  }
};
const WS_RECONNECT_DELAY = 3000;

// localStorage key for persistent drawings
const drawingsStorageKey = (symbol: string) => `chart-drawings-${symbol}`;

// ---------------------------------------------------------------
// Calculation Helpers
// ---------------------------------------------------------------
function formatPrice(val: number): string {
  return fmtPrice(val);
}

function priceLine(
  series: ISeriesApi<"Candlestick"> | ISeriesApi<"Line"> | ISeriesApi<"Area">,
  price: number,
  title: string,
  color: string,
  style: LineStyle = LineStyle.Solid,
  lineWidth: 1 | 2 | 3 | 4 = 1,
) {
  return series.createPriceLine({ price, color, lineStyle: style, lineWidth, axisLabelVisible: true, title });
}

// ── Adaptive lookback per timeframe ──
function fibLookbackForTF(tf: string): number {
  const map: Record<string, number> = {
    "1m": 100, "3m": 90, "5m": 80, "15m": 60, "30m": 60,
    "1h": 50,  "2h": 45, "4h": 40, "6h": 35,
    "1d": 30,  "3d": 25, "1w": 20, "1M": 15,
  };
  return map[tf] ?? 60;
}

// HTF map — one timeframe higher
const HTF_MAP: Record<string, string> = {
  "1m": "5m",  "3m": "15m",  "5m": "15m",  "15m": "1h",
  "30m": "4h", "1h": "4h",   "2h": "4h",   "4h": "1d",
  "6h": "1d",  "1d": "1w",   "3d": "1w",   "1w": "1w",
};

// ──────────────────────────────────────────────────────────────────────
// Auto Fibonacci v2:
//   - Swing detection via proper chronological order:
//       If swingHigh happened AFTER swingLow → bullish → 0%=Low, 100%=High
//       If swingHigh happened BEFORE swingLow → bearish → 0%=High, 100%=Low
//   - Extension levels for TP planning (127.2%, 161.8%, 200%, 261.8%)
//   - Golden zone (0.5–0.618) flagged for highlight
// ──────────────────────────────────────────────────────────────────────
function calculateFibonacciAuto(
  data: any[],
  tf = "1h"
): {
  swingHigh: number;
  swingLow: number;
  swingHighTime?: Time;
  swingLowTime?: Time;
  direction: "UP" | "DOWN";
  levels: { ratio: number; price: number; label: string; color: string; isKey: boolean; isExtension: boolean; isGolden: boolean }[];
} | null {
  if (data.length < 10) return null;
  const lookback = fibLookbackForTF(tf);
  const window = data.slice(-lookback);

  // Find swing high & low indices
  let shIdx = 0, slIdx = 0;
  for (let i = 1; i < window.length; i++) {
    if (window[i].high > window[shIdx].high) shIdx = i;
    if (window[i].low  < window[slIdx].low)  slIdx = i;
  }

  const shNode = window[shIdx];
  const slNode = window[slIdx];
  const swingHigh = shNode.high;
  const swingLow  = slNode.low;
  if (swingHigh <= swingLow) return null;

  // Direction = which swing is MORE RECENT
  // shIdx > slIdx → High formed after Low → price was going UP → bullish retracement
  // shIdx < slIdx → Low formed after High → price was going DOWN → bearish retracement
  const direction: "UP" | "DOWN" = shIdx > slIdx ? "UP" : "DOWN";
  const range = swingHigh - swingLow;

  // Retracement levels (0–100%) + Extension levels (>100%)
  // UP trend:   0% = swingLow, 100% = swingHigh; extensions go ABOVE swingHigh.
  // DOWN trend: 0% = swingHigh, 100% = swingLow; extensions go BELOW swingLow.
  const RATIOS = [
    // Extensions (>100%)
    { r: 2.618, label: "261.8%", isKey: true,  isExtension: true,  isGolden: false, color: "rgba(52,211,153,0.8)" },
    { r: 2.0,   label: "200%",   isKey: false, isExtension: true,  isGolden: false, color: "rgba(52,211,153,0.5)" },
    { r: 1.618, label: "161.8%", isKey: true,  isExtension: true,  isGolden: false, color: "rgba(52,211,153,1.0)" },
    { r: 1.414, label: "141.4%", isKey: false, isExtension: true,  isGolden: false, color: "rgba(52,211,153,0.6)" },
    { r: 1.272, label: "127.2%", isKey: true,  isExtension: true,  isGolden: false, color: "rgba(52,211,153,0.9)" },
    // Retracement levels (0–100%)
    { r:  1.0,   label: "100%",   isKey: false, isExtension: false, isGolden: false, color: "rgba(239,68,68,0.7)"  },
    { r:  0.786, label: "78.6%",  isKey: false, isExtension: false, isGolden: false, color: "rgba(245,158,11,0.6)"  },
    { r:  0.618, label: "61.8%",  isKey: true,  isExtension: false, isGolden: true,  color: "rgba(167,139,250,0.95)" },
    { r:  0.5,   label: "50%",    isKey: true,  isExtension: false, isGolden: true,  color: "rgba(250,204,21,0.95)" },
    { r:  0.382, label: "38.2%",  isKey: true,  isExtension: false, isGolden: false, color: "rgba(16,185,129,0.85)" },
    { r:  0.236, label: "23.6%",  isKey: false, isExtension: false, isGolden: false, color: "rgba(245,158,11,0.55)" },
    { r:  0.0,   label: "0%",     isKey: false, isExtension: false, isGolden: false, color: "rgba(239,68,68,0.7)"  },
  ];

  const levels = RATIOS.map(({ r, label, color, isKey, isExtension, isGolden }) => {
    // CRITICAL FIX:
    // UP impulse (swingLow -> swingHigh):
    //   - Retracements (0 <= r <= 1) pull back DOWN from swingHigh (0% = swingHigh, 61.8%-78.6% = Discount OTE, 100% = swingLow).
    //   - Extensions (r > 1) project targets ABOVE swingHigh (swingLow + r * range).
    // DOWN impulse (swingHigh -> swingLow):
    //   - Retracements (0 <= r <= 1) bounce UP from swingLow (0% = swingLow, 61.8%-78.6% = Premium OTE, 100% = swingHigh).
    //   - Extensions (r > 1) project targets BELOW swingLow (swingHigh - r * range).
    const price = isExtension
      ? (direction === "UP" ? swingLow + r * range : swingHigh - r * range)
      : (direction === "UP" ? swingHigh - r * range : swingLow + r * range);
    return { ratio: r, price, label, color, isKey, isExtension, isGolden };
  });

  return { swingHigh, swingLow, swingHighTime: shNode.time, swingLowTime: slNode.time, direction, levels };
}

// ──────────────────────────────────────────────────────────────────────
// Confluence Zone Engine
//
// Merges LTF Fib, HTF Fib, S/R, and EMA levels that are within
// `threshold` (= 0.3×ATR) of each other into a single "confluence zone".
// Each zone gets a score based on how many distinct sources overlap.
// Zones are returned sorted by score (strongest first).
//
// Score weights:
//   HTF key Fib (61.8, 50, 38.2) = 3 pts each
//   LTF key Fib (61.8, 50, 38.2) = 2 pts each
//   S/R level from backend        = 2 pts each
//   Any non-key Fib level         = 1 pt each
//   HTF extension Fib             = 1.5 pts each
// ──────────────────────────────────────────────────────────────────────
export interface ConfluenceLevel {
  price: number;
  label: string;
  weight: number;
  source: "ltf_fib_key" | "ltf_fib" | "htf_fib_key" | "htf_fib" | "support" | "resistance" | "ob" | "fvg" | "vp";
}

export interface ConfluenceZone {
  priceCenter: number;
  priceHigh: number;
  priceLow: number;
  score: number;
  sources: string[];
  label: string;          // e.g. "⚡ 3× Confluence"
  color: string;          // zone fill color (rgba)
  borderColor: string;    // upper/lower border color
  isMajor: boolean;       // score >= 4
}

function buildConfluenceZones(
  ltfFib: ReturnType<typeof calculateFibonacciAuto>,
  htfFib: ReturnType<typeof calculateFibonacciAuto>,
  srLevels: { supports: number[]; resistances: number[] },
  atr: number,
  obs: OrderBlockOverlay[] = [],
  fvgs: FVGOverlay[] = [],
  vp: { poc: number; vah: number; val: number } | null = null,
): ConfluenceZone[] {
  const threshold = atr * 0.30;  // cluster radius
  if (threshold <= 0) return [];

  // ── Collect all 6 institutional candidate level sources ──
  const candidates: ConfluenceLevel[] = [];

  ltfFib?.levels.forEach(l => {
    if (!l.isExtension && l.ratio > 0 && l.ratio < 1) {
      candidates.push({
        price: l.price,
        label: `Fib ${l.label}`,
        weight: l.isGolden ? 2.5 : l.isKey ? 2 : 1,
        source: l.isKey ? "ltf_fib_key" : "ltf_fib",
      });
    }
  });

  htfFib?.levels
    .filter(l => l.isKey)
    .forEach(l => {
      candidates.push({
        price: l.price,
        label: `HTF Fib ${l.label}`,
        weight: l.isExtension ? 1.5 : 3,
        source: l.isExtension ? "htf_fib" : "htf_fib_key",
      });
    });

  srLevels.supports.slice(0, 5).forEach(p => {
    candidates.push({ price: p, label: "Support", weight: 2, source: "support" });
  });
  srLevels.resistances.slice(0, 5).forEach(p => {
    candidates.push({ price: p, label: "Resistance", weight: 2, source: "resistance" });
  });

  // Active Unmitigated SMC Order Blocks
  obs
    .filter(o => !o.mitigated && o.status !== "INVALIDATED")
    .slice(0, 6)
    .forEach(o => {
      const mid = (o.low + o.high) / 2;
      candidates.push({
        price: mid,
        label: `${o.type === "BULLISH" ? "Bull" : "Bear"} OB`,
        weight: 2.5,
        source: "ob",
      });
    });

  // Active Unfilled SMC Fair Value Gaps (CE midpoint)
  fvgs
    .filter(f => f.status !== "FILLED" && (f.fill_pct ?? 0) < 95)
    .slice(0, 6)
    .forEach(f => {
      const ce = f.midpoint ?? (f.low + f.high) / 2;
      candidates.push({
        price: ce,
        label: `${f.type === "BULLISH" ? "Bull" : "Bear"} FVG`,
        weight: 2,
        source: "fvg",
      });
    });

  // Volume Profile (POC, VAH, VAL)
  if (vp) {
    if (vp.poc > 0) candidates.push({ price: vp.poc, label: "VP POC", weight: 2.5, source: "vp" });
    if (vp.vah > 0) candidates.push({ price: vp.vah, label: "VP VAH", weight: 1.5, source: "vp" });
    if (vp.val > 0) candidates.push({ price: vp.val, label: "VP VAL", weight: 1.5, source: "vp" });
  }

  if (candidates.length === 0) return [];

  // ── Greedy clustering: merge candidates within `threshold` ──
  const sorted = [...candidates].sort((a, b) => a.price - b.price);
  const clusters: ConfluenceLevel[][] = [];
  let current: ConfluenceLevel[] = [sorted[0]];

  for (let i = 1; i < sorted.length; i++) {
    const last = current[current.length - 1];
    if (sorted[i].price - last.price <= threshold) {
      current.push(sorted[i]);
    } else {
      clusters.push(current);
      current = [sorted[i]];
    }
  }
  clusters.push(current);

  // ── Build ConfluenceZone from each cluster ──
  const zones: ConfluenceZone[] = clusters
    .filter(c => c.length >= 2)           // single level = not a confluence zone
    .map(c => {
      const prices = c.map(l => l.price);
      const priceCenter = prices.reduce((a, b) => a + b, 0) / prices.length;
      const priceHigh = Math.max(...prices) + threshold * 0.25;
      const priceLow  = Math.min(...prices) - threshold * 0.25;
      const score = c.reduce((sum, l) => sum + l.weight, 0);
      const uniqueSources = [...new Set(c.map(l => l.label))];
      const isMajor = score >= 4;

      // Color: gold for major zones, cyan for regular
      const alpha = Math.min(0.18, 0.06 + score * 0.02);
      const color = isMajor
        ? `rgba(250,204,21,${alpha})`
        : `rgba(99,179,237,${alpha})`;
      const borderColor = isMajor
        ? `rgba(250,204,21,${Math.min(0.75, 0.35 + score * 0.06)})`
        : `rgba(99,179,237,${Math.min(0.6, 0.25 + score * 0.05)})`;

      const emoji = isMajor ? "⚡" : "◈";
      const label = `${emoji} ${c.length}× Confluence`;

      return { priceCenter, priceHigh, priceLow, score, sources: uniqueSources, label, color, borderColor, isMajor };
    })
    .sort((a, b) => b.score - a.score);   // strongest first

  return zones;
}

// ---------------------------------------------------------------
export default function TradingViewChart({
  symbol = "BTCUSDT",
  data,
  setup,
  orderBlocks = [],
  fvgs = [],
  structureMarkers = [],
  autoFetchSMC = false,
  timeframeInterval = "1h",
  compactToolbar = false,
  hideInternalTimeframes = false,
  noteKeyLevels = [],
  dataSource: propDataSource,
  isSynthetic: propIsSynthetic,
  onTimeframeChange,
  onContextChange,
}: Props) {
  // Main chart container
  const mainContainerRef = useRef<HTMLDivElement>(null);
  const rsiContainerRef = useRef<HTMLDivElement>(null);
  const macdContainerRef = useRef<HTMLDivElement>(null);

  const chartRef = useRef<IChartApi | null>(null);
  const rsiChartRef = useRef<IChartApi | null>(null);
  const macdChartRef = useRef<IChartApi | null>(null);

  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lineSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const areaSeriesRef = useRef<ISeriesApi<"Area"> | null>(null);

  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ema20SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const ema50SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const ema200SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);

  // Bollinger Bands
  const bbUpperRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbMiddleRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbLowerRef = useRef<ISeriesApi<"Line"> | null>(null);

  // Session VWAP + Volume Profile (POC/VAH/VAL)
  const vwapSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const vpLinesRef = useRef<any[]>([]);

  // RSI pane
  const rsiSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  // MACD pane
  const macdLineRef = useRef<ISeriesApi<"Line"> | null>(null);
  const macdSignalRef = useRef<ISeriesApi<"Line"> | null>(null);
  const macdHistRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  // Auto Fibonacci price lines on main chart
  const autoFibLinesRef = useRef<any[]>([]);
  const autoFibDataRef = useRef<ReturnType<typeof calculateFibonacciAuto>>(null);
  // HTF Fibonacci price lines
  const htfFibLinesRef = useRef<any[]>([]);
  const htfFibDataRef = useRef<ReturnType<typeof calculateFibonacciAuto>>(null);
  const [htfFibLoading, setHtfFibLoading] = useState(false);
  // Confluence Zone Engine — price line handles for the zone borders
  const confluenceLinesRef = useRef<any[]>([]);
  const [confluenceZones, setConfluenceZones] = useState<ConfluenceZone[]>([]);

  // ── ICT Canvas Overlay ───────────────────────────────────────────────────
  // A transparent <canvas> overlaid on the chart (z-index 5, pointer-events none)
  // that draws: OB boxes, FVG+CE boxes, Kill Zone shading, Sweep markers.
  // All state values are mirrored to refs so the draw fn stays stable (empty deps).
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // Mirror mutable state to refs so redrawCanvasOverlay can read them without
  // becoming a dependency and causing subscribeVisibleLogicalRangeChange to re-fire.
  const effectiveOBsRef   = useRef<OrderBlockOverlay[]>([]);
  const effectiveFVGsRef  = useRef<FVGOverlay[]>([]);
  const indicatorsRef     = useRef<IndicatorState | null>(null);
  const timeframeRef      = useRef<string>("1h");

  const wsRef = useRef<WebSocket | null>(null);
  const wsReconnectRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const wsDestroyedRef = useRef(false);
  const priceLineRefs = useRef<any[]>([]);
  const chartDataRef = useRef<any[]>([]);

  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [timeframe, setTimeframe] = useState(timeframeInterval);
  const [candleSource, setCandleSource] = useState<string>(propDataSource || "okx");
  const [isSyntheticData, setIsSyntheticData] = useState<boolean>(!!propIsSynthetic);
  const syncMarkersRef = useRef<() => void>(() => {});
  const onContextChangeRef = useRef(onContextChange);
  onContextChangeRef.current = onContextChange;
  const [smcData, setSmcData] = useState<{ orderBlocks: OrderBlockOverlay[]; fvgs: FVGOverlay[] } | null>(null);
  const [smcStructure, setSmcStructure] = useState<StructureMarker[]>([]);
  const [smcLiquidity, setSmcLiquidity] = useState<LiquidityLevelOverlay[]>([]);
  const [smcPattern, setSmcPattern] = useState<PatternData>({ candle: null, divergence: null });
  const [wsStatus, setWsStatus] = useState<"connecting" | "live" | "disconnected">("connecting");
  const [chartStyle, setChartStyle] = useState<ChartStyle>("candlestick");
  const chartStyleRef = useRef<ChartStyle>("candlestick");
  chartStyleRef.current = chartStyle;
  const [indicators, setIndicators] = useState<IndicatorState>({
    ema20: false, ema50: false, ema200: true, volume: false,
    smcZones: true,  // ICT Overlay (OB, FVG, Sweep) — on by default
    bollingerBands: false,
    rsi: true,   // RSI — signal generator, on by default
    macd: true,  // MACD — signal generator, on by default
    autoFib: true, // Auto Fibonacci — signal generator, on by default
    supportResistance: false,
    vwap: false,
    volumeProfile: false,
    sessions: false,
  });

  const [tooltip, setTooltip] = useState<{
    open: number; high: number; low: number; close: number;
    volume: number; time: string; direction: "up" | "down";
    changeAbs: number; changePct: number;
  } | null>(null);

  const [candleTheme, setCandleTheme] = useState<CandleTheme>("neon");
  const [countdown, setCountdown] = useState("");
  const [srLevels, setSrLevels] = useState<{ supports: number[]; resistances: number[] }>({ supports: [], resistances: [] });
  const [atrValue, setAtrValue] = useState(0);
  const [vpLevels, setVpLevels] = useState<{ poc: number; vah: number; val: number } | null>(null);
  const [retryTrigger, setRetryTrigger] = useState(0);

  // Customizable Indicator Parameters (EMA/SMA periods, RSI, MACD, BB)
  const [indConfig, setIndConfig] = useState<IndicatorConfig>(DEFAULT_INDICATOR_CONFIG);
  const indConfigRef = useRef<IndicatorConfig>(DEFAULT_INDICATOR_CONFIG);
  indConfigRef.current = indConfig;
  const [showIndSettings, setShowIndSettings] = useState(false);
  const wsIndStateRef = useRef<IncrementalIndicatorState | null>(null);
  const adrRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    setIndConfig(loadIndicatorConfig());
  }, []);

  // Full Interactive Drawing Engine state (Trendline, Rectangle, Fib, Long/Short Pos, Ruler, Text, H-Line)
  const [drawingMode, setDrawingMode] = useState<DrawingToolMode>("none");
  const [magnetMode, setMagnetMode] = useState(false);
  const [drawings, setDrawings] = useState<DrawingObject[]>([]);
  const [undoStack, setUndoStack] = useState<DrawingObject[][]>([]);
  const [redoStack, setRedoStack] = useState<DrawingObject[][]>([]);
  const [pendingAnchor, setPendingAnchor] = useState<AnchorPoint | null>(null);
  const [textModalPoint, setTextModalPoint] = useState<AnchorPoint | null>(null);
  const [textModalInput, setTextModalInput] = useState("");

  // Refs for stable event listeners (zero chart rebuilds on mode change)
  const drawingModeRef = useRef<DrawingToolMode>("none");
  const magnetModeRef = useRef<boolean>(false);
  const drawingsRef = useRef<DrawingObject[]>([]);
  const pendingAnchorRef = useRef<AnchorPoint | null>(null);
  const previewCursorRef = useRef<AnchorPoint | null>(null);
  drawingModeRef.current = drawingMode;
  magnetModeRef.current = magnetMode;
  drawingsRef.current = drawings;
  pendingAnchorRef.current = pendingAnchor;

  const drawingsCount = drawings.length;

  // Load persisted drawings on symbol change
  useEffect(() => {
    const loaded = loadDrawingsV2(symbol);
    setDrawings(loaded);
    drawingsRef.current = loaded;
    setUndoStack([]);
    setRedoStack([]);
    setPendingAnchor(null);
  }, [symbol]);

  const commitDrawings = useCallback((next: DrawingObject[]) => {
    setUndoStack(prev => [...prev.slice(-29), drawingsRef.current]);
    setRedoStack([]);
    setDrawings(next);
    drawingsRef.current = next;
    saveDrawingsV2(symbol, next);
  }, [symbol]);

  const handleUndo = useCallback(() => {
    setUndoStack(prev => {
      if (prev.length === 0) return prev;
      const previous = prev[prev.length - 1];
      setRedoStack(r => [...r, drawingsRef.current]);
      setDrawings(previous);
      drawingsRef.current = previous;
      saveDrawingsV2(symbol, previous);
      return prev.slice(0, -1);
    });
  }, [symbol]);

  const handleRedo = useCallback(() => {
    setRedoStack(prev => {
      if (prev.length === 0) return prev;
      const nextState = prev[prev.length - 1];
      setUndoStack(u => [...u, drawingsRef.current]);
      setDrawings(nextState);
      drawingsRef.current = nextState;
      saveDrawingsV2(symbol, nextState);
      return prev.slice(0, -1);
    });
  }, [symbol]);

  // Active series helper — fixes bug where switching to Line/Area hid all candleSeries price lines
  const getActiveSeries = useCallback((): ISeriesApi<"Candlestick"> | ISeriesApi<"Line"> | ISeriesApi<"Area"> | null => {
    const style = chartStyleRef.current;
    if (style === "line") return lineSeriesRef.current || seriesRef.current;
    if (style === "area") return areaSeriesRef.current || seriesRef.current;
    return seriesRef.current || lineSeriesRef.current || areaSeriesRef.current;
  }, []);

  // ── Countdown Timer (fixes 1w alignment to Monday 00:00 UTC instead of Unix Epoch Thursday) ──
  useEffect(() => {
    const tfMs: Record<string, number> = {
      "1m": 60000, "5m": 300000, "15m": 900000, "30m": 1800000,
      "1h": 3600000, "2h": 7200000, "4h": 14400000, "1d": 86400000, "1w": 604800000,
    };
    const MONDAY_EPOCH_OFFSET_MS = 4 * 86400000; // 1970-01-01 was Thursday; +4 days = Monday 00:00 UTC
    const updateCountdown = () => {
      const ms = tfMs[timeframe] || 3600000;
      const now = Date.now();
      const offset = timeframe === "1w" ? MONDAY_EPOCH_OFFSET_MS : 0;
      const currentCandleStart = Math.floor((now - offset) / ms) * ms + offset;
      const nextCandleStart = currentCandleStart + ms;
      const remaining = Math.max(0, Math.floor((nextCandleStart - now) / 1000));
      const d = Math.floor(remaining / 86400);
      const h = Math.floor((remaining % 86400) / 3600);
      const m = Math.floor((remaining % 3600) / 60);
      const s = remaining % 60;
      let str = "";
      if (d > 0) str += `${d}d `;
      if (h > 0 || d > 0) str += `${h}h `;
      str += `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
      setCountdown(str);
    };
    updateCountdown();
    const timer = setInterval(updateCountdown, 1000);
    return () => clearInterval(timer);
  }, [timeframe]);

  // ── Keyboard shortcuts (ESC cancel, Ctrl+Z undo, Ctrl+Y redo) & Custom Events ──
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "Escape") {
        setDrawingMode("none");
        setPendingAnchor(null);
        setTextModalPoint(null);
        previewCursorRef.current = null;
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))) {
        e.preventDefault();
        handleRedo();
      }
    };

    const handleHighlightSMC = () => {
      setIndicators(prev => ({ ...prev, smcZones: true }));
      if (chartRef.current) {
        chartRef.current.timeScale().scrollToPosition(10, true);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("chart:highlightSMC", handleHighlightSMC);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("chart:highlightSMC", handleHighlightSMC);
    };
  }, [handleUndo, handleRedo]);

  useEffect(() => { setTimeframe(timeframeInterval); }, [timeframeInterval]);

  // ── Effective overlays ──
  const effectiveOBs = orderBlocks.length > 0 ? orderBlocks : (smcData?.orderBlocks ?? []);
  const effectiveFVGs = fvgs.length > 0 ? fvgs : (smcData?.fvgs ?? []);
  const effectiveMarkers = structureMarkers.length > 0 ? structureMarkers : smcStructure;

  // Keep refs in sync so redrawCanvasOverlay (stable callback, [] deps) sees fresh data
  effectiveOBsRef.current  = effectiveOBs;
  effectiveFVGsRef.current = effectiveFVGs;
  indicatorsRef.current    = indicators;
  timeframeRef.current     = timeframe;

  // Live context snapshot ref so fast WS ticks never wipe out SMC/VP/Confluence telemetry
  const liveCtxRef = useRef<{
    atr: number;
    vpLevels: { poc: number; vah: number; val: number } | null;
    confluenceZones: ConfluenceZone[];
    smcSummary: { bullOBs: number; bearOBs: number; bullFVGs: number; bearFVGs: number; sweptPools: number; lastStructure: string | null };
    pattern: { candle: string | null; divergence: string | null };
  }>({
    atr: 0,
    vpLevels: null,
    confluenceZones: [],
    smcSummary: { bullOBs: 0, bearOBs: 0, bullFVGs: 0, bearFVGs: 0, sweptPools: 0, lastStructure: null },
    pattern: { candle: null, divergence: null },
  });

  // Reactively rebuild 6-source Confluence Zones whenever SR, SMC, VP, or ATR finishes loading
  useEffect(() => {
    if (compactToolbar) return;
    const zones = atrValue > 0
      ? buildConfluenceZones(autoFibDataRef.current, htfFibDataRef.current, srLevels, atrValue, effectiveOBs, effectiveFVGs, vpLevels).slice(0, 8)
      : [];
    setConfluenceZones(zones);

    const unmitOBs = effectiveOBs.filter(o => !o.mitigated && o.status !== "INVALIDATED");
    const unfillFVGs = effectiveFVGs.filter(f => f.status !== "FILLED" && (f.fill_pct ?? 0) < 95);
    const lastStruct = effectiveMarkers.length > 0 ? effectiveMarkers[effectiveMarkers.length - 1].label : null;
    const candleStr = smcPattern.candle?.pattern
      ? `${smcPattern.candle.bullish ? "Bullish" : "Bearish"} ${smcPattern.candle.pattern.replace("_", " ")}`
      : null;
    const divStr = smcPattern.divergence?.type && smcPattern.divergence.type !== "none"
      ? `${smcPattern.divergence.type} divergence`
      : null;

    const smcSummary = {
      bullOBs: unmitOBs.filter(o => o.type === "BULLISH").length,
      bearOBs: unmitOBs.filter(o => o.type === "BEARISH").length,
      bullFVGs: unfillFVGs.filter(f => f.type === "BULLISH").length,
      bearFVGs: unfillFVGs.filter(f => f.type === "BEARISH").length,
      sweptPools: smcLiquidity.filter(l => l.swept).length,
      lastStructure: lastStruct,
    };
    const pattern = { candle: candleStr, divergence: divStr };

    liveCtxRef.current = { atr: atrValue, vpLevels, confluenceZones: zones, smcSummary, pattern };
    const latestClose = chartDataRef.current.length > 0
      ? chartDataRef.current[chartDataRef.current.length - 1].close
      : null;
    if (latestClose !== null) {
      onContextChangeRef.current?.({
        lastPrice: latestClose,
        fibData: autoFibDataRef.current,
        adr: adrRef.current,
        ...liveCtxRef.current,
      });
    }
  }, [compactToolbar, srLevels, effectiveOBs, effectiveFVGs, effectiveMarkers, smcLiquidity, smcPattern, vpLevels, atrValue, htfFibLoading]);

  // ── Fetch SMC ──
  const fetchSMC = useCallback(async (sym: string, tf: string) => {
    if (!autoFetchSMC) return;
    try {
      const [smcRes, structRes, patRes] = await Promise.all([
        fetch(`${API_URL}/api/v1/analysis/smc/${sym}?timeframe=${tf}&demo=false`).then(r => r.json()),
        fetch(`${API_URL}/api/v1/analysis/structure/${sym}?timeframe=${tf}&demo=false`).then(r => r.json()),
        fetch(`${API_URL}/api/v1/analysis/patterns/${sym}?timeframe=${tf}&demo=false`).then(r => r.json()).catch(() => null),
      ]);
      if (smcRes?.is_synthetic || structRes?.is_synthetic) {
        setIsSyntheticData(true);
        setCandleSource("synthetic");
        setSmcData({ orderBlocks: [], fvgs: [] });
        setSmcLiquidity([]);
        setSmcPattern({ candle: null, divergence: null });
        setSmcStructure([]);
        return;
      }
      const obs: OrderBlockOverlay[] = (smcRes?.order_blocks ?? []).map((ob: any) => ({
        type: ob.type,
        low: ob.low,
        high: ob.high,
        mitigated: ob.mitigated,
        tested: ob.tested,
        status: ob.status,
        bos_confirmed: ob.bos_confirmed,
        start_index: typeof ob.index === "number" ? ob.index : undefined,
        time: ob.time ? Math.floor(new Date(ob.time).getTime() / 1000) : undefined,
      }));
      const fvgsData: FVGOverlay[] = (smcRes?.fvgs ?? []).map((f: any) => ({
        type: f.type,
        low: f.low,
        high: f.high,
        midpoint: f.midpoint,
        fill_pct: f.fill_pct,
        ce_touched: f.ce_touched,
        status: f.status,
        start_index: typeof f.index === "number" ? f.index : undefined,
        time: f.time ? Math.floor(new Date(f.time).getTime() / 1000) : undefined,
      }));
      setSmcData({ orderBlocks: obs, fvgs: fvgsData });
      const liq: LiquidityLevelOverlay[] = (smcRes?.liquidity_levels ?? []).map((l: any) => ({
        price: l.price, type: l.type, swept: !!l.swept,
      }));
      setSmcLiquidity(liq);
      setSmcPattern({
        candle: patRes?.candle_pattern ?? null,
        divergence: patRes?.divergence ?? null,
      });
      const markers: StructureMarker[] = (structRes?.structure_labels ?? [])
        .filter((l: any) => Boolean(l.time))
        .map((l: any) => ({
          time: new Date(l.time).getTime(),
          label: l.label,
          price: l.price ?? 0,
        }));
      setSmcStructure(markers);
    } catch (e) { console.warn("SMC fetch failed:", e); }
  }, [autoFetchSMC]);

  // ── Fetch S/R levels — also re-fetched when timeframe changes ──
  const fetchSR = useCallback(async (sym: string, tf: string) => {
    try {
      const res = await fetch(`${API_URL}/api/v1/market-intel/support-resistance/${sym}?timeframe=${tf}`);
      const d = await res.json();
      setSrLevels({
        supports: d.supports || [],
        resistances: d.resistances || [],
      });
    } catch (e) { console.warn("S/R fetch failed:", e); }
  }, []);

  // Re-fetch S/R when timeframe changes (not just on mount)
  useEffect(() => {
    if (symbol && timeframe) fetchSR(symbol, timeframe);
  }, [symbol, timeframe, fetchSR]);

  // ── Clear price lines from ALL series (prevents orphaned lines across style switches) ──
  const clearPriceLines = () => {
    const allSeries = [seriesRef.current, lineSeriesRef.current, areaSeriesRef.current].filter(Boolean);
    priceLineRefs.current.forEach(pl => {
      allSeries.forEach(ser => {
        try { ser?.removePriceLine(pl); } catch (_) { }
      });
    });
    priceLineRefs.current = [];
  };

  // ── Draw annotations (attached to currently ACTIVE visible series + Symbol Notes Key Levels) ──
  const drawAnnotations = useCallback((showSMC = true) => {
    const series = getActiveSeries();
    if (!series) return;

    clearPriceLines();
    const lines: any[] = [];

    // Setup levels
    const s = setup;
    if (s) {
      if (s.stop_loss) lines.push(priceLine(series, s.stop_loss, "⛔ SL", "#ef4444", LineStyle.Dashed, 2));
      if (s.entry_low) lines.push(priceLine(series, s.entry_low, "▶ Entry Lo", "#f59e0b", LineStyle.Solid, 2));
      if (s.entry_high) lines.push(priceLine(series, s.entry_high, "▶ Entry Hi", "#f59e0b", LineStyle.Solid, 1));
      if (s.take_profit_1) lines.push(priceLine(series, s.take_profit_1, "🎯 TP1", "#10b981", LineStyle.Dashed, 1));
      if (s.take_profit_2) lines.push(priceLine(series, s.take_profit_2, "🎯 TP2", "#34d399", LineStyle.Dashed, 1));
      if (s.take_profit_3) lines.push(priceLine(series, s.take_profit_3, "🎯 TP3", "#6ee7b7", LineStyle.Dashed, 1));
    }

    // Symbol Notes Key Levels plotted directly on chart
    if (noteKeyLevels && noteKeyLevels.length > 0) {
      noteKeyLevels.forEach(kl => {
        if (!kl || typeof kl.price !== "number" || isNaN(kl.price) || kl.price <= 0) return;
        const u = (kl.label || "").toUpperCase();
        const clr = u.includes("S") || u.includes("SUP") ? "#22c55e"
          : u.includes("R") || u.includes("RES") || u.includes("TP") ? "#ef4444"
          : "#38bdf8";
        lines.push(priceLine(series, kl.price, `📝 ${kl.label}`, clr, LineStyle.Dotted, 1));
      });
    }

    // S/R lines
    if (indicators.supportResistance) {
      srLevels.supports.slice(0, 3).forEach((sv, i) => {
        lines.push(priceLine(series, sv, `S${i + 1}`, "rgba(34,197,94,0.6)", LineStyle.Dashed, 1));
      });
      srLevels.resistances.slice(0, 3).forEach((r, i) => {
        lines.push(priceLine(series, r, `R${i + 1}`, "rgba(239,68,68,0.6)", LineStyle.Dashed, 1));
      });
    }

    // Re-attach Volume Profile lines to active series
    if (indicators.volumeProfile && vpLevels) {
      lines.push(priceLine(series, vpLevels.poc, "POC", "#f59e0b", LineStyle.Solid, 2));
      lines.push(priceLine(series, vpLevels.vah, "VAH", "rgba(34,197,94,0.65)", LineStyle.Dashed, 1));
      lines.push(priceLine(series, vpLevels.val, "VAL", "rgba(239,68,68,0.65)", LineStyle.Dashed, 1));
    }

    // Re-attach AutoFib / HTF Fib / Confluence Zones to active series (fixes toggle OFF & Line/Area switch!)
    if (indicators.autoFib) {
      const fibResult = autoFibDataRef.current;
      const htfFib = htfFibDataRef.current;
      const htfTf = HTF_MAP[timeframe] ?? "1d";
      const majorZones = confluenceZones.filter(z => z.isMajor);

      if (fibResult) {
        fibResult.levels.forEach(lvl => {
          const insideMajor = majorZones.some(z => lvl.price >= z.priceLow && lvl.price <= z.priceHigh);
          const lineWidth: 1 | 2 | 3 | 4 = lvl.isKey ? 2 : 1;
          const lineStyle = lvl.isExtension ? LineStyle.Dashed : lvl.isKey ? LineStyle.Solid : LineStyle.Dashed;
          lines.push(series.createPriceLine({
            price: lvl.price,
            color: lvl.color,
            lineStyle,
            lineWidth,
            axisLabelVisible: !insideMajor,
            title: insideMajor ? "" : `${lvl.isExtension ? "🎯 " : ""}Fib ${lvl.label}`,
          }));
        });
      }

      if (htfFib) {
        htfFib.levels.filter(l => l.isKey).forEach(lvl => {
          const insideMajor = majorZones.some(z => lvl.price >= z.priceLow && lvl.price <= z.priceHigh);
          const htfColor = lvl.isExtension
            ? lvl.color.replace(/,[\d.]+\)/, ",0.45)")
            : lvl.isGolden ? "rgba(250,204,21,0.35)" : lvl.color.replace(/,[\d.]+\)/, ",0.30)");
          lines.push(series.createPriceLine({
            price: lvl.price,
            color: htfColor,
            lineStyle: LineStyle.LargeDashed,
            lineWidth: 1,
            axisLabelVisible: !insideMajor,
            title: insideMajor ? "" : `HTF ${lvl.isExtension ? "🎯" : ""} Fib ${lvl.label} (${htfTf})`,
          }));
        });
      }

      confluenceZones.slice(0, 8).forEach(zone => {
        lines.push(series.createPriceLine({
          price: zone.priceHigh,
          color: zone.borderColor,
          lineStyle: zone.isMajor ? LineStyle.Solid : LineStyle.Dashed,
          lineWidth: zone.isMajor ? 2 : 1,
          axisLabelVisible: true,
          title: zone.label,
        }));
        lines.push(series.createPriceLine({
          price: zone.priceLow,
          color: zone.borderColor,
          lineStyle: zone.isMajor ? LineStyle.Solid : LineStyle.Dashed,
          lineWidth: 1,
          axisLabelVisible: false,
          title: "",
        }));
      });
    }

    if (showSMC) {
      smcLiquidity.slice(0, 8).forEach((liq) => {
        const color = liq.type === "EQUAL_HIGH" ? "rgba(239,68,68,0.55)" : "rgba(34,197,94,0.55)";
        const label = liq.type === "EQUAL_HIGH" ? "EQ High" : "EQ Low";
        lines.push(priceLine(series, liq.price, `${label}${liq.swept ? " · Swept 💧" : ""}`, color, LineStyle.Dotted, 1));
      });
    }

    priceLineRefs.current = lines;
    syncMarkers();
  }, [setup, noteKeyLevels, srLevels, indicators.supportResistance, indicators.volumeProfile, indicators.autoFib, vpLevels, confluenceZones, timeframe, chartStyle, smcLiquidity, getActiveSeries]);

  const syncMarkers = useCallback(() => {
    const series = seriesRef.current || lineSeriesRef.current || areaSeriesRef.current;
    if (!series) return;

    let allMarkers: SeriesMarker<Time>[] = [];

    // 1. Session Markers (only on intraday TFs < 1d)
    if (indicators.sessions && chartDataRef.current.length > 0 && !timeframe.includes("d") && !timeframe.includes("w")) {
      chartDataRef.current.forEach(c => {
        const t = new Date((c.time as number) * 1000);
        const h = t.getUTCHours();
        const m = t.getUTCMinutes();
        if (m === 0) {
          if (h === 0) allMarkers.push({ time: c.time as Time, position: "inBar", color: "rgba(245,158,11,0.7)", shape: "arrowUp", text: "Asia", size: 1 });
          else if (h === 7) allMarkers.push({ time: c.time as Time, position: "inBar", color: "rgba(59,130,246,0.7)", shape: "arrowUp", text: "London", size: 1 });
          else if (h === 12) allMarkers.push({ time: c.time as Time, position: "inBar", color: "rgba(34,197,94,0.7)", shape: "arrowUp", text: "NY", size: 1 });
        }
      });
    }

    // 2. SMC Structure Markers
    if (indicators.smcZones && effectiveMarkers.length > 0) {
      const LABEL_CONFIG: Record<string, { position: "aboveBar" | "belowBar"; color: string; shape: "arrowUp" | "arrowDown" | "circle" }> = {
        BOS: { position: "aboveBar", color: "#f59e0b", shape: "circle" },
        CHOCH: { position: "aboveBar", color: "#a78bfa", shape: "circle" },
        HH: { position: "aboveBar", color: "#10b981", shape: "arrowDown" },
        HL: { position: "belowBar", color: "#34d399", shape: "arrowUp" },
        LH: { position: "aboveBar", color: "#f87171", shape: "arrowDown" },
        LL: { position: "belowBar", color: "#ef4444", shape: "arrowUp" },
      };
      
      const smcMarkers: SeriesMarker<Time>[] = effectiveMarkers
        .filter(m => m.time > 0)
        .map(m => {
          const cfg = LABEL_CONFIG[m.label] ?? { position: "aboveBar" as const, color: "#6b7280", shape: "circle" as const };
          return { time: (m.time / 1000) as Time, position: cfg.position, color: cfg.color, shape: cfg.shape, text: m.label, size: m.label === "BOS" || m.label === "CHOCH" ? 2 : 1 };
        });
      allMarkers = allMarkers.concat(smcMarkers);
    }

    // 3. AutoFib Swing Markers (distinct from Market Structure HH/LL labels)
    if (indicators.autoFib && autoFibDataRef.current) {
      const fib = autoFibDataRef.current;
      if (fib.swingHighTime) allMarkers.push({ time: fib.swingHighTime as Time, position: "aboveBar", color: "#a78bfa", shape: "arrowDown", text: "Fib Hi" });
      if (fib.swingLowTime) allMarkers.push({ time: fib.swingLowTime as Time, position: "belowBar", color: "#a78bfa", shape: "arrowUp", text: "Fib Lo" });
    }

    // 4. Divergence Markers (RSI/MACD)
    if (indicators.smcZones && smcPattern.divergence && (smcPattern.divergence.rsi_divergence || smcPattern.divergence.macd_divergence)) {
      const div = smcPattern.divergence;
      const last = chartDataRef.current[chartDataRef.current.length - 1];
      if (last) {
        allMarkers.push({
          time: last.time as Time,
          position: div.type === "bullish" ? "belowBar" : "aboveBar",
          color: div.type === "bullish" ? "#22c55e" : "#ef4444",
          shape: div.type === "bullish" ? "arrowUp" : "arrowDown",
          text: div.type === "bullish" ? "DIV▲" : "DIV▼",
          size: 2,
        });
      }
    }

    // Sort by time ascending
    allMarkers.sort((a, b) => (a.time as number) - (b.time as number));

    seriesRef.current?.setMarkers([]);
    lineSeriesRef.current?.setMarkers([]);
    areaSeriesRef.current?.setMarkers([]);
    
    if (allMarkers.length > 0) {
      const style = chartStyleRef.current;
      const markerTarget = style === "line" ? lineSeriesRef.current : style === "area" ? areaSeriesRef.current : seriesRef.current;
      markerTarget?.setMarkers(allMarkers);
    }
  }, [indicators.sessions, indicators.smcZones, indicators.autoFib, effectiveMarkers, timeframe, smcPattern]);
  syncMarkersRef.current = syncMarkers;

  useEffect(() => { drawAnnotations(indicators.smcZones); }, [drawAnnotations, indicators.smcZones]);

  // ── ICT + Drawings Canvas Overlay — redraws on scroll, zoom, ResizeObserver & pointer drag ─────
  const redrawCanvasOverlay = useCallback(() => {
    const canvas = overlayCanvasRef.current;
    const chart  = chartRef.current;
    const series = getActiveSeries();
    if (!canvas || !chart || !series) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    const ts   = chart.timeScale();
    const ind  = indicatorsRef.current;
    const obs  = effectiveOBsRef.current;
    const fvgs = effectiveFVGsRef.current;
    const tf   = timeframeRef.current;
    const data = chartDataRef.current;

    // ── 1. Kill Zone vertical shading (NY EST/EDT DST-Aware) ──────────────
    if (ind?.sessions && data.length > 0 && !tf.includes("d") && !tf.includes("w")) {
      const visibleRange = ts.getVisibleLogicalRange();
      if (visibleRange) {
        const fromIdx = Math.max(0, Math.floor(visibleRange.from));
        const toIdx   = Math.min(data.length - 1, Math.ceil(visibleRange.to));
        const seenDays = new Set<number>();

        for (let i = fromIdx; i <= toIdx; i++) {
          const candle = data[i];
          if (!candle) continue;
          const d = new Date((candle.time as number) * 1000);
          const dayStart = Math.floor(d.getTime() / 86400000) * 86400;
          if (seenDays.has(dayStart)) continue;
          seenDays.add(dayStart);

          const kzRanges = getNYKillzoneUTCRangesForDate(d);
          for (const kz of kzRanges) {
            const kzStartTs = dayStart + kz.utcStart * 3600;
            const kzEndTs   = dayStart + kz.utcEnd   * 3600;
            const x1 = ts.timeToCoordinate(kzStartTs as Time);
            const x2 = ts.timeToCoordinate(kzEndTs   as Time);
            if (x1 === null || x2 === null) continue;
            const left  = Math.min(x1, x2);
            const width = Math.abs(x2 - x1);
            if (width < 1) continue;

            ctx.fillStyle = `rgba(${kz.rgb},0.06)`;
            ctx.fillRect(left, 0, width, H);

            ctx.strokeStyle = `rgba(${kz.rgb},0.25)`;
            ctx.lineWidth = 1;
            ctx.setLineDash([3, 4]);
            ctx.beginPath();
            ctx.moveTo(left, 0);
            ctx.lineTo(left, H);
            ctx.stroke();
            ctx.setLineDash([]);

            if (width > 30) {
              ctx.fillStyle = `rgba(${kz.rgb},0.65)`;
              ctx.font = "bold 9px 'Inter', sans-serif";
              ctx.fillText(kz.label, left + 4, 14);
            }
          }
        }
      }
    }

    // ── 2. Order Block boxes (time-anchored to origin candle) ──────────────
    if (ind?.smcZones && obs.length > 0) {
      obs.slice(-10).forEach(ob => {
        const yHi = series.priceToCoordinate(ob.high);
        const yLo = series.priceToCoordinate(ob.low);
        if (yHi === null || yLo === null) return;

        let rawX = ob.time ? ts.timeToCoordinate(ob.time as Time) : null;
        if (rawX === null && typeof ob.start_index === "number") {
          rawX = ts.logicalToCoordinate(ob.start_index as any);
        }
        const xLeft = rawX !== null ? Math.max(0, Math.min(W - 24, rawX)) : 0;
        const boxW  = Math.max(24, W - xLeft);

        const isBull    = ob.type === "BULLISH";
        const mitigated = ob.mitigated ?? false;
        const tested    = ob.status === "TESTED" || (ob.tested ?? false);

        // Strength coloring: unmitigated = solid fill, tested = slightly softer, mitigated = ghost
        const fillAlpha   = mitigated ? 0.04 : tested ? 0.09 : 0.13;
        const borderAlpha = mitigated ? 0.18 : tested ? 0.48 : 0.65;
        const rgb = isBull ? "16,185,129" : "239,68,68";

        const y = Math.min(yHi, yLo);
        const h = Math.max(Math.abs(yHi - yLo), 1);

        // Gradient fill: fade from origin candle L→R
        const grad = ctx.createLinearGradient(xLeft, 0, W, 0);
        grad.addColorStop(0, `rgba(${rgb},${fillAlpha * 1.6})`);
        grad.addColorStop(1, `rgba(${rgb},${fillAlpha * 0.3})`);
        ctx.fillStyle = grad;
        ctx.fillRect(xLeft, y, boxW, h);

        // Border lines (top, bottom, and origin anchor edge)
        ctx.strokeStyle = `rgba(${rgb},${borderAlpha})`;
        ctx.lineWidth   = mitigated ? 0.75 : 1.5;
        ctx.setLineDash(mitigated ? [5, 4] : []);
        ctx.beginPath();
        ctx.moveTo(xLeft, y);     ctx.lineTo(W, y);
        ctx.moveTo(xLeft, y + h); ctx.lineTo(W, y + h);
        if (xLeft > 0) {
          ctx.moveTo(xLeft, y);   ctx.lineTo(xLeft, y + h);
        }
        ctx.stroke();
        ctx.setLineDash([]);

        // Label (anchored at xLeft + 6)
        if (!mitigated && h > 8) {
          ctx.fillStyle = `rgba(${rgb},0.82)`;
          ctx.font      = "bold 10px 'JetBrains Mono', monospace";
          const statusSuffix = tested ? " · Tested" : ob.bos_confirmed ? " · BOS" : "";
          const label   = (isBull ? "📦 Bull OB" : "📦 Bear OB") + statusSuffix;
          ctx.fillText(label, xLeft + 6, y + h / 2 + 4);
        } else if (mitigated && h > 6) {
          ctx.fillStyle = `rgba(${rgb},0.35)`;
          ctx.font      = "9px 'JetBrains Mono', monospace";
          ctx.fillText("mitigated", xLeft + 6, y + h / 2 + 3);
        }
      });
    }

    // ── 3. FVG boxes with 50% CE line (time-anchored to impulse candle) ────
    if (ind?.smcZones && fvgs.length > 0) {
      fvgs.slice(-8).forEach(fvg => {
        const yHi = series.priceToCoordinate(fvg.high);
        const yLo = series.priceToCoordinate(fvg.low);
        if (yHi === null || yLo === null) return;

        let rawX = fvg.time ? ts.timeToCoordinate(fvg.time as Time) : null;
        if (rawX === null && typeof fvg.start_index === "number") {
          rawX = ts.logicalToCoordinate(fvg.start_index as any);
        }
        const xLeft = rawX !== null ? Math.max(0, Math.min(W - 24, rawX)) : 0;
        const boxW  = Math.max(24, W - xLeft);

        const isBull = fvg.type === "BULLISH";
        const rgb    = isBull ? "16,185,129" : "239,68,68";
        const y      = Math.min(yHi, yLo);
        const h      = Math.max(Math.abs(yHi - yLo), 1);
        const yCE    = (yHi + yLo) / 2;

        // Subtle fill
        ctx.fillStyle = `rgba(${rgb},${fvg.ce_touched ? 0.045 : 0.075})`;
        ctx.fillRect(xLeft, y, boxW, h);

        // Dashed border (anchored at xLeft)
        ctx.strokeStyle = `rgba(${rgb},0.40)`;
        ctx.lineWidth   = 1;
        ctx.setLineDash([3, 4]);
        ctx.strokeRect(xLeft, y, boxW, h);
        ctx.setLineDash([]);

        // CE (50% midline) — the key ICT level inside the FVG
        ctx.strokeStyle = `rgba(${rgb},0.75)`;
        ctx.lineWidth   = 1;
        ctx.setLineDash([6, 3]);
        ctx.beginPath();
        ctx.moveTo(xLeft, yCE);
        ctx.lineTo(W, yCE);
        ctx.stroke();
        ctx.setLineDash([]);

        // CE & fill status label
        if (h > 10) {
          ctx.fillStyle = `rgba(${rgb},0.70)`;
          ctx.font      = "bold 9px 'JetBrains Mono', monospace";
          const fvgStatus = fvg.ce_touched
            ? " · CE"
            : fvg.fill_pct && fvg.fill_pct > 0
              ? ` · ${Math.round(fvg.fill_pct)}%`
              : "";
          ctx.fillText(`${isBull ? "▲" : "▼"} FVG${fvgStatus}`, xLeft + 6, y + 11);
          ctx.fillStyle = `rgba(${rgb},0.85)`;
          ctx.fillText("CE", xLeft + 6, yCE - 3);
        }
      });
    }

    // ── 4. Liquidity Sweep 💧 detection ───────────────────────────────────
    // A sweep = wick breaks recent pivot but body closes back inside.
    // Only show on intraday TFs.
    if (ind?.smcZones && data.length > 20 && !tf.includes("1w") && !tf.includes("1M")) {
      const lookback = 20;
      const recent   = data.slice(-lookback);

      for (let i = 5; i < recent.length - 1; i++) {
        const candle = recent[i];
        const prev5  = recent.slice(Math.max(0, i - 5), i);
        if (prev5.length < 3) continue;

        const pivotHigh = Math.max(...prev5.map((c: any) => c.high));
        const pivotLow  = Math.min(...prev5.map((c: any) => c.low));

        const sweepHigh = candle.high > pivotHigh && candle.close < pivotHigh;
        const sweepLow  = candle.low  < pivotLow  && candle.close > pivotLow;

        if (!sweepHigh && !sweepLow) continue;

        const x = ts.timeToCoordinate(candle.time as Time);
        if (x === null) continue;

        const wickY = sweepHigh
          ? series.priceToCoordinate(candle.high)
          : series.priceToCoordinate(candle.low);
        if (wickY === null) continue;

        // Draw 💧 emoji near the wick tip
        ctx.font      = "12px serif";
        ctx.fillStyle = sweepHigh ? "rgba(96,165,250,0.9)" : "rgba(248,113,113,0.9)";
        ctx.fillText("💧", x - 6, sweepHigh ? wickY - 4 : wickY + 14);
      }
    }

    // ── 5. User Interactive Drawings (H-Line, Trendline, Rectangle, Fib, Long/Short Pos, Ruler, Text) ──
    if (!compactToolbar) {
      const preview =
        pendingAnchorRef.current && previewCursorRef.current && drawingModeRef.current !== "none"
          ? { mode: drawingModeRef.current, p1: pendingAnchorRef.current, cursor: previewCursorRef.current }
          : null;
      renderDrawingsOnCanvas(ctx, W, H, chart, series, data, drawingsRef.current, preview);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compactToolbar, getActiveSeries]);

  // Subscribe to scroll/zoom, ResizeObserver (sidebar toggle), and vertical price-scale drag
  useEffect(() => {
    const chart = chartRef.current;
    const container = mainContainerRef.current;
    if (!chart || !container) return;

    chart.timeScale().subscribeVisibleLogicalRangeChange(redrawCanvasOverlay);

    const ro = new ResizeObserver(() => {
      if (!mainContainerRef.current || !overlayCanvasRef.current) return;
      const cw = mainContainerRef.current.clientWidth;
      const ch = mainContainerRef.current.clientHeight;
      if (cw > 0 && ch > 0) {
        overlayCanvasRef.current.width = cw;
        overlayCanvasRef.current.height = ch;
        chart.applyOptions({ width: cw });
        if (rsiContainerRef.current && rsiChartRef.current) rsiChartRef.current.applyOptions({ width: rsiContainerRef.current.clientWidth });
        if (macdContainerRef.current && macdChartRef.current) macdChartRef.current.applyOptions({ width: macdContainerRef.current.clientWidth });
        requestAnimationFrame(redrawCanvasOverlay);
      }
    });
    ro.observe(container);

    // Redraw during vertical price-scale dragging or wheel zoom
    let rafId = 0;
    const scheduleRedraw = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(redrawCanvasOverlay);
    };
    container.addEventListener("pointermove", scheduleRedraw);
    container.addEventListener("wheel", scheduleRedraw, { passive: true });

    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(redrawCanvasOverlay);
      ro.disconnect();
      container.removeEventListener("pointermove", scheduleRedraw);
      container.removeEventListener("wheel", scheduleRedraw);
      if (rafId) cancelAnimationFrame(rafId);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, redrawCanvasOverlay]);

  // Redraw on indicator, data, chartStyle, or drawing changes
  useEffect(() => {
    redrawCanvasOverlay();
  }, [indicators.smcZones, indicators.sessions, effectiveOBs, effectiveFVGs, drawings, pendingAnchor, chartStyle, redrawCanvasOverlay]);



  const toggleIndicator = useCallback((key: keyof IndicatorState) => {
    setIndicators(prev => ({ ...prev, [key]: !prev[key] }));
  }, []);

  // Apply indicator visibility (price-line indicators like AutoFib/HTF/Confluence/VP are handled in drawAnnotations)
  useEffect(() => {
    ema20SeriesRef.current?.applyOptions({ visible: indicators.ema20 });
    ema50SeriesRef.current?.applyOptions({ visible: indicators.ema50 });
    ema200SeriesRef.current?.applyOptions({ visible: indicators.ema200 });
    volumeSeriesRef.current?.applyOptions({ visible: indicators.volume });
    bbUpperRef.current?.applyOptions({ visible: indicators.bollingerBands });
    bbMiddleRef.current?.applyOptions({ visible: indicators.bollingerBands });
    bbLowerRef.current?.applyOptions({ visible: indicators.bollingerBands });
    vwapSeriesRef.current?.applyOptions({ visible: indicators.vwap });

    requestAnimationFrame(() => {
      if (indicators.rsi && rsiContainerRef.current && rsiChartRef.current) {
        rsiChartRef.current.applyOptions({ width: rsiContainerRef.current.clientWidth });
        rsiChartRef.current.timeScale().fitContent();
      }
      if (indicators.macd && macdContainerRef.current && macdChartRef.current) {
        macdChartRef.current.applyOptions({ width: macdContainerRef.current.clientWidth });
        macdChartRef.current.timeScale().fitContent();
      }
    });

    syncMarkers();
  }, [indicators, syncMarkers]);

  // Recompute indicator series whenever user updates IndicatorConfig parameters (EMA/SMA periods, RSI, MACD, BB)
  useEffect(() => {
    const chartData = chartDataRef.current;
    if (!chartData.length) return;
    ema20SeriesRef.current?.setData(calculateMA(chartData, indConfig.maFast, indConfig.maType));
    ema50SeriesRef.current?.setData(calculateMA(chartData, indConfig.maMid, indConfig.maType));
    ema200SeriesRef.current?.setData(calculateMA(chartData, indConfig.maSlow, indConfig.maType));
    const bb = calculateBollingerBands(chartData, indConfig.bbPeriod, indConfig.bbStdDev);
    bbUpperRef.current?.setData(bb.upper);
    bbMiddleRef.current?.setData(bb.middle);
    bbLowerRef.current?.setData(bb.lower);
    if (rsiSeriesRef.current) rsiSeriesRef.current.setData(calculateRSI(chartData, indConfig.rsiPeriod));
    if (macdLineRef.current && macdSignalRef.current && macdHistRef.current) {
      const m = calculateMACD(chartData, indConfig.macdFast, indConfig.macdSlow, indConfig.macdSignal);
      macdLineRef.current.setData(m.macdLine);
      macdSignalRef.current.setData(m.signalLine);
      macdHistRef.current.setData(m.histogram);
    }
    wsIndStateRef.current = buildIncrementalState(chartData, indConfig);
  }, [indConfig]);

  useEffect(() => {
    if (seriesRef.current) {
      seriesRef.current.applyOptions(CANDLE_THEMES[candleTheme]);
    }
  }, [candleTheme]);

  const setupWebSocket = useCallback((sym: string, tf: string) => {
    if (wsReconnectRef.current) { clearTimeout(wsReconnectRef.current); wsReconnectRef.current = null; }
    if (wsRef.current) { wsRef.current.onclose = null; wsRef.current.close(); }
    if (wsDestroyedRef.current) return;

    const bnSymbol = sym.toLowerCase().replace("-", "");

    const tryConnect = (wsUrl: string, fallbackFn?: () => void) => {
      try {
        setWsStatus("connecting");
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;
        let connected = false;
        let receivedData = false;
        let failTimeout: NodeJS.Timeout;

        // If WebSocket doesn't even open within 4s, fallback
        const connectionTimeout = setTimeout(() => {
          if (!connected && fallbackFn) {
            ws.onclose = null;
            ws.close();
            fallbackFn();
          }
        }, 4000);

        ws.onopen = () => {
          connected = true;
          clearTimeout(connectionTimeout);
          
          // Binance accepts subscriptions for invalid symbols but sends no data.
          // Fall back if no message is received within 4s of connecting.
          failTimeout = setTimeout(() => {
            if (!receivedData && fallbackFn) {
              console.warn(`[Chart] No data received from ${wsUrl}, falling back...`);
              ws.onclose = null;
              ws.close();
              fallbackFn();
            }
          }, 4000);
        };

        ws.onmessage = (event) => {
          if (wsDestroyedRef.current) return;
          try {
            const msg = JSON.parse(event.data);
            const k = msg?.k;
            if (!k) return;

            if (!receivedData) {
              receivedData = true;
              clearTimeout(failTimeout);
              setWsStatus("live");
            }

            const tick: CandlestickData<Time> = {
              time: (Math.floor(k.t / 1000)) as Time,
              open: parseFloat(k.o),
              high: parseFloat(k.h),
              low: parseFloat(k.l),
              close: parseFloat(k.c),
            };
            const volValue = parseFloat(k.v);

            seriesRef.current?.update(tick);
            lineSeriesRef.current?.update({ time: tick.time, value: tick.close });
            areaSeriesRef.current?.update({ time: tick.time, value: tick.close });
            volumeSeriesRef.current?.update({
              time: tick.time,
              value: volValue,
              color:
                chartStyleRef.current !== "candlestick"
                  ? tick.close >= tick.open ? "rgba(34,197,94,0.1)" : "rgba(239,68,68,0.1)"
                  : tick.close >= tick.open ? "rgba(34,197,94,0.3)" : "rgba(239,68,68,0.3)",
            });

            // ── O(1) Incremental Realtime Indicator Updates (no full 500-bar recalculation per tick!) ──
            const currentData = chartDataRef.current;
            if (!currentData.length) return;
            const lastIdx = currentData.length - 1;
            const isNewBar = (currentData[lastIdx].time as number) !== (tick.time as number);
            if (!isNewBar) {
              currentData[lastIdx] = { ...currentData[lastIdx], ...tick, volume: volValue };
            } else {
              currentData.push({ ...tick, volume: volValue });
              // Re-snapshot closed-bar state only once per new candle close
              wsIndStateRef.current = buildIncrementalState(currentData, indConfigRef.current);
            }

            const liveInd = indicatorsRef.current;
            const liveTf = timeframeRef.current;
            const incState = wsIndStateRef.current;
            if (incState) {
              const inc = computeTickIndicators(incState, currentData, { ...tick, volume: volValue }, indConfigRef.current);
              if (ema20SeriesRef.current && liveInd?.ema20 && inc.maFast !== null) {
                ema20SeriesRef.current.update({ time: inc.time, value: inc.maFast });
              }
              if (ema50SeriesRef.current && liveInd?.ema50 && inc.maMid !== null) {
                ema50SeriesRef.current.update({ time: inc.time, value: inc.maMid });
              }
              if (ema200SeriesRef.current && liveInd?.ema200 && inc.maSlow !== null) {
                ema200SeriesRef.current.update({ time: inc.time, value: inc.maSlow });
              }
              if (liveInd?.bollingerBands && inc.bb) {
                bbUpperRef.current?.update({ time: inc.time, value: inc.bb.upper });
                bbMiddleRef.current?.update({ time: inc.time, value: inc.bb.middle });
                bbLowerRef.current?.update({ time: inc.time, value: inc.bb.lower });
              }
              if (vwapSeriesRef.current && liveInd?.vwap) {
                vwapSeriesRef.current.update({ time: inc.time, value: inc.vwap });
              }
              if (rsiSeriesRef.current && liveInd?.rsi && inc.rsi !== null) {
                rsiSeriesRef.current.update({ time: inc.time, value: inc.rsi });
              }
              if (macdHistRef.current && macdLineRef.current && macdSignalRef.current && liveInd?.macd && inc.macd) {
                macdHistRef.current.update({ time: inc.time, value: inc.macd.hist, color: inc.macd.histColor });
                macdLineRef.current.update({ time: inc.time, value: inc.macd.line });
                macdSignalRef.current.update({ time: inc.time, value: inc.macd.signal });
              }
            }
            // Auto Fib: check swing update only on new bar or extreme break
            if (liveInd?.autoFib && autoFibDataRef.current && (isNewBar || tick.high > autoFibDataRef.current.swingHigh || tick.low < autoFibDataRef.current.swingLow)) {
              const newFib = calculateFibonacciAuto(currentData, liveTf);
              if (newFib) {
                autoFibDataRef.current = newFib;
                syncMarkersRef.current();
              }
            }
            onContextChangeRef.current?.({
              lastPrice: tick.close,
              fibData: autoFibDataRef.current,
              adr: adrRef.current,
              ...liveCtxRef.current,
            });
          } catch (e) { console.warn("WS message parse error:", e); }
        };

        ws.onerror = () => { setWsStatus("disconnected"); };
        ws.onclose = () => {
          clearTimeout(failTimeout);
          setWsStatus("disconnected");
          if (!connected && fallbackFn) {
            // Closed before open → symbol not on this exchange, try fallback
            fallbackFn();
          } else if (!wsDestroyedRef.current) {
            wsReconnectRef.current = setTimeout(() => tryConnect(wsUrl, fallbackFn), WS_RECONNECT_DELAY);
          }
        };
      } catch (err) { console.error("WS init failed:", err); setWsStatus("disconnected"); }
    };

    // Start polling backend as last-resort live update (for OKX-only tokens)
    const startBackendPolling = () => {
      setWsStatus("live"); // treat polling as "live" for UX
      const poll = async () => {
        if (wsDestroyedRef.current) return;
        try {
          const res = await fetch(`${API_URL}/api/v1/market/candles/${sym}?timeframe=${tf}&limit=2`);
          const json = await res.json();
          if (wsDestroyedRef.current) return;
          const candles = json.candles ?? [];
          if (candles.length > 0) {
            const last = candles[candles.length - 1];
            const tick: CandlestickData<Time> = {
              time: (new Date(last.open_time).getTime() / 1000) as Time,
              open: parseFloat(last.open),
              high: parseFloat(last.high),
              low: parseFloat(last.low),
              close: parseFloat(last.close),
            };
            seriesRef.current?.update(tick);
            lineSeriesRef.current?.update({ time: tick.time, value: tick.close });
            areaSeriesRef.current?.update({ time: tick.time, value: tick.close });
          }
        } catch (_) {}
        if (!wsDestroyedRef.current) {
          wsReconnectRef.current = setTimeout(poll, 10000); // poll every 10s
        }
      };
      poll();
    };

    // Try: Binance Spot WS -> Binance Futures WS -> Backend Polling
    const spotUrl = `wss://stream.binance.com:9443/ws/${bnSymbol}@kline_${tf}`;
    const futuresUrl = `wss://fstream.binance.com/ws/${bnSymbol}@kline_${tf}`;

    tryConnect(spotUrl, () => {
      // Spot failed, try futures
      tryConnect(futuresUrl, () => {
        // Both Binance WS failed, use backend polling for OKX symbols (HYPE etc.)
        console.info(`[Chart] ${sym} not on Binance WS - using backend polling for live updates`);
        startBackendPolling();
      });
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Chart config ──
  const chartOptions = {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: "transparent" },
      textColor: "#8b95a9",
      fontFamily: "'Inter', sans-serif",
      fontSize: 11,
    },
    watermark: {
      visible: true,
      text: symbol,
      color: "rgba(255,255,255,0.03)",
      fontSize: 60,
      fontFamily: "'Inter', sans-serif",
      fontStyle: "bold",
      horzAlign: "center",
      vertAlign: "center",
    },
    grid: {
      vertLines: { color: "rgba(42, 49, 66, 0.25)" },
      horzLines: { color: "rgba(42, 49, 66, 0.25)" },
    },
    crosshair: {
      mode: 0,
      vertLine: { color: "rgba(59, 130, 246, 0.3)", width: 1, style: 2 },
      horzLine: { color: "rgba(59, 130, 246, 0.3)", width: 1, style: 2, labelBackgroundColor: "#3b82f6" },
    },
    rightPriceScale: {
      borderColor: "rgba(42, 49, 66, 0.4)",
      scaleMargins: { top: 0.05, bottom: 0.15 },
    },
    timeScale: {
      borderColor: "rgba(42, 49, 66, 0.4)",
      timeVisible: true,
      secondsVisible: false,
      minBarSpacing: 3,
    },
    handleScroll: { mouseWheel: true, pressedMouseMove: true },
    handleScale: { axisPressedMouseMove: true, mouseWheel: true },
  };

  // ── Main Chart + Sub-pane init ──
  useEffect(() => {
    if (!symbol) return;
    if (!mainContainerRef.current) return;
    wsDestroyedRef.current = false;
    setHasError(false);
    let isCancelled = false;

    if (chartRef.current) { try { chartRef.current.remove(); } catch (_) {} chartRef.current = null; }
    if (rsiChartRef.current) { try { rsiChartRef.current.remove(); } catch (_) {} rsiChartRef.current = null; }
    if (macdChartRef.current) { try { macdChartRef.current.remove(); } catch (_) {} macdChartRef.current = null; }
    autoFibLinesRef.current = [];
    autoFibDataRef.current = null;
    htfFibLinesRef.current = [];
    htfFibDataRef.current = null;
    confluenceLinesRef.current = [];
    vpLinesRef.current = [];
    setConfluenceZones([]);
    setVpLevels(null);

    const chart = createChart(mainContainerRef.current, chartOptions as any);

    const candleSeries = chart.addCandlestickSeries({
      upColor: "rgba(34, 197, 94, 0.35)",
      downColor: "#ef4444",
      borderUpColor: "#22c55e",
      borderDownColor: "#ef4444",
      wickUpColor: "#4ade80",
      wickDownColor: "#f87171",
      visible: chartStyle === "candlestick",
    });

    const lineSeries = chart.addLineSeries({
      color: "#60a5fa",
      lineWidth: 2,
      lastValueVisible: true,
      priceLineVisible: true,
      crosshairMarkerVisible: true,
      visible: chartStyle === "line",
    });

    const areaSeries = chart.addAreaSeries({
      lineColor: "#60a5fa",
      lineWidth: 2,
      topColor: "rgba(96,165,250,0.28)",
      bottomColor: "rgba(96,165,250,0.02)",
      lastValueVisible: true,
      priceLineVisible: false,
      crosshairMarkerVisible: true,
      visible: chartStyle === "area",
    });

    const volumeSeries = chart.addHistogramSeries({
      color: "#26a69a", priceFormat: { type: "volume" }, priceScaleId: "",
    });
    chart.priceScale("").applyOptions({ visible: false, scaleMargins: { top: 0.85, bottom: 0 } });

    const ema20Series = chart.addLineSeries({ color: "rgba(59,130,246,0.9)", lineWidth: 1, crosshairMarkerVisible: false });
    const ema50Series = chart.addLineSeries({ color: "rgba(245,158,11,0.9)", lineWidth: 1, crosshairMarkerVisible: false, visible: false });
    const ema200Series = chart.addLineSeries({ color: "rgba(236,72,153,0.9)", lineWidth: 2, crosshairMarkerVisible: false });

    const bbUpper = chart.addLineSeries({ color: "rgba(147,51,234,0.5)", lineWidth: 1, crosshairMarkerVisible: false, visible: false });
    const bbMiddle = chart.addLineSeries({ color: "rgba(147,51,234,0.3)", lineWidth: 1, crosshairMarkerVisible: false, lineStyle: LineStyle.Dashed, visible: false });
    const bbLower = chart.addLineSeries({ color: "rgba(147,51,234,0.5)", lineWidth: 1, crosshairMarkerVisible: false, visible: false });

    const vwapSeries = chart.addLineSeries({ color: "rgba(96,165,250,0.9)", lineWidth: 1, crosshairMarkerVisible: false, visible: false });

    chartRef.current = chart;
    seriesRef.current = candleSeries;
    lineSeriesRef.current = lineSeries;
    areaSeriesRef.current = areaSeries;
    volumeSeriesRef.current = volumeSeries;
    ema20SeriesRef.current = ema20Series;
    ema50SeriesRef.current = ema50Series;
    ema200SeriesRef.current = ema200Series;
    bbUpperRef.current = bbUpper;
    bbMiddleRef.current = bbMiddle;
    bbLowerRef.current = bbLower;
    vwapSeriesRef.current = vwapSeries;

    // ── RSI Sub-Chart (skipped in compactToolbar / MTF Grid to cut 24→8 instances!) ──
    let rsiChart: IChartApi | null = null;
    let rsiSeries: ISeriesApi<"Line"> | null = null;

    if (!compactToolbar && rsiContainerRef.current) {
      rsiChart = createChart(rsiContainerRef.current, {
        ...chartOptions as any,
        rightPriceScale: { borderColor: "rgba(42,49,66,0.4)", scaleMargins: { top: 0.1, bottom: 0.1 } },
        timeScale: { visible: false },
        watermark: { visible: false },
      });

      rsiSeries = rsiChart.addLineSeries({
        color: "#f59e0b", lineWidth: 2,
        priceFormat: { type: "custom", minMove: 0.01, formatter: (p: number) => p.toFixed(1) },
      });

      rsiSeries.createPriceLine({ price: 70, color: "rgba(239,68,68,0.4)", lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: "" });
      rsiSeries.createPriceLine({ price: 30, color: "rgba(34,197,94,0.4)", lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: "" });
      rsiSeries.createPriceLine({ price: 50, color: "rgba(255,255,255,0.1)", lineStyle: LineStyle.Dotted, lineWidth: 1, axisLabelVisible: false, title: "" });

      rsiChartRef.current = rsiChart;
      rsiSeriesRef.current = rsiSeries;
    }

    // (Stoch RSI removed — only RSI, MACD, Fibonacci are signal generators)

    // ── MACD Sub-Chart (skipped in compactToolbar / MTF Grid) ──
    let macdChart: IChartApi | null = null;
    let macdLineSeries: ISeriesApi<"Line"> | null = null;
    let macdSignalSeries: ISeriesApi<"Line"> | null = null;
    let macdHistSeries: ISeriesApi<"Histogram"> | null = null;

    if (!compactToolbar && macdContainerRef.current) {
      macdChart = createChart(macdContainerRef.current, {
        ...chartOptions as any,
        rightPriceScale: { borderColor: "rgba(42,49,66,0.4)", scaleMargins: { top: 0.1, bottom: 0.1 } },
        timeScale: { visible: false },
        watermark: { visible: false },
      });

      macdHistSeries = macdChart.addHistogramSeries({
        color: "#26a69a",
        priceFormat: { type: "custom", minMove: 0.01, formatter: (p: number) => p.toFixed(4) },
      });
      macdLineSeries = macdChart.addLineSeries({ color: "#3b82f6", lineWidth: 2 });
      macdSignalSeries = macdChart.addLineSeries({ color: "#ef4444", lineWidth: 1 });

      macdChartRef.current = macdChart;
      macdLineRef.current = macdLineSeries;
      macdSignalRef.current = macdSignalSeries;
      macdHistRef.current = macdHistSeries;
    }

    // ── Sync all time scales bidirectionally ──
    let isSyncing = false;
    const allCharts = [chart, rsiChart, macdChart].filter(Boolean) as IChartApi[];
    allCharts.forEach(src => {
      src.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (!range || isSyncing) return;
        isSyncing = true;
        allCharts.forEach(target => {
          if (target !== src) target.timeScale().setVisibleLogicalRange(range);
        });
        isSyncing = false;
      });
    });

    // ── OHLCV Tooltip + Live Drawing Preview Cursor ──
    chart.subscribeCrosshairMove((param) => {
      if (drawingModeRef.current !== "none" && pendingAnchorRef.current && param.point) {
        const activeSer = getActiveSeries();
        const rawP = activeSer?.coordinateToPrice(param.point.y);
        const rawT = typeof param.time === "number"
          ? param.time
          : (chartDataRef.current.length ? (chartDataRef.current[chartDataRef.current.length - 1].time as number) : Math.floor(Date.now() / 1000));
        if (rawP !== null && rawP !== undefined) {
          const snapped = snapPriceWithMagnet(rawP, rawT, chartDataRef.current, magnetModeRef.current);
          previewCursorRef.current = { time: rawT, price: snapped };
          redrawCanvasOverlay();
        }
      }
      if (!param.time || !param.seriesData) {
        setTooltip(null);
        return;
      }
      const style = chartStyleRef.current;
      const time = param.time;
      const tKey = typeof time === "number" ? time : 0;

      let open: number, high: number, low: number, close: number, vol = 0;

      if (style === "candlestick") {
        const candle = param.seriesData.get(candleSeries) as CandlestickData<Time> | undefined;
        if (!candle || candle.open === undefined) { setTooltip(null); return; }
        open = candle.open; high = candle.high; low = candle.low; close = candle.close;
        const v = param.seriesData.get(volumeSeries) as HistogramData<Time> | undefined;
        vol = v?.value ?? 0;
      } else {
        const linePt = param.seriesData.get(lineSeries) as LineData<Time> | undefined;
        const areaPt = param.seriesData.get(areaSeries) as LineData<Time> | undefined;
        const ptVal = linePt?.value ?? areaPt?.value;
        if (ptVal === undefined || ptVal === null) { setTooltip(null); return; }
        const row = chartDataRef.current.find((d) => (d.time as number) === tKey);
        if (row && typeof row.open === "number") {
          open = row.open; high = row.high; low = row.low; close = row.close;
        } else {
          open = high = low = close = ptVal;
        }
        const v = param.seriesData.get(volumeSeries) as HistogramData<Time> | undefined;
        vol = v?.value ?? 0;
      }

      const ts = typeof time === "number"
        ? new Date(time * 1000).toLocaleString("id-ID", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
        : String(time);
      const changeAbs = close - open;
      const changePct = open > 0 ? (changeAbs / open) * 100 : 0;
      setTooltip({ open, high, low, close, volume: vol, time: ts, direction: close >= open ? "up" : "down", changeAbs, changePct });
    });

        // ── Load Data ──
    const fillChartData = async () => {
      setIsLoading(true);
      setHasError(false);
      try {
        let chartData: any[] = [];

        if (data && data.length > 0) {
          setCandleSource(propDataSource || "okx");
          setIsSyntheticData(!!propIsSynthetic);
          chartData = data.map((c) => ({
            time: (new Date(c.open_time).getTime() / 1000) as Time,
            open: parseFloat(c.open), high: parseFloat(c.high),
            low: parseFloat(c.low), close: parseFloat(c.close),
            volume: parseFloat(c.volume || 0),
          }))
            .sort((a, b) => (a.time as number) - (b.time as number))
            // Deduplicate: keep last occurrence of each timestamp
            .filter((d, i, arr) => i === arr.length - 1 || (d.time as number) !== (arr[i + 1].time as number));
        } else {
          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);
            const res = await fetch(`${API_URL}/api/v1/market/candles/${symbol}?timeframe=${timeframe}&limit=500`, { signal: controller.signal });
            clearTimeout(timeoutId);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            if (isCancelled) return;
            const synth = Boolean(json.is_synthetic || json.source === "synthetic");
            setCandleSource(json.source || "okx");
            setIsSyntheticData(synth);
            if (json.candles && Array.isArray(json.candles)) {
              chartData = json.candles.map((c: any) => ({
                time: (new Date(c.open_time).getTime() / 1000) as Time,
                open: parseFloat(c.open), high: parseFloat(c.high),
                low: parseFloat(c.low), close: parseFloat(c.close),
                volume: parseFloat(c.volume || 0),
              }))
                .sort((a: any, b: any) => a.time - b.time)
                // Deduplicate: keep last occurrence of each timestamp
                .filter((d: any, i: number, arr: any[]) => i === arr.length - 1 || (d.time as number) !== (arr[i + 1].time as number));
            }
          } catch (e: any) {
            if (e.name !== "AbortError") {
              console.error("Fetch failed:", e);
              if (!isCancelled) setHasError(true);
            }
            if (isCancelled) return;
          }
        }

        if (isCancelled) return;
        chartDataRef.current = chartData;

        if (chartData.length > 0) {
          candleSeries.setData(chartData as CandlestickData<Time>[]);
          const lineData = chartData.map(d => ({ time: d.time, value: d.close }));
          lineSeries.setData(lineData);
          areaSeries.setData(lineData);

          const dimVol = chartStyleRef.current !== "candlestick";
          const volumeData: HistogramData<Time>[] = chartData.map((d: any) => ({
            time: d.time,
            value: d.volume,
            color: d.close >= d.open ? (dimVol ? "rgba(34,197,94,0.08)" : "rgba(34,197,94,0.28)") : (dimVol ? "rgba(239,68,68,0.08)" : "rgba(239,68,68,0.28)"),
          }));
          volumeSeries.setData(volumeData);

          const cfg = indConfigRef.current;
          ema20Series.setData(calculateMA(chartData, cfg.maFast, cfg.maType));
          ema50Series.setData(calculateMA(chartData, cfg.maMid, cfg.maType));
          ema200Series.setData(calculateMA(chartData, cfg.maSlow, cfg.maType));

          const bb = calculateBollingerBands(chartData, cfg.bbPeriod, cfg.bbStdDev);
          bbUpper.setData(bb.upper);
          bbMiddle.setData(bb.middle);
          bbLower.setData(bb.lower);

          // Session VWAP
          vwapSeries.setData(calculateVWAP(chartData));

          // ATR & ADR for legend & ICTContextPanel
          setAtrValue(calculateATR(chartData, 14));
          adrRef.current = calculateADRConsumedPct(chartData);

          // Snapshot O(1) incremental state for live WS ticks
          wsIndStateRef.current = buildIncrementalState(chartData, cfg);

          // Volume Profile (POC / VAH / VAL) — drawn by drawAnnotations() onto active series
          const vp = calculateVolumeProfile(chartData);
          setVpLevels(vp);

          if (rsiSeries) rsiSeries.setData(calculateRSI(chartData, cfg.rsiPeriod));

          if (macdLineSeries && macdSignalSeries && macdHistSeries) {
            const macd = calculateMACD(chartData, cfg.macdFast, cfg.macdSlow, cfg.macdSignal);
            macdLineSeries.setData(macd.macdLine);
            macdSignalSeries.setData(macd.signalLine);
            macdHistSeries.setData(macd.histogram);
          }

          // ── Auto Fibonacci & HTF Fibonacci (drawn onto active series by drawAnnotations) ──
          const fibResult = calculateFibonacciAuto(chartData, timeframe);
          autoFibDataRef.current = fibResult;

          if (!compactToolbar) {
            const htfTf = HTF_MAP[timeframe] ?? "1d";
            if (htfTf !== timeframe) {
              try {
                setHtfFibLoading(true);
                const htfResp = await fetch(`${API_URL}/api/v1/market/candles/${symbol}?timeframe=${htfTf}&limit=60`);
                if (isCancelled) return;
                if (htfResp.ok) {
                  const htfJson = await htfResp.json();
                  if (isCancelled) return;
                  const htfRaw = htfJson.is_synthetic ? [] : (htfJson.candles ?? []);
                  const htfCandles = htfRaw.map((c: any) => ({
                    time: (c.open_time ? new Date(c.open_time).getTime() / 1000 : (c.time ?? c.timestamp)) as Time,
                    open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close),
                  }));
                  if (htfCandles.length >= 10) {
                    htfFibDataRef.current = calculateFibonacciAuto(htfCandles, htfTf);
                  }
                }
              } catch (_) {}
              finally { setHtfFibLoading(false); }
            } else {
              htfFibDataRef.current = null;
            }

            // Confluence Zone Engine (6-source institutional clustering)
            const atr = calculateATR(chartData, 14);
            const zones = buildConfluenceZones(
              autoFibDataRef.current,
              htfFibDataRef.current,
              srLevels,
              atr,
              effectiveOBsRef.current,
              effectiveFVGsRef.current,
              vp,
            ).slice(0, 8);
            setConfluenceZones(zones);
            liveCtxRef.current = { ...liveCtxRef.current, atr, vpLevels: vp, confluenceZones: zones };
          } else {
            setConfluenceZones([]);
          }
        }

        if (isCancelled) return;

        // Notify parent of initial price, Fib & ADR context (used by ICTContextPanel)
        if (chartData.length > 0) {
          onContextChangeRef.current?.({
            lastPrice: chartData[chartData.length - 1].close,
            fibData: autoFibDataRef.current,
            adr: adrRef.current,
            ...liveCtxRef.current,
          });
        }

        // Draw annotations & sync markers
        drawAnnotations(indicators.smcZones);
        syncMarkers();

        if (isCancelled) return;
        chart.timeScale().fitContent();
        rsiChart?.timeScale().fitContent();
        macdChart?.timeScale().fitContent();
        drawAnnotations(indicators.smcZones);

        if (overlayCanvasRef.current && mainContainerRef.current) {
          overlayCanvasRef.current.width  = mainContainerRef.current.clientWidth;
          overlayCanvasRef.current.height = mainContainerRef.current.clientHeight;
        }
        redrawCanvasOverlay();

      } catch (error) {
        console.error("Error loading chart:", error);
        if (!isCancelled) setHasError(true);
      } finally {
        if (!isCancelled) setIsLoading(false);
      }
    };

    fillChartData();
    if (autoFetchSMC) fetchSMC(symbol, timeframe);
    // Skip redundant WebSocket connections in MTF Grid compact mode
    if (!compactToolbar) setupWebSocket(symbol, timeframe);

    const handleResize = () => {
      if (mainContainerRef.current) chart.applyOptions({ width: mainContainerRef.current.clientWidth });
      if (rsiContainerRef.current && rsiChart) rsiChart.applyOptions({ width: rsiContainerRef.current.clientWidth });
      if (macdContainerRef.current && macdChart) macdChart.applyOptions({ width: macdContainerRef.current.clientWidth });
      if (overlayCanvasRef.current && mainContainerRef.current) {
        overlayCanvasRef.current.width  = mainContainerRef.current.clientWidth;
        overlayCanvasRef.current.height = mainContainerRef.current.clientHeight;
        redrawCanvasOverlay();
      }
    };
    window.addEventListener("resize", handleResize);
    handleResize();

    // ── Click handler: Full Interactive Drawing Suite (H-Line, Trendline, Rect, Fib, Long/Short Pos, Ruler, Text + Magnet) ──
    chart.subscribeClick((param) => {
      const mode = drawingModeRef.current;
      if (mode === "none" || !param.point) return;
      const activeSer = getActiveSeries();
      if (!activeSer) return;
      const rawPrice = activeSer.coordinateToPrice(param.point.y);
      if (rawPrice === null) return;

      const clickTime = typeof param.time === "number"
        ? param.time
        : (chartDataRef.current.length ? (chartDataRef.current[chartDataRef.current.length - 1].time as number) : Math.floor(Date.now() / 1000));
      const price = snapPriceWithMagnet(rawPrice, clickTime, chartDataRef.current, magnetModeRef.current);
      const pt: AnchorPoint = { time: clickTime, price };
      const uid = `${mode}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      if (mode === "hline") {
        commitDrawings([...drawingsRef.current, { id: uid, type: "hline", price, color: "#818cf8", label: `─ ${formatPrice(price)}` }]);
        setDrawingMode("none");
        return;
      }

      if (mode === "text") {
        setTextModalPoint(pt);
        setTextModalInput("");
        setDrawingMode("none");
        return;
      }

      // 2-point tools: trendline, rectangle, fibonacci, long_pos, short_pos, ruler
      const first = pendingAnchorRef.current;
      if (!first) {
        setPendingAnchor(pt);
        previewCursorRef.current = pt;
        redrawCanvasOverlay();
        return;
      }

      let newObj: DrawingObject;
      if (mode === "trendline") {
        newObj = { id: uid, type: "trendline", p1: first, p2: pt, color: "#38bdf8" };
      } else if (mode === "rectangle") {
        newObj = { id: uid, type: "rectangle", p1: first, p2: pt, color: "#a78bfa" };
      } else if (mode === "fibonacci") {
        newObj = { id: uid, type: "fibonacci", p1: first, p2: pt };
      } else if (mode === "ruler") {
        newObj = { id: uid, type: "ruler", p1: first, p2: pt };
      } else {
        // long_pos or short_pos: p1 = entry, 2nd click = SL (auto-projects 2R TP)
        const risk = Math.max(Math.abs(first.price - pt.price), first.price * 0.002);
        const sl = mode === "long_pos" ? Math.min(first.price - risk, pt.price) : Math.max(first.price + risk, pt.price);
        const tp = mode === "long_pos" ? first.price + Math.abs(first.price - sl) * 2 : first.price - Math.abs(sl - first.price) * 2;
        const barStep = chartDataRef.current.length >= 2
          ? Math.max(60, (chartDataRef.current[chartDataRef.current.length - 1].time as number) - (chartDataRef.current[chartDataRef.current.length - 2].time as number))
          : 3600;
        const endTime = Math.max(pt.time, first.time + barStep * 12);
        newObj = { id: uid, type: mode, p1: first, slPrice: sl, tpPrice: tp, endTime };
      }

      commitDrawings([...drawingsRef.current, newObj]);
      setPendingAnchor(null);
      previewCursorRef.current = null;
      setDrawingMode("none");
    });

    return () => {
      isCancelled = true;
      wsDestroyedRef.current = true;
      if (wsReconnectRef.current) clearTimeout(wsReconnectRef.current);
      if (wsRef.current) wsRef.current.close();
      window.removeEventListener("resize", handleResize);
      autoFibLinesRef.current = [];
      autoFibDataRef.current = null;
      htfFibLinesRef.current = [];
      confluenceLinesRef.current = [];
      vpLinesRef.current = [];
      htfFibDataRef.current = null;
      setPendingAnchor(null);
      previewCursorRef.current = null;
      chart.remove();
      rsiChart?.remove();
      macdChart?.remove();
      chartRef.current = null;
      seriesRef.current = null;
      rsiChartRef.current = null;
      macdChartRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, data, timeframe, autoFetchSMC, fetchSMC, setupWebSocket, retryTrigger, compactToolbar]);

  // ── Sync Chart Style ──
  useEffect(() => {
    if (seriesRef.current) seriesRef.current.applyOptions({ visible: chartStyle === "candlestick" });
    if (lineSeriesRef.current) lineSeriesRef.current.applyOptions({ visible: chartStyle === "line" });
    if (areaSeriesRef.current) areaSeriesRef.current.applyOptions({ visible: chartStyle === "area" });
  }, [chartStyle]);

  // Re-tint volume on style switch
  useEffect(() => {
    const vol = volumeSeriesRef.current;
    if (!vol || !chartDataRef.current.length) return;
    const dim = chartStyle !== "candlestick";
    vol.setData(
      chartDataRef.current.map((d: any) => ({
        time: d.time,
        value: d.volume,
        color: d.close >= d.open ? (dim ? "rgba(34,197,94,0.08)" : "rgba(34,197,94,0.28)") : (dim ? "rgba(239,68,68,0.08)" : "rgba(239,68,68,0.28)"),
      })),
    );
  }, [chartStyle]);

  const hasSMC = effectiveOBs.length > 0 || effectiveFVGs.length > 0;
  const hasSetup = !!setup;

  const styleMeta: Record<ChartStyle, { icon: string; short: string; title: string }> = {
    candlestick: { icon: "🕯️", short: "Candle", title: "Candlestick" },
    line: { icon: "📈", short: "Line", title: "Line chart" },
    area: { icon: "📊", short: "Area", title: "Area chart" },
  };

  return (
    <div className="glass-card" style={{ padding: 0, overflow: "hidden", position: "relative", height: "100%", display: "flex", flexDirection: "row" }}>

      {/* ── Left Sidebar (Full Interactive Drawing Tools + Magnet + Undo/Redo) ── */}
      {!compactToolbar && (
        <div style={{
          width: 48,
          borderRight: "1px solid var(--border)",
          background: "rgba(0,0,0,0.16)",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          padding: "10px 0",
          gap: 8,
          flexShrink: 0,
          overflowY: "auto",
        }}>
          {([
            { mode: "hline",     icon: "──", title: "Horizontal Line (click 1 point)", color: "#818cf8" },
            { mode: "trendline", icon: "📈", title: "Trendline (click 2 points)", color: "#38bdf8" },
            { mode: "rectangle", icon: "🔲", title: "Rectangle / Zone Box (click 2 points)", color: "#a78bfa" },
            { mode: "fibonacci", icon: "📐", title: "Directional Fibonacci Retracement (click 2 points)", color: "#f59e0b" },
            { mode: "long_pos",  icon: "🟢", title: "Long Position R:R Box (click Entry → SL)", color: "#10b981" },
            { mode: "short_pos", icon: "🔴", title: "Short Position R:R Box (click Entry → SL)", color: "#ef4444" },
            { mode: "ruler",     icon: "📏", title: "Measure Price & Bars Ruler (click 2 points)", color: "#22d3ee" },
            { mode: "text",      icon: "T",  title: "Text Annotation (click to place)", color: "#facc15" },
          ] as { mode: DrawingToolMode; icon: string; title: string; color: string }[]).map(t => {
            const active = drawingMode === t.mode;
            return (
              <button
                key={t.mode}
                onClick={() => { setDrawingMode(active ? "none" : t.mode); setPendingAnchor(null); previewCursorRef.current = null; }}
                title={t.title}
                style={{
                  width: 32, height: 32, borderRadius: 7, display: "flex", alignItems: "center", justifyContent: "center",
                  border: `1px solid ${active ? `${t.color}99` : "transparent"}`,
                  background: active ? `${t.color}22` : "transparent",
                  color: active ? t.color : "var(--text-muted)",
                  cursor: "pointer", transition: "all 0.15s", fontSize: t.mode === "text" ? "0.85rem" : "0.9rem", fontWeight: 800,
                }}
              >
                {t.icon}
              </button>
            );
          })}

          <div style={{ width: 24, height: 1, background: "var(--border)", margin: "2px 0" }} />

          {/* Magnet Mode (OHLC Snap) */}
          <button
            onClick={() => setMagnetMode(m => !m)}
            title={magnetMode ? "Magnet ON (snaps to candle OHLC)" : "Magnet OFF — click to enable OHLC snap"}
            style={{
              width: 32, height: 32, borderRadius: 7, display: "flex", alignItems: "center", justifyContent: "center",
              border: `1px solid ${magnetMode ? "rgba(56,189,248,0.6)" : "transparent"}`,
              background: magnetMode ? "rgba(56,189,248,0.16)" : "transparent",
              color: magnetMode ? "#38bdf8" : "var(--text-muted)",
              cursor: "pointer", fontSize: "0.85rem",
            }}
          >
            🧲
          </button>

          {/* Undo */}
          <button
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title="Undo (Ctrl+Z)"
            style={{
              width: 32, height: 28, borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center",
              border: "1px solid transparent", background: "transparent",
              color: undoStack.length > 0 ? "var(--text-secondary)" : "rgba(255,255,255,0.2)",
              cursor: undoStack.length > 0 ? "pointer" : "not-allowed", fontSize: "0.8rem", fontWeight: 800,
            }}
          >
            ↩
          </button>

          {/* Redo */}
          <button
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            title="Redo (Ctrl+Y)"
            style={{
              width: 32, height: 28, borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center",
              border: "1px solid transparent", background: "transparent",
              color: redoStack.length > 0 ? "var(--text-secondary)" : "rgba(255,255,255,0.2)",
              cursor: redoStack.length > 0 ? "pointer" : "not-allowed", fontSize: "0.8rem", fontWeight: 800,
            }}
          >
            ↪
          </button>

          <div style={{ flexGrow: 1 }} />

          {/* Clear all drawings */}
          {drawingsCount > 0 && (
            <button
              onClick={() => { commitDrawings([]); setPendingAnchor(null); previewCursorRef.current = null; }}
              title={`Clear all ${drawingsCount} drawings`}
              style={{
                width: 32, height: 32, borderRadius: 7, display: "flex", alignItems: "center", justifyContent: "center",
                border: "1px solid rgba(239,68,68,0.4)",
                background: "rgba(239,68,68,0.1)",
                color: "#f87171",
                cursor: "pointer", transition: "all 0.15s",
                position: "relative",
              }}
            >
              ✕
              <span style={{ position: "absolute", top: -4, right: -4, background: "#ef4444", color: "white", fontSize: "0.55rem", padding: "1px 4px", borderRadius: 10, fontWeight: "bold" }}>
                {drawingsCount}
              </span>
            </button>
          )}
        </div>
      )}

      {/* ── Main Chart Area ── */}
      <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, overflow: "hidden", position: "relative" }}>

      {/* ── Chart Header ── */}
      <div
        style={{
          padding: compactToolbar ? "6px 10px" : "8px 16px",
          borderBottom: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexShrink: 0,
          gap: compactToolbar ? 4 : 8,
          flexWrap: compactToolbar ? "wrap" : "nowrap",
        }}
      >
        {/* Left */}
        <div style={{ display: "flex", alignItems: "center", gap: compactToolbar ? 6 : 8, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 800, fontSize: compactToolbar ? "0.82rem" : "1rem" }}>
            {symbol}
          </span>
          {!compactToolbar && (
            <>
              <span className="badge badge-active" style={{ padding: "2px 7px", display: "flex", alignItems: "center", gap: 4, cursor: "default" }}>
                <span
                  style={{
                    width: 6, height: 6, borderRadius: "50%",
                    background: wsStatus === "live" ? "#22c55e" : wsStatus === "connecting" ? "#f59e0b" : "#ef4444",
                    display: "inline-block",
                    animation: wsStatus !== "disconnected" ? "pulse-dot 1.4s infinite" : "none",
                  }}
                />
                {wsStatus === "live" ? "LIVE" : wsStatus === "connecting" ? "..." : "⟳"}
              </span>
              <div
                style={{
                  display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 0,
                  background: "rgba(255,255,255,0.03)", border: "1px solid var(--border)",
                  padding: "2px 8px", borderRadius: 6, fontSize: "0.72rem",
                  fontFamily: "'JetBrains Mono', monospace", color: "var(--text-secondary)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <span style={{ color: "var(--accent-blue)" }}>🕒</span>
                  <span style={{ fontWeight: 700 }}>{countdown || "--:--"}</span>
                </div>
                <span style={{ fontSize: "0.58rem", color: "var(--text-muted)", fontWeight: 600 }}>~UTC (Binance kline)</span>
              </div>
            </>
          )}
          {compactToolbar && (
            <span className="badge badge-active" style={{ padding: "1px 5px", fontSize: "0.62rem" }}>
              {timeframe}
            </span>
          )}
          {hasSetup && (
            <span style={{ fontSize: "0.68rem", padding: "2px 6px", borderRadius: 6, background: "rgba(245,158,11,0.15)", color: "#f59e0b", fontWeight: 700 }}>📐</span>
          )}
          {hasSMC && indicators.smcZones && (
            <span style={{ fontSize: "0.68rem", padding: "2px 6px", borderRadius: 6, background: "rgba(139,92,246,0.15)", color: "#a78bfa", fontWeight: 700 }}>📦</span>
          )}
          <span
            title={
              isSyntheticData
                ? "Semua koneksi bursa gagal — menampilkan data simulasi (random walk). Jangan gunakan untuk trading!"
                : `Sumber data candle: ${candleSource.toUpperCase()}`
            }
            style={{
              fontSize: compactToolbar ? "0.58rem" : "0.64rem",
              padding: "2px 6px",
              borderRadius: 6,
              fontWeight: 800,
              letterSpacing: "0.04em",
              fontFamily: "'JetBrains Mono', monospace",
              background: isSyntheticData ? "rgba(239,68,68,0.22)" : "rgba(16,185,129,0.12)",
              border: `1px solid ${isSyntheticData ? "rgba(239,68,68,0.55)" : "rgba(16,185,129,0.3)"}`,
              color: isSyntheticData ? "#fca5a5" : "#34d399",
            }}
          >
            {isSyntheticData ? "⚠️ SIMULATED" : candleSource.toUpperCase()}
          </span>
        </div>

        {/* Right: Chart Style + Timeframes */}
        <div style={{ display: "flex", gap: compactToolbar ? 3 : 4, alignItems: "center", flexWrap: "wrap" }}>
          {([
            "candlestick", "line", "area",
          ] as ChartStyle[]).map((st) => {
            const m = styleMeta[st];
            return (
              <button
                key={st}
                type="button"
                title={m.title}
                onClick={() => setChartStyle(st)}
                style={{
                  background: chartStyle === st ? "rgba(139,92,246,0.15)" : "transparent",
                  border: chartStyle === st ? "1px solid rgba(139,92,246,0.35)" : "1px solid transparent",
                  color: chartStyle === st ? "#c4b5fd" : "var(--text-muted)",
                  padding: compactToolbar ? "2px 5px" : "3px 8px",
                  borderRadius: 6, fontSize: compactToolbar ? "0.62rem" : "0.7rem",
                  fontWeight: 600, cursor: "pointer", transition: "all 0.15s",
                  display: "flex", alignItems: "center", gap: 4,
                }}
              >
                <span aria-hidden>{m.icon}</span>
                {!compactToolbar && <span>{m.short}</span>}
              </button>
            );
          })}

            {chartStyle === "candlestick" && (
              <button
                type="button"
                title="Change Candle Color Theme"
                onClick={() => {
                  const themes: CandleTheme[] = ["neon", "classic", "ocean", "monochrome"];
                  const nextTheme = themes[(themes.indexOf(candleTheme) + 1) % themes.length];
                  setCandleTheme(nextTheme);
                }}
                style={{
                  background: "transparent",
                  border: "1px solid var(--border)",
                  color: "var(--text-muted)",
                  padding: compactToolbar ? "2px 5px" : "3px 8px",
                  borderRadius: 6, fontSize: compactToolbar ? "0.62rem" : "0.7rem",
                  fontWeight: 600, cursor: "pointer", transition: "all 0.15s",
                  display: "flex", alignItems: "center", gap: 4,
                  marginLeft: 4,
                }}
              >
                <span>🎨 {!compactToolbar && (candleTheme.charAt(0).toUpperCase() + candleTheme.slice(1))}</span>
              </button>
            )}

          {!compactToolbar && !hideInternalTimeframes && (
            <>
              <div style={{ width: 1, height: 16, background: "var(--border)", margin: "0 4px" }} />
              {TIMEFRAMES.map((tf) => (
                <button key={tf} type="button" onClick={() => { setTimeframe(tf); onTimeframeChange?.(tf); }} style={{
                  background: tf === timeframe ? "rgba(59,130,246,0.15)" : "transparent",
                  border: tf === timeframe ? "1px solid rgba(59,130,246,0.3)" : "1px solid transparent",
                  color: tf === timeframe ? "var(--accent-blue)" : "var(--text-secondary)",
                  padding: "2px 8px", borderRadius: 6, fontSize: "0.72rem", fontWeight: 600,
                  cursor: "pointer", fontFamily: "'JetBrains Mono', monospace", transition: "all 0.15s",
                }}>
                  {tf}
                </button>
              ))}
            </>
          )}
        </div>
      </div>

      {/* ── Indicator & Tools Bar ── */}
      {!compactToolbar && (
        <div style={{
          padding: "5px 16px", borderBottom: "1px solid var(--border)",
          display: "flex", gap: 6, alignItems: "center", flexShrink: 0,
          background: "rgba(0,0,0,0.12)", justifyContent: "space-between",
        }}>
          <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
            <span style={{ fontSize: "0.68rem", color: "var(--text-muted)", marginRight: 2, fontWeight: 600 }}>INDICATORS</span>

            {/* Signal Generators — highlighted group */}
            <span style={{ fontSize: "0.6rem", color: "rgba(167,139,250,0.6)", fontWeight: 700, padding: "1px 5px", border: "1px solid rgba(167,139,250,0.2)", borderRadius: 4, marginRight: 2 }}>📡 SIGNALS</span>
            {([
              { key: "autoFib", label: "📐 FIB",  color: "rgba(167,139,250,0.95)" },
              { key: "macd",    label: "MACD",    color: "rgba(59,130,246,0.9)"   },
              { key: "rsi",     label: "RSI",     color: "rgba(245,158,11,0.9)"   },
            ] as { key: keyof IndicatorState; label: string; color: string }[]).map(({ key, label, color }) => (
              <button key={key} onClick={() => toggleIndicator(key)} style={{
                padding: "2px 9px", borderRadius: 20,
                border: `1px solid ${indicators[key] ? color : "transparent"}`,
                background: indicators[key] ? `${color.replace("0.9)", "0.18)").replace("0.95)", "0.18)")}` : "transparent",
                color: indicators[key] ? color : "var(--text-muted)",
                fontSize: "0.69rem", fontWeight: 800, cursor: "pointer", transition: "all 0.15s",
                fontFamily: "'JetBrains Mono', monospace",
                boxShadow: indicators[key] ? `0 0 8px ${color.replace("0.9)", "0.25)").replace("0.95)", "0.25)")}` : "none",
              }}>
                {label}
              </button>
            ))}

            <div style={{ width: 1, height: 16, background: "var(--border)", margin: "0 4px" }} />
            <span style={{ fontSize: "0.6rem", color: "rgba(100,116,139,0.7)", fontWeight: 700, padding: "1px 5px", border: "1px solid rgba(100,116,139,0.2)", borderRadius: 4, marginRight: 2 }}>🔍 CONTEXT</span>
            {([
              { key: "ema20",    label: `${indConfig.maType} ${indConfig.maFast}`,  color: "rgba(59,130,246,0.9)"  },
              { key: "ema50",    label: `${indConfig.maType} ${indConfig.maMid}`,   color: "rgba(245,158,11,0.9)"  },
              { key: "ema200",   label: `${indConfig.maType} ${indConfig.maSlow}`,  color: "rgba(236,72,153,0.9)"  },
              { key: "bollingerBands", label: `BB(${indConfig.bbPeriod})`, color: "rgba(147,51,234,0.9)" },
              { key: "volume",   label: "VOL",     color: "rgba(38,166,154,0.9)"  },
              { key: "supportResistance", label: "S/R", color: "rgba(34,197,94,0.9)" },
              { key: "smcZones", label: "SMC",     color: "rgba(139,92,246,0.9)"  },
              { key: "vwap", label: "VWAP", color: "rgba(96,165,250,0.9)" },
              { key: "volumeProfile", label: "VolProf", color: "rgba(245,158,11,0.9)" },
              { key: "sessions", label: "⏰ Session", color: "rgba(251,191,36,0.9)" },
            ] as { key: keyof IndicatorState; label: string; color: string }[]).map(({ key, label, color }) => (
              <button key={key} onClick={() => toggleIndicator(key)} style={{
                padding: "2px 8px", borderRadius: 20,
                border: `1px solid ${indicators[key] ? color : "transparent"}`,
                background: indicators[key] ? `${color.replace("0.9)", "0.12)")}` : "transparent",
                color: indicators[key] ? color : "var(--text-muted)",
                fontSize: "0.68rem", fontWeight: 700, cursor: "pointer", transition: "all 0.15s",
                fontFamily: "'JetBrains Mono', monospace",
              }}>
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setShowIndSettings(v => !v)}
            title="Customize Indicator Parameters (EMA/SMA, RSI, MACD, Bollinger Bands)"
            style={{
              padding: "2px 9px", borderRadius: 6, flexShrink: 0,
              border: `1px solid ${showIndSettings ? "rgba(99,102,241,0.5)" : "var(--border)"}`,
              background: showIndSettings ? "rgba(99,102,241,0.16)" : "rgba(255,255,255,0.03)",
              color: showIndSettings ? "#a5b4fc" : "var(--text-muted)",
              fontSize: "0.68rem", fontWeight: 700, cursor: "pointer",
            }}
          >
            ⚙️ Params
          </button>
        </div>
      )}

      {/* ── Indicator Parameters Drawer ── */}
      {!compactToolbar && showIndSettings && (
        <div style={{
          padding: "8px 14px", borderBottom: "1px solid var(--border)",
          background: "rgba(15,23,42,0.85)", display: "flex", alignItems: "center",
          gap: 12, flexWrap: "wrap", fontSize: "0.68rem", flexShrink: 0,
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <span style={{ color: "var(--text-muted)", fontWeight: 700 }}>MA:</span>
            {(["EMA", "SMA"] as const).map(t => (
              <button key={t} onClick={() => { const next = { ...indConfig, maType: t }; setIndConfig(next); saveIndicatorConfig(next); }}
                style={{ padding: "2px 7px", borderRadius: 4, border: `1px solid ${indConfig.maType === t ? "#3b82f6" : "var(--border)"}`, background: indConfig.maType === t ? "rgba(59,130,246,0.2)" : "transparent", color: indConfig.maType === t ? "#60a5fa" : "var(--text-muted)", fontWeight: 800, cursor: "pointer", fontSize: "0.64rem" }}>
                {t}
              </button>
            ))}
          </div>
          {([
            { k: "maFast", label: "Fast", min: 2, max: 200 },
            { k: "maMid", label: "Mid", min: 5, max: 300 },
            { k: "maSlow", label: "Slow", min: 10, max: 500 },
            { k: "rsiPeriod", label: "RSI", min: 2, max: 100 },
            { k: "macdFast", label: "MACD F", min: 2, max: 100 },
            { k: "macdSlow", label: "MACD S", min: 5, max: 200 },
            { k: "macdSignal", label: "Sig", min: 2, max: 50 },
            { k: "bbPeriod", label: "BB", min: 5, max: 100 },
          ] as const).map(({ k, label, min, max }) => (
            <label key={k} style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text-muted)" }}>
              <span>{label}</span>
              <input
                type="number"
                min={min}
                max={max}
                value={indConfig[k]}
                onChange={e => {
                  const val = Math.max(min, Math.min(max, Number(e.target.value) || min));
                  const next = { ...indConfig, [k]: val };
                  setIndConfig(next);
                  saveIndicatorConfig(next);
                }}
                style={{ width: 46, padding: "2px 5px", borderRadius: 4, background: "rgba(0,0,0,0.35)", border: "1px solid var(--border)", color: "#fff", fontFamily: "monospace", fontSize: "0.68rem" }}
              />
            </label>
          ))}
          <button
            onClick={() => { setIndConfig(DEFAULT_INDICATOR_CONFIG); saveIndicatorConfig(DEFAULT_INDICATOR_CONFIG); }}
            style={{ marginLeft: "auto", padding: "2px 8px", borderRadius: 4, border: "1px solid var(--border)", background: "transparent", color: "var(--text-muted)", fontSize: "0.64rem", cursor: "pointer" }}
          >
            Reset Default
          </button>
        </div>
      )}

      {/* ── Synthetic Data Warning Banner ── */}
      {isSyntheticData && (
        <div
          role="alert"
          style={{
            padding: compactToolbar ? "4px 8px" : "7px 14px",
            background: "linear-gradient(90deg, rgba(220,38,38,0.28), rgba(153,27,27,0.22))",
            borderBottom: "1px solid rgba(239,68,68,0.5)",
            color: "#fecaca",
            fontSize: compactToolbar ? "0.65rem" : "0.75rem",
            fontWeight: 700,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span>
            ⚠️ DATA SIMULASI (SYNTHETIC) — Koneksi ke OKX &amp; Binance gagal. Candle di bawah adalah random walk, <u>jangan gunakan untuk keputusan trading</u>.
          </span>
        </div>
      )}

      {/* ── Main Chart Canvas ── */}
      <div ref={mainContainerRef} style={{ flexGrow: 1, width: "100%", position: "relative", minHeight: 300 }}>
        {/* ICT Overlay Canvas — draws OB/FVG boxes, Kill Zones, Sweep markers */}
        <canvas
          ref={el => {
            overlayCanvasRef.current = el;
            if (el && mainContainerRef.current) {
              // Set pixel dimensions on first mount
              el.width  = mainContainerRef.current.clientWidth;
              el.height = mainContainerRef.current.clientHeight;
            }
          }}
          style={{
            position: "absolute", inset: 0, pointerEvents: "none",
            zIndex: 5, width: "100%", height: "100%",
          }}
        />
        {/* OHLCV Tooltip */}
        {tooltip && (

          <div style={{
            position: "absolute", top: 8, left: 8, zIndex: 15,
            background: "rgba(10,14,23,0.92)", backdropFilter: "blur(12px)",
            border: `1px solid ${tooltip.direction === "up" ? "rgba(34,197,94,0.25)" : "rgba(239,68,68,0.25)"}`,
            borderRadius: 8, padding: "8px 12px",
            fontFamily: "'JetBrains Mono', monospace", fontSize: "0.7rem",
            pointerEvents: "none", display: "flex", flexDirection: "column", gap: 2,
          }}>
            <div style={{ color: "var(--text-muted)", fontSize: "0.62rem", marginBottom: 1 }}>{tooltip.time}</div>
            <div style={{ display: "flex", gap: 10 }}>
              <span style={{ color: "var(--text-muted)" }}>O <span style={{ color: "var(--text-primary)" }}>{formatPrice(tooltip.open)}</span></span>
              <span style={{ color: "var(--text-muted)" }}>H <span style={{ color: "#22c55e" }}>{formatPrice(tooltip.high)}</span></span>
              <span style={{ color: "var(--text-muted)" }}>L <span style={{ color: "#ef4444" }}>{formatPrice(tooltip.low)}</span></span>
              <span style={{ color: "var(--text-muted)" }}>C <span style={{ color: tooltip.direction === "up" ? "#22c55e" : "#ef4444", fontWeight: 700 }}>{formatPrice(tooltip.close)}</span></span>
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <span style={{ color: "var(--text-muted)" }}>
                Chg <span style={{ color: tooltip.direction === "up" ? "#22c55e" : "#ef4444", fontWeight: 700 }}>
                  {tooltip.changeAbs > 0 ? "+" : ""}{formatPrice(tooltip.changeAbs)} ({tooltip.changePct > 0 ? "+" : ""}{tooltip.changePct.toFixed(2)}%)
                </span>
              </span>
              <span style={{ color: "var(--text-muted)" }}>
                Vol <span style={{ color: "rgba(38,166,154,0.9)" }}>{tooltip.volume.toLocaleString("en-US", { maximumFractionDigits: 2 })}</span>
              </span>
            </div>
          </div>
        )}

        {/* Bottom Legend: EMA + Auto Fib info */}
        <div style={{
          position: "absolute", bottom: compactToolbar ? 6 : 32, left: 8, zIndex: 10,
          pointerEvents: "none", display: "flex", gap: compactToolbar ? 4 : 8,
          fontSize: compactToolbar ? "0.6rem" : "0.68rem",
          fontFamily: "'JetBrains Mono', monospace", flexWrap: "wrap", maxWidth: "85%",
        }}>
          {indicators.ema20 && <span style={{ color: "rgba(59,130,246,1)", fontWeight: 700 }}>{indConfig.maType} {indConfig.maFast}</span>}
          {indicators.ema50 && <span style={{ color: "rgba(245,158,11,1)", fontWeight: 700 }}>{indConfig.maType} {indConfig.maMid}</span>}
          {indicators.ema200 && <span style={{ color: "rgba(236,72,153,1)", fontWeight: 700 }}>{indConfig.maType} {indConfig.maSlow}</span>}
          {indicators.bollingerBands && <span style={{ color: "rgba(147,51,234,1)", fontWeight: 700 }}>BB({indConfig.bbPeriod},{indConfig.bbStdDev})</span>}
          {indicators.vwap && <span style={{ color: "rgba(96,165,250,1)", fontWeight: 700 }}>VWAP</span>}
          {atrValue > 0 && <span style={{ color: "rgba(245,158,11,0.9)", fontWeight: 700 }}>ATR(14) {formatPrice(atrValue)}</span>}
          {indicators.volumeProfile && vpLevels && (
            <span style={{ color: "rgba(245,158,11,0.9)", fontWeight: 700 }}>
              POC {formatPrice(vpLevels.poc)} · VAH {formatPrice(vpLevels.vah)} · VAL {formatPrice(vpLevels.val)}
            </span>
          )}
          {smcPattern.candle?.pattern && (() => {
            const isNeutral = smcPattern.candle.neutral || smcPattern.candle.direction === "neutral" || smcPattern.candle.pattern === "doji";
            const color = isNeutral ? "#f59e0b" : smcPattern.candle.bullish ? "#22c55e" : "#ef4444";
            const icon  = isNeutral ? "◆" : smcPattern.candle.bullish ? "▲" : "▼";
            return (
              <span style={{ color, fontWeight: 700 }}>
                {icon} {smcPattern.candle.pattern.replace(/_/g, " ")}
              </span>
            );
          })()}
          {smcPattern.divergence && (smcPattern.divergence.rsi_divergence || smcPattern.divergence.macd_divergence) && (
            <span style={{ color: smcPattern.divergence.type === "bullish" ? "#22c55e" : "#ef4444", fontWeight: 700 }}>
              {smcPattern.divergence.type === "bullish" ? "▲" : "▼"} {smcPattern.divergence.rsi_divergence ? "RSI" : "MACD"} Div
            </span>
          )}
          {indicators.autoFib && autoFibDataRef.current && (
            <span style={{
              color: "rgba(167,139,250,0.9)", fontWeight: 700,
              background: "rgba(167,139,250,0.08)", border: "1px solid rgba(167,139,250,0.2)",
              borderRadius: 4, padding: "0 5px",
            }}>
              📐 Fib {autoFibDataRef.current.direction}
              {" · "}
              <span style={{ color: "rgba(250,204,21,0.95)" }}>50%={autoFibDataRef.current.levels.find(l => l.label === "50%")?.price.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
              {" · "}
              <span style={{ color: "rgba(167,139,250,0.95)" }}>61.8%={autoFibDataRef.current.levels.find(l => l.label === "61.8%")?.price.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
              {" · "}
              <span style={{ color: "rgba(52,211,153,0.9)" }}>🎯={autoFibDataRef.current.levels.find(l => l.label === "161.8%")?.price.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
              {htfFibDataRef.current && <span style={{ color: "rgba(255,255,255,0.3)", marginLeft: 6 }}>+ HTF</span>}
              {htfFibLoading && <span style={{ color: "rgba(255,255,255,0.3)", marginLeft: 4 }}>⏳</span>}
            </span>
          )}
        </div>

        {/* Confluence Zone Legend — top-right, below drawing mode indicator */}
        {indicators.autoFib && confluenceZones.length > 0 && (
          <div style={{
            position: "absolute", top: 8, right: 8, zIndex: 14,
            display: "flex", flexDirection: "column", gap: 3,
            pointerEvents: "none",
          }}>
            {confluenceZones.slice(0, 3).map((z, i) => (
              <div key={i} style={{
                display: "flex", alignItems: "center", gap: 6,
                background: "rgba(10,14,23,0.82)", backdropFilter: "blur(8px)",
                border: `1px solid ${z.borderColor}`,
                borderRadius: 6, padding: "3px 8px",
                fontFamily: "'JetBrains Mono', monospace", fontSize: "0.65rem",
              }}>
                <span style={{ color: z.borderColor, fontWeight: 800 }}>{z.label}</span>
                <span style={{ color: "rgba(255,255,255,0.35)", fontSize: "0.55rem" }}>│</span>
                <span style={{ color: "var(--text-secondary)" }}>
                  {z.priceCenter.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                </span>
                <span style={{
                  background: z.isMajor ? "rgba(250,204,21,0.15)" : "rgba(99,179,237,0.1)",
                  color: z.borderColor, borderRadius: 4, padding: "0 4px", fontSize: "0.58rem", fontWeight: 800,
                }}>
                  {z.score.toFixed(1)}pt
                </span>
              </div>
            ))}
          </div>
        )}

        {/* ── On-Chart Trade Plan (I3) — positioned bottom-right to NEVER overlap Bottom Legend ── */}
        {setup && !compactToolbar && (() => {
          const s = setup;
          const entry    = (s.entry_low + s.entry_high) / 2;
          const slDist   = Math.abs(entry - s.stop_loss);
          const isBuy    = s.direction === "BUY";
          const dirColor = isBuy ? "#22c55e" : "#ef4444";
          const dirEmoji = isBuy ? "📈" : "📉";

          // R:R for each TP (risk = entry→SL, reward = entry→TP)
          const tps = [s.take_profit_1, s.take_profit_2, s.take_profit_3]
            .filter(Boolean)
            .map((tp, i) => {
              const reward = Math.abs((tp as number) - entry);
              const rr = slDist > 0 ? reward / slDist : 0;
              return { tp: tp as number, rr, label: `TP${i + 1}` };
            });

          // Risk % of account (default 1%)
          const riskPct = 1.0;

          return (
            <div style={{
              position: "absolute", bottom: 36, right: 72, zIndex: 14,
              background: "rgba(10,14,23,0.9)", backdropFilter: "blur(12px)",
              border: `1px solid ${dirColor}30`,
              borderLeft: `3px solid ${dirColor}`,
              borderRadius: 8, padding: "8px 12px",
              fontFamily: "'JetBrains Mono', monospace", fontSize: "0.68rem",
              pointerEvents: "none", display: "flex", flexDirection: "column", gap: 5,
              minWidth: 200, maxWidth: 250,
            }}>
              {/* Header */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 2 }}>
                <span style={{ color: dirColor, fontWeight: 800, fontSize: "0.72rem" }}>
                  {dirEmoji} {s.direction} Plan
                </span>
                <span style={{ color: "rgba(255,255,255,0.25)", fontSize: "0.55rem" }}>
                  {riskPct}% risk
                </span>
              </div>

              {/* Entry Zone */}
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span style={{ color: "var(--text-muted)" }}>Entry</span>
                <span style={{ color: "#f59e0b", fontWeight: 700 }}>
                  {formatPrice(s.entry_low)} – {formatPrice(s.entry_high)}
                </span>
              </div>

              {/* SL */}
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span style={{ color: "var(--text-muted)" }}>SL</span>
                <span style={{ color: "#f87171", fontWeight: 700 }}>
                  {formatPrice(s.stop_loss)}
                  <span style={{ color: "rgba(248,113,113,0.6)", fontSize: "0.6rem", marginLeft: 4 }}>
                    ({slDist > 0 ? ((slDist / entry) * 100).toFixed(2) : "—"}%)
                  </span>
                </span>
              </div>

              {/* Separator */}
              <div style={{ height: 1, background: "rgba(255,255,255,0.06)" }} />

              {/* TPs with R:R */}
              {tps.map(({ tp, rr, label }) => (
                <div key={label} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ color: "var(--text-muted)" }}>{label}</span>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <span style={{ color: "#34d399", fontWeight: 700 }}>{formatPrice(tp)}</span>
                    <span style={{
                      background: rr >= 2 ? "rgba(34,197,94,0.15)" : rr >= 1 ? "rgba(245,158,11,0.15)" : "rgba(239,68,68,0.12)",
                      color: rr >= 2 ? "#34d399" : rr >= 1 ? "#f59e0b" : "#f87171",
                      border: `1px solid ${rr >= 2 ? "rgba(34,197,94,0.3)" : rr >= 1 ? "rgba(245,158,11,0.3)" : "rgba(239,68,68,0.25)"}`,
                      borderRadius: 4, padding: "0 5px", fontSize: "0.62rem", fontWeight: 800,
                    }}>
                      {rr.toFixed(1)}R
                    </span>
                  </div>
                </div>
              ))}

              {tps.length === 0 && (
                <span style={{ color: "var(--text-muted)", fontSize: "0.63rem" }}>No TP levels set</span>
              )}
            </div>
          );
        })()}

        {/* Drawing mode indicator */}
        {drawingMode !== "none" && (
          <div style={{
            position: "absolute", top: 8, right: 72, zIndex: 20,
            background: "rgba(15,23,42,0.92)",
            border: "1px solid rgba(129,140,248,0.5)",
            borderRadius: 8, padding: "6px 12px", fontSize: "0.7rem",
            color: "#c4b5fd", fontWeight: 700,
          }}>
            {drawingMode === "hline" && "── Click to place Horizontal Line — ESC to cancel"}
            {drawingMode === "text" && "T Click anywhere on chart to place Text note — ESC to cancel"}
            {drawingMode === "trendline" && (pendingAnchor ? "📈 Click 2nd point to finish Trendline" : "📈 Click 1st anchor point for Trendline")}
            {drawingMode === "rectangle" && (pendingAnchor ? "🔲 Click opposite corner to finish Zone Box" : "🔲 Click 1st corner for Zone Box")}
            {drawingMode === "fibonacci" && (pendingAnchor ? "📐 Click 2nd point (impulse end 0%) — ESC to cancel" : "📐 Click 1st point (swing origin 100%) — ESC to cancel")}
            {drawingMode === "long_pos" && (pendingAnchor ? "🟢 Click Stop Loss level (auto-projects 2R TP)" : "🟢 Click Entry Price for Long Position R:R")}
            {drawingMode === "short_pos" && (pendingAnchor ? "🔴 Click Stop Loss level (auto-projects 2R TP)" : "🔴 Click Entry Price for Short Position R:R")}
            {drawingMode === "ruler" && (pendingAnchor ? "📏 Click 2nd point to measure ΔPrice / Bars" : "📏 Click 1st point to start Ruler")}
            {magnetMode && <span style={{ marginLeft: 8, color: "#38bdf8" }}>[🧲 OHLC Snap]</span>}
          </div>
        )}

        {/* Text Annotation Input Popover */}
        {textModalPoint && (
          <div style={{
            position: "absolute", top: "40%", left: "50%", transform: "translate(-50%, -50%)",
            zIndex: 30, background: "rgba(15,23,42,0.96)", border: "1px solid rgba(250,204,21,0.5)",
            borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 8, minWidth: 260,
            boxShadow: "0 12px 32px rgba(0,0,0,0.6)",
          }}>
            <div style={{ fontSize: "0.72rem", fontWeight: 800, color: "#facc15" }}>📝 Add Chart Note @ {formatPrice(textModalPoint.price)}</div>
            <input
              autoFocus
              value={textModalInput}
              onChange={e => setTextModalInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter" && textModalInput.trim()) {
                  commitDrawings([...drawingsRef.current, { id: `text-${Date.now()}`, type: "text", p: textModalPoint, text: textModalInput.trim(), color: "#facc15" }]);
                  setTextModalPoint(null);
                } else if (e.key === "Escape") {
                  setTextModalPoint(null);
                }
              }}
              placeholder="e.g. Bearish OB / Liquidity Target"
              style={{ padding: "6px 10px", borderRadius: 6, background: "rgba(0,0,0,0.4)", border: "1px solid var(--border)", color: "#fff", fontSize: "0.78rem", outline: "none" }}
            />
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              <button onClick={() => setTextModalPoint(null)} style={{ padding: "4px 10px", borderRadius: 6, background: "transparent", border: "1px solid var(--border)", color: "var(--text-muted)", fontSize: "0.7rem", cursor: "pointer" }}>Cancel</button>
              <button onClick={() => {
                if (textModalInput.trim()) {
                  commitDrawings([...drawingsRef.current, { id: `text-${Date.now()}`, type: "text", p: textModalPoint, text: textModalInput.trim(), color: "#facc15" }]);
                }
                setTextModalPoint(null);
              }} style={{ padding: "4px 12px", borderRadius: 6, background: "rgba(250,204,21,0.2)", border: "1px solid rgba(250,204,21,0.5)", color: "#facc15", fontSize: "0.7rem", fontWeight: 800, cursor: "pointer" }}>Add</button>
            </div>
          </div>
        )}
      </div>

      {/* ── RSI Sub-Pane (not rendered in compactToolbar / MTF Grid) ── */}
      {!compactToolbar && (
        <div style={{ borderTop: "1px solid var(--border)", position: "relative", display: indicators.rsi ? "block" : "none" }}>
          <div style={{ position: "absolute", top: 4, left: 12, zIndex: 10, pointerEvents: "none", fontSize: "0.65rem", fontWeight: 700, color: "rgba(245,158,11,0.8)", fontFamily: "'JetBrains Mono', monospace" }}>
            RSI({indConfig.rsiPeriod})
          </div>
          <div ref={rsiContainerRef} style={{ width: "100%", height: 100 }} />
        </div>
      )}

      {/* ── MACD Sub-Pane (not rendered in compactToolbar / MTF Grid) ── */}
      {!compactToolbar && (
        <div style={{ borderTop: "1px solid var(--border)", position: "relative", display: indicators.macd ? "block" : "none" }}>
          <div style={{
            position: "absolute", top: 4, left: 12, zIndex: 10, pointerEvents: "none",
            fontSize: "0.65rem", fontWeight: 700, fontFamily: "'JetBrains Mono', monospace",
            display: "flex", alignItems: "center", gap: 8,
          }}>
            <span style={{ color: "rgba(59,130,246,0.9)" }}>MACD({indConfig.macdFast},{indConfig.macdSlow},{indConfig.macdSignal})</span>
            <span style={{ color: "rgba(239,68,68,0.7)", fontSize: "0.58rem" }}>Signal</span>
            <span style={{ color: "rgba(100,116,139,0.6)", fontSize: "0.58rem" }}>📡 Signal Generator</span>
          </div>
          <div ref={macdContainerRef} style={{ width: "100%", height: 110 }} />
        </div>
      )}

      {/* ── Loading Overlay ── */}
      {isLoading && (
        <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, zIndex: 20, background: "rgba(10,14,23,0.6)", backdropFilter: "blur(4px)" }}>
          <div style={{ width: 28, height: 28, border: "2px solid var(--border)", borderTopColor: "var(--accent-blue)", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
          <span style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>Loading {symbol} ({timeframe})...</span>
        </div>
      )}

      {/* ── Error Overlay (working Retry via retryTrigger state!) ── */}
      {hasError && !isLoading && (
        <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, zIndex: 20, background: "rgba(10,14,23,0.85)", backdropFilter: "blur(4px)" }}>
          <div style={{ fontSize: "2rem" }}>⚠️</div>
          <div style={{ color: "var(--text-muted)", fontSize: "0.9rem", textAlign: "center" }}>
            Failed to load chart data for <strong style={{ color: "#fff" }}>{symbol}</strong>
          </div>
          <button
            onClick={() => {
              setHasError(false);
              setIsLoading(true);
              setRetryTrigger(n => n + 1);
            }}
            style={{ padding: "9px 22px", borderRadius: 10, border: "1px solid rgba(59,130,246,0.4)", background: "rgba(59,130,246,0.15)", color: "#60a5fa", cursor: "pointer", fontSize: "0.85rem", fontWeight: 700 }}
          >
            ↺ Retry
          </button>
        </div>
      )}
      </div>
    </div>
  );
}
