import { IChartApi, ISeriesApi, Time } from "lightweight-charts";
import { formatPrice as fmtPrice } from "@/lib/utils";

export type DrawingToolMode =
  | "none"
  | "hline"
  | "trendline"
  | "rectangle"
  | "fibonacci"
  | "long_pos"
  | "short_pos"
  | "ruler"
  | "text";

export interface AnchorPoint {
  time: number; // unix seconds
  price: number;
}

export type DrawingObject =
  | { id: string; type: "hline"; price: number; color?: string; label?: string }
  | { id: string; type: "trendline"; p1: AnchorPoint; p2: AnchorPoint; color?: string }
  | { id: string; type: "rectangle"; p1: AnchorPoint; p2: AnchorPoint; color?: string }
  | { id: string; type: "fibonacci"; p1: AnchorPoint; p2: AnchorPoint }
  | { id: string; type: "long_pos" | "short_pos"; p1: AnchorPoint; slPrice: number; tpPrice: number; endTime: number }
  | { id: string; type: "ruler"; p1: AnchorPoint; p2: AnchorPoint }
  | { id: string; type: "text"; p: AnchorPoint; text: string; color?: string };

const storageKeyV2 = (symbol: string) => `chart-drawings-v2-${symbol}`;
const storageKeyLegacy = (symbol: string) => `chart-drawings-${symbol}`;

export function loadDrawingsV2(symbol: string): DrawingObject[] {
  try {
    const raw = localStorage.getItem(storageKeyV2(symbol));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
    // Migrate legacy hline drawings if present
    const legacyRaw = localStorage.getItem(storageKeyLegacy(symbol));
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw);
      if (Array.isArray(legacy)) {
        return legacy
          .filter((d: any) => typeof d?.price === "number")
          .map((d: any, i: number) => ({
            id: `legacy-${i}-${Date.now()}`,
            type: "hline" as const,
            price: d.price,
            label: d.label || fmtPrice(d.price),
            color: "#818cf8",
          }));
      }
    }
  } catch {}
  return [];
}

export function saveDrawingsV2(symbol: string, drawings: DrawingObject[]): void {
  try {
    // Do not persist temporary ruler measurements
    const persistable = drawings.filter(d => d.type !== "ruler");
    localStorage.setItem(storageKeyV2(symbol), JSON.stringify(persistable));
  } catch {}
}

/** Snap clicked price to nearest OHLC of the candle at that timestamp when Magnet Mode is enabled. */
export function snapPriceWithMagnet(
  rawPrice: number,
  clickTime: number | null,
  candles: any[],
  enabled: boolean
): number {
  if (!enabled || !clickTime || candles.length === 0) return rawPrice;
  // Find candle matching clickTime (or nearest)
  let bestCandle = candles[0];
  let bestDt = Math.abs((candles[0].time as number) - clickTime);
  for (let i = 1; i < candles.length; i++) {
    const dt = Math.abs((candles[i].time as number) - clickTime);
    if (dt < bestDt) {
      bestDt = dt;
      bestCandle = candles[i];
    }
  }
  const ohlc = [bestCandle.open, bestCandle.high, bestCandle.low, bestCandle.close].filter(
    (v: any) => typeof v === "number" && Number.isFinite(v)
  );
  if (ohlc.length === 0) return rawPrice;
  return ohlc.reduce((best, cur) => (Math.abs(cur - rawPrice) < Math.abs(best - rawPrice) ? cur : best), ohlc[0]);
}

function timeToX(chart: IChartApi, candles: any[], targetTime: number): number | null {
  const ts = chart.timeScale();
  const direct = ts.timeToCoordinate(targetTime as Time);
  if (direct !== null) return direct;
  if (candles.length < 2) return null;
  // Extrapolate X coordinate for points beyond right/left edge using average bar spacing
  const firstT = candles[0].time as number;
  const lastT = candles[candles.length - 1].time as number;
  const step = Math.max(1, (lastT - firstT) / (candles.length - 1));
  const logical = (targetTime - firstT) / step;
  return ts.logicalToCoordinate(logical as any);
}

/** Render all persisted & in-progress drawings onto the transparent overlay canvas. */
export function renderDrawingsOnCanvas(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  chart: IChartApi,
  series: ISeriesApi<any>,
  candles: any[],
  drawings: DrawingObject[],
  preview?: { mode: DrawingToolMode; p1: AnchorPoint; cursor: AnchorPoint } | null
) {
  const drawList: DrawingObject[] = [...drawings];

  // Append live preview object while placing 2nd point
  if (preview && preview.p1 && preview.cursor) {
    const { mode, p1, cursor } = preview;
    if (mode === "trendline") {
      drawList.push({ id: "__preview", type: "trendline", p1, p2: cursor, color: "#60a5fa" });
    } else if (mode === "rectangle") {
      drawList.push({ id: "__preview", type: "rectangle", p1, p2: cursor, color: "#a78bfa" });
    } else if (mode === "fibonacci") {
      drawList.push({ id: "__preview", type: "fibonacci", p1, p2: cursor });
    } else if (mode === "ruler") {
      drawList.push({ id: "__preview", type: "ruler", p1, p2: cursor });
    } else if (mode === "long_pos" || mode === "short_pos") {
      const risk = Math.max(Math.abs(p1.price - cursor.price), p1.price * 0.002);
      const sl = mode === "long_pos" ? Math.min(p1.price - risk, cursor.price) : Math.max(p1.price + risk, cursor.price);
      const tp = mode === "long_pos" ? p1.price + Math.abs(p1.price - sl) * 2 : p1.price - Math.abs(sl - p1.price) * 2;
      drawList.push({ id: "__preview", type: mode, p1, slPrice: sl, tpPrice: tp, endTime: cursor.time });
    }
  }

  for (const d of drawList) {
    const isPreview = d.id === "__preview";
    ctx.save();
    if (isPreview) ctx.globalAlpha = 0.82;

    if (d.type === "hline") {
      const y = series.priceToCoordinate(d.price);
      if (y === null) { ctx.restore(); continue; }
      const color = d.color || "#818cf8";
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();

      // Pill label on right side
      const txt = d.label || `─ ${fmtPrice(d.price)}`;
      ctx.font = "bold 10px 'JetBrains Mono', monospace";
      const tw = ctx.measureText(txt).width + 10;
      ctx.fillStyle = "rgba(15,23,42,0.9)";
      ctx.fillRect(W - tw - 66, y - 9, tw, 17);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.strokeRect(W - tw - 66, y - 9, tw, 17);
      ctx.fillStyle = color;
      ctx.fillText(txt, W - tw - 61, y + 3);
    }

    else if (d.type === "trendline") {
      const x1 = timeToX(chart, candles, d.p1.time);
      const x2 = timeToX(chart, candles, d.p2.time);
      const y1 = series.priceToCoordinate(d.p1.price);
      const y2 = series.priceToCoordinate(d.p2.price);
      if (x1 === null || x2 === null || y1 === null || y2 === null) { ctx.restore(); continue; }

      const color = d.color || "#38bdf8";
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.setLineDash(isPreview ? [5, 4] : []);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Anchor dots
      for (const [x, y] of [[x1, y1], [x2, y2]]) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, y, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    else if (d.type === "rectangle") {
      const x1 = timeToX(chart, candles, d.p1.time);
      const x2 = timeToX(chart, candles, d.p2.time);
      const y1 = series.priceToCoordinate(d.p1.price);
      const y2 = series.priceToCoordinate(d.p2.price);
      if (x1 === null || x2 === null || y1 === null || y2 === null) { ctx.restore(); continue; }

      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const rw = Math.max(4, Math.abs(x2 - x1));
      const rh = Math.max(4, Math.abs(y2 - y1));

      ctx.fillStyle = "rgba(139, 92, 246, 0.14)";
      ctx.fillRect(left, top, rw, rh);
      ctx.strokeStyle = d.color || "rgba(167, 139, 250, 0.85)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash(isPreview ? [4, 4] : []);
      ctx.strokeRect(left, top, rw, rh);
      ctx.setLineDash([]);

      const hi = Math.max(d.p1.price, d.p2.price);
      const lo = Math.min(d.p1.price, d.p2.price);
      const pct = lo > 0 ? (((hi - lo) / lo) * 100).toFixed(2) : "0";
      ctx.font = "bold 9px 'JetBrains Mono', monospace";
      ctx.fillStyle = "#c4b5fd";
      ctx.fillText(`ZONE ${fmtPrice(lo)}–${fmtPrice(hi)} (${pct}%)`, left + 6, top + 13);
    }

    else if (d.type === "fibonacci") {
      // Directional Fibonacci: respects click order (p1 -> p2)!
      // p1 = 100% origin, p2 = 0% impulse end (standard TradingView retracement pullback convention)
      const x1 = timeToX(chart, candles, d.p1.time);
      const x2 = timeToX(chart, candles, d.p2.time);
      if (x1 === null || x2 === null) { ctx.restore(); continue; }

      const left = Math.min(x1, x2);
      const right = Math.max(x1, x2, left + 90);
      const diff = d.p2.price - d.p1.price; // positive = UP impulse, negative = DOWN impulse

      const levels = [
        { r: 0.0,   color: "#94a3b8" },
        { r: 0.236, color: "#f59e0b" },
        { r: 0.382, color: "#10b981" },
        { r: 0.5,   color: "#facc15" },
        { r: 0.618, color: "#a78bfa" },
        { r: 0.786, color: "#ec4899" },
        { r: 1.0,   color: "#94a3b8" },
      ];

      // Golden pocket shading (0.618 - 0.786 OTE)
      const y618 = series.priceToCoordinate(d.p2.price - diff * 0.618);
      const y786 = series.priceToCoordinate(d.p2.price - diff * 0.786);
      if (y618 !== null && y786 !== null) {
        ctx.fillStyle = "rgba(167, 139, 250, 0.12)";
        ctx.fillRect(left, Math.min(y618, y786), right - left, Math.abs(y786 - y618));
      }

      ctx.font = "bold 9px 'JetBrains Mono', monospace";
      for (const lv of levels) {
        const px = d.p2.price - diff * lv.r;
        const y = series.priceToCoordinate(px);
        if (y === null) continue;
        ctx.strokeStyle = lv.color;
        ctx.lineWidth = lv.r === 0.618 || lv.r === 0.5 ? 1.5 : 1;
        ctx.setLineDash(lv.r === 0 || lv.r === 1 ? [] : [4, 3]);
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(right, y);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = lv.color;
        ctx.fillText(`${(lv.r * 100).toFixed(1)}% (${fmtPrice(px)})`, left + 4, y - 3);
      }
    }

    else if (d.type === "long_pos" || d.type === "short_pos") {
      const x1 = timeToX(chart, candles, d.p1.time);
      const x2Raw = timeToX(chart, candles, d.endTime);
      const yEntry = series.priceToCoordinate(d.p1.price);
      const ySL = series.priceToCoordinate(d.slPrice);
      const yTP = series.priceToCoordinate(d.tpPrice);
      if (x1 === null || yEntry === null || ySL === null || yTP === null) { ctx.restore(); continue; }

      const left = x1;
      const boxW = Math.max(120, x2Raw !== null ? Math.abs(x2Raw - x1) : 140);

      // Profit zone (green)
      const tpTop = Math.min(yEntry, yTP);
      const tpH = Math.max(4, Math.abs(yTP - yEntry));
      ctx.fillStyle = "rgba(16, 185, 129, 0.16)";
      ctx.fillRect(left, tpTop, boxW, tpH);
      ctx.strokeStyle = "rgba(16, 185, 129, 0.85)";
      ctx.lineWidth = 1.2;
      ctx.strokeRect(left, tpTop, boxW, tpH);

      // Risk zone (red)
      const slTop = Math.min(yEntry, ySL);
      const slH = Math.max(4, Math.abs(ySL - yEntry));
      ctx.fillStyle = "rgba(239, 68, 68, 0.16)";
      ctx.fillRect(left, slTop, boxW, slH);
      ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
      ctx.strokeRect(left, slTop, boxW, slH);

      // Entry center line
      ctx.strokeStyle = "#f8fafc";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(left, yEntry);
      ctx.lineTo(left + boxW, yEntry);
      ctx.stroke();

      const risk = Math.abs(d.p1.price - d.slPrice);
      const reward = Math.abs(d.tpPrice - d.p1.price);
      const rr = risk > 0 ? (reward / risk).toFixed(2) : "0";
      const riskPct = d.p1.price > 0 ? ((risk / d.p1.price) * 100).toFixed(2) : "0";
      const rewPct = d.p1.price > 0 ? ((reward / d.p1.price) * 100).toFixed(2) : "0";

      ctx.font = "bold 10px 'JetBrains Mono', monospace";
      ctx.fillStyle = "#34d399";
      ctx.fillText(`TP ${fmtPrice(d.tpPrice)} (+${rewPct}%)`, left + 6, tpTop + 13);
      ctx.fillStyle = "#f87171";
      ctx.fillText(`SL ${fmtPrice(d.slPrice)} (-${riskPct}%)`, left + 6, slTop + slH - 5);

      // R:R Badge on entry line
      const badge = `${d.type === "long_pos" ? "LONG" : "SHORT"} R:R 1:${rr}`;
      const bw = ctx.measureText(badge).width + 12;
      ctx.fillStyle = "rgba(15, 23, 42, 0.92)";
      ctx.fillRect(left + 6, yEntry - 9, bw, 18);
      ctx.strokeStyle = "#facc15";
      ctx.strokeRect(left + 6, yEntry - 9, bw, 18);
      ctx.fillStyle = "#facc15";
      ctx.fillText(badge, left + 12, yEntry + 3);
    }

    else if (d.type === "ruler") {
      const x1 = timeToX(chart, candles, d.p1.time);
      const x2 = timeToX(chart, candles, d.p2.time);
      const y1 = series.priceToCoordinate(d.p1.price);
      const y2 = series.priceToCoordinate(d.p2.price);
      if (x1 === null || x2 === null || y1 === null || y2 === null) { ctx.restore(); continue; }

      const deltaP = d.p2.price - d.p1.price;
      const pct = d.p1.price > 0 ? (deltaP / d.p1.price) * 100 : 0;
      const isUp = deltaP >= 0;
      const col = isUp ? "#10b981" : "#ef4444";

      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      ctx.fillStyle = isUp ? "rgba(16,185,129,0.12)" : "rgba(239,68,68,0.12)";
      ctx.fillRect(left, top, Math.abs(x2 - x1), Math.abs(y2 - y1));
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(left, top, Math.abs(x2 - x1), Math.abs(y2 - y1));
      ctx.setLineDash([]);

      // Count bars & elapsed duration
      const tMin = Math.min(d.p1.time, d.p2.time);
      const tMax = Math.max(d.p1.time, d.p2.time);
      const bars = candles.filter(c => (c.time as number) >= tMin && (c.time as number) <= tMax).length;
      const hrs = Math.abs(d.p2.time - d.p1.time) / 3600;
      const durStr = hrs >= 24 ? `${(hrs / 24).toFixed(1)}d` : `${hrs.toFixed(1)}h`;
      const label = `${deltaP >= 0 ? "+" : ""}${fmtPrice(deltaP)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) · ${bars} bars · ${durStr}`;

      ctx.font = "bold 10px 'JetBrains Mono', monospace";
      const lw = ctx.measureText(label).width + 14;
      const bx = Math.min(W - lw - 10, Math.max(6, left));
      const by = Math.max(22, top - 24);
      ctx.fillStyle = "rgba(15,23,42,0.95)";
      ctx.fillRect(bx, by, lw, 20);
      ctx.strokeStyle = col;
      ctx.strokeRect(bx, by, lw, 20);
      ctx.fillStyle = col;
      ctx.fillText(label, bx + 7, by + 13);
    }

    else if (d.type === "text") {
      const x = timeToX(chart, candles, d.p.time);
      const y = series.priceToCoordinate(d.p.price);
      if (x === null || y === null) { ctx.restore(); continue; }
      const col = d.color || "#facc15";
      ctx.font = "bold 11px 'Inter', sans-serif";
      const tw = ctx.measureText(d.text).width + 14;
      ctx.fillStyle = "rgba(15,23,42,0.9)";
      ctx.fillRect(x - 4, y - 14, tw, 20);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1;
      ctx.strokeRect(x - 4, y - 14, tw, 20);
      ctx.fillStyle = col;
      ctx.fillText(d.text, x + 3, y);
    }

    ctx.restore();
  }
}
