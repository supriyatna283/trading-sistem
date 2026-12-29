import { Time, LineData, HistogramData } from "lightweight-charts";

export interface IndicatorConfig {
  maType: "EMA" | "SMA";
  maFast: number;
  maMid: number;
  maSlow: number;
  rsiPeriod: number;
  macdFast: number;
  macdSlow: number;
  macdSignal: number;
  bbPeriod: number;
  bbStdDev: number;
}

export const DEFAULT_INDICATOR_CONFIG: IndicatorConfig = {
  maType: "EMA",
  maFast: 20,
  maMid: 50,
  maSlow: 200,
  rsiPeriod: 14,
  macdFast: 12,
  macdSlow: 26,
  macdSignal: 9,
  bbPeriod: 20,
  bbStdDev: 2,
};

export const INDICATOR_CONFIG_KEY = "chart-indicator-config-v1";

export function loadIndicatorConfig(): IndicatorConfig {
  try {
    const raw = localStorage.getItem(INDICATOR_CONFIG_KEY);
    if (!raw) return DEFAULT_INDICATOR_CONFIG;
    const parsed = JSON.parse(raw);
    return {
      maType: parsed.maType === "SMA" ? "SMA" : "EMA",
      maFast: clampInt(parsed.maFast, 2, 200, 20),
      maMid: clampInt(parsed.maMid, 5, 300, 50),
      maSlow: clampInt(parsed.maSlow, 10, 500, 200),
      rsiPeriod: clampInt(parsed.rsiPeriod, 2, 100, 14),
      macdFast: clampInt(parsed.macdFast, 2, 100, 12),
      macdSlow: clampInt(parsed.macdSlow, 5, 200, 26),
      macdSignal: clampInt(parsed.macdSignal, 2, 50, 9),
      bbPeriod: clampInt(parsed.bbPeriod, 5, 100, 20),
      bbStdDev: Math.max(0.5, Math.min(5, Number(parsed.bbStdDev) || 2)),
    };
  } catch {
    return DEFAULT_INDICATOR_CONFIG;
  }
}

export function saveIndicatorConfig(cfg: IndicatorConfig): void {
  try {
    localStorage.setItem(INDICATOR_CONFIG_KEY, JSON.stringify(cfg));
  } catch {}
}

function clampInt(v: any, min: number, max: number, def: number): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
}

/** Simple Moving Average */
export function calculateSMA(data: any[], period: number): LineData<Time>[] {
  if (data.length < period || period < 1) return [];
  const out: LineData<Time>[] = [];
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    sum += data[i].close;
    if (i >= period) sum -= data[i - period].close;
    if (i >= period - 1) {
      out.push({ time: data[i].time, value: sum / period });
    }
  }
  return out;
}

/**
 * SMA-Seeded Exponential Moving Average (matches TradingView / Binance).
 * Eliminates the initial-bar warmup bias caused by seeding at data[0].close.
 */
export function calculateEMA(data: any[], period: number): LineData<Time>[] {
  if (data.length === 0 || period < 1) return [];
  const k = 2 / (period + 1);
  if (data.length < period) {
    // Graceful fallback when fewer candles than period exist
    let ema = data[0].close;
    return data.map(d => {
      ema = (d.close - ema) * k + ema;
      return { time: d.time, value: ema };
    });
  }
  let sum = 0;
  for (let i = 0; i < period; i++) sum += data[i].close;
  let ema = sum / period;
  const out: LineData<Time>[] = [{ time: data[period - 1].time, value: ema }];
  for (let i = period; i < data.length; i++) {
    ema = (data[i].close - ema) * k + ema;
    out.push({ time: data[i].time, value: ema });
  }
  return out;
}

export function calculateMA(data: any[], period: number, type: "EMA" | "SMA"): LineData<Time>[] {
  return type === "SMA" ? calculateSMA(data, period) : calculateEMA(data, period);
}

/** Wilder's RSI */
export function calculateRSI(data: any[], period = 14): LineData<Time>[] {
  if (data.length < period + 1) return [];
  const rsiData: LineData<Time>[] = [];
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = data[i].close - data[i - 1].close;
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  let rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
  rsiData.push({ time: data[period].time, value: 100 - 100 / (1 + rs) });

  for (let i = period + 1; i < data.length; i++) {
    const diff = data[i].close - data[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
    rsiData.push({ time: data[i].time, value: 100 - 100 / (1 + rs) });
  }
  return rsiData;
}

/** Warmup-accurate MACD (SMA-seeded fast/slow EMAs + SMA-seeded signal EMA) */
export function calculateMACD(data: any[], fast = 12, slow = 26, signal = 9) {
  if (data.length < slow + signal) return { macdLine: [], signalLine: [], histogram: [] };

  const emaFast = calculateEMA(data, fast);
  const emaSlow = calculateEMA(data, slow);

  const fastByTime = new Map<number, number>();
  for (const pt of emaFast) fastByTime.set(pt.time as number, pt.value);

  const macdLine: LineData<Time>[] = [];
  for (const sPt of emaSlow) {
    const fVal = fastByTime.get(sPt.time as number);
    if (fVal !== undefined) {
      macdLine.push({ time: sPt.time, value: fVal - sPt.value });
    }
  }

  const signalLine: LineData<Time>[] = [];
  const histogram: HistogramData<Time>[] = [];
  if (macdLine.length >= signal) {
    const k = 2 / (signal + 1);
    let sigSum = 0;
    for (let i = 0; i < signal; i++) sigSum += macdLine[i].value;
    let sigEma = sigSum / signal;

    for (let i = signal - 1; i < macdLine.length; i++) {
      if (i > signal - 1) {
        sigEma = (macdLine[i].value - sigEma) * k + sigEma;
      }
      signalLine.push({ time: macdLine[i].time, value: sigEma });
      const val = macdLine[i].value - sigEma;
      const prevHist = histogram.length > 0 ? histogram[histogram.length - 1].value : 0;
      histogram.push({
        time: macdLine[i].time,
        value: val,
        color: val >= 0
          ? (val >= prevHist ? "rgba(34,197,94,0.8)" : "rgba(34,197,94,0.4)")
          : (val <= prevHist ? "rgba(239,68,68,0.8)" : "rgba(239,68,68,0.4)"),
      });
    }
  }
  return { macdLine, signalLine, histogram };
}

export function calculateBollingerBands(data: any[], period = 20, stdDev = 2) {
  const upper: LineData<Time>[] = [];
  const middle: LineData<Time>[] = [];
  const lower: LineData<Time>[] = [];
  for (let i = period - 1; i < data.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += data[j].close;
    const avg = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = data[j].close - avg;
      sq += diff * diff;
    }
    const sd = Math.sqrt(sq / period);
    const t = data[i].time;
    middle.push({ time: t, value: avg });
    upper.push({ time: t, value: avg + stdDev * sd });
    lower.push({ time: t, value: avg - stdDev * sd });
  }
  return { upper, middle, lower };
}

export function calculateATR(data: any[], period = 14): number {
  if (data.length < period + 1) return 0;
  const slice = data.slice(-period - 1);
  let sum = 0;
  for (let i = 1; i < slice.length; i++) {
    const d = slice[i];
    const prev = slice[i - 1];
    sum += Math.max(d.high - d.low, Math.abs(d.high - prev.close), Math.abs(d.low - prev.close));
  }
  return sum / period;
}

/** Session VWAP (anchored to UTC day) */
export function calculateVWAP(data: any[]): LineData<Time>[] {
  const out: LineData<Time>[] = [];
  let cumTPV = 0;
  let cumVol = 0;
  let currentDay = -1;
  for (const d of data) {
    const day = Math.floor(((d.time as number) * 1000) / 86400000);
    if (day !== currentDay) {
      currentDay = day;
      cumTPV = 0;
      cumVol = 0;
    }
    const tp = (d.high + d.low + d.close) / 3;
    const v = d.volume || 0;
    cumTPV += tp * v;
    cumVol += v;
    out.push({ time: d.time, value: cumVol > 0 ? cumTPV / cumVol : d.close });
  }
  return out;
}

/** Average Daily Range (ADR) Consumed % from candles (used by ICTContextPanel) */
export function calculateADRConsumedPct(data: any[]): number | undefined {
  if (data.length < 20) return undefined;
  const byDay = new Map<number, { high: number; low: number }>();
  for (const d of data) {
    const day = Math.floor(((d.time as number) * 1000) / 86400000);
    const prev = byDay.get(day);
    if (!prev) byDay.set(day, { high: d.high, low: d.low });
    else {
      if (d.high > prev.high) prev.high = d.high;
      if (d.low < prev.low) prev.low = d.low;
    }
  }
  const days = Array.from(byDay.entries()).sort((a, b) => a[0] - b[0]);
  if (days.length < 2) return undefined;
  const today = days[days.length - 1][1];
  const past = days.slice(Math.max(0, days.length - 15), days.length - 1);
  if (past.length === 0) return undefined;
  const avgRange = past.reduce((acc, [, r]) => acc + (r.high - r.low), 0) / past.length;
  if (avgRange <= 0) return undefined;
  return ((today.high - today.low) / avgRange) * 100;
}

/** Fixed-range Volume Profile (POC + 70% Value Area) */
export function calculateVolumeProfile(data: any[], bins = 24): { poc: number; vah: number; val: number } | null {
  if (data.length < 20) return null;
  let priceMin = Infinity, priceMax = -Infinity;
  for (const d of data) {
    if (d.low < priceMin) priceMin = d.low;
    if (d.high > priceMax) priceMax = d.high;
  }
  if (!(priceMax > priceMin)) return null;
  const binSize = (priceMax - priceMin) / bins;
  const volumeAtPrice = new Array(bins).fill(0);
  for (const d of data) {
    const v = d.volume || 0;
    const candleRange = (d.high - d.low) || binSize;
    for (let b = 0; b < bins; b++) {
      const bLow = priceMin + b * binSize;
      const bHigh = bLow + binSize;
      const overlap = Math.max(0, Math.min(d.high, bHigh) - Math.max(d.low, bLow));
      volumeAtPrice[b] += v * (overlap / candleRange);
    }
  }
  let pocIdx = 0;
  for (let b = 1; b < bins; b++) if (volumeAtPrice[b] > volumeAtPrice[pocIdx]) pocIdx = b;
  const poc = priceMin + (pocIdx + 0.5) * binSize;
  const totalVol = volumeAtPrice.reduce((a, b) => a + b, 0);
  const target = totalVol * 0.70;
  let vaVol = volumeAtPrice[pocIdx];
  let lowIdx = pocIdx, highIdx = pocIdx;
  while (vaVol < target && (lowIdx > 0 || highIdx < bins - 1)) {
    const expandLow = lowIdx > 0 ? volumeAtPrice[lowIdx - 1] : 0;
    const expandHigh = highIdx < bins - 1 ? volumeAtPrice[highIdx + 1] : 0;
    if (expandHigh >= expandLow && highIdx < bins - 1) {
      highIdx++; vaVol += volumeAtPrice[highIdx];
    } else if (lowIdx > 0) {
      lowIdx--; vaVol += volumeAtPrice[lowIdx];
    } else {
      break;
    }
  }
  return {
    poc,
    vah: priceMin + (highIdx + 1) * binSize,
    val: priceMin + lowIdx * binSize,
  };
}

/**
 * O(1) Incremental Indicator State for live WebSocket kline ticks.
 * Avoids recalculating 500+ candles synchronously on every WS tick.
 */
export interface IncrementalIndicatorState {
  lastClosedTime: number;
  lastClosedClose: number;
  emaFastPrev: number | null;
  emaMidPrev: number | null;
  emaSlowPrev: number | null;
  rsiAvgGainPrev: number | null;
  rsiAvgLossPrev: number | null;
  macdFastPrev: number | null;
  macdSlowPrev: number | null;
  macdSignalPrev: number | null;
  macdHistPrev: number;
  vwapDay: number;
  vwapCumTPVPrev: number;
  vwapCumVolPrev: number;
}

export function buildIncrementalState(data: any[], cfg: IndicatorConfig): IncrementalIndicatorState | null {
  if (data.length < 2) return null;
  // Snapshot state up to the second-to-last bar (last bar is live/forming)
  const closed = data.slice(0, -1);
  const lastClosed = closed[closed.length - 1];

  const emaF = calculateEMA(closed, cfg.maFast);
  const emaM = calculateEMA(closed, cfg.maMid);
  const emaS = calculateEMA(closed, cfg.maSlow);

  // Wilder RSI avgGain/avgLoss at end of closed bars
  let avgGain: number | null = null;
  let avgLoss: number | null = null;
  if (closed.length >= cfg.rsiPeriod + 1) {
    let g = 0, l = 0;
    for (let i = 1; i <= cfg.rsiPeriod; i++) {
      const diff = closed[i].close - closed[i - 1].close;
      if (diff > 0) g += diff; else l -= diff;
    }
    avgGain = g / cfg.rsiPeriod;
    avgLoss = l / cfg.rsiPeriod;
    for (let i = cfg.rsiPeriod + 1; i < closed.length; i++) {
      const diff = closed[i].close - closed[i - 1].close;
      avgGain = (avgGain * (cfg.rsiPeriod - 1) + (diff > 0 ? diff : 0)) / cfg.rsiPeriod;
      avgLoss = (avgLoss * (cfg.rsiPeriod - 1) + (diff < 0 ? -diff : 0)) / cfg.rsiPeriod;
    }
  }

  const mFast = calculateEMA(closed, cfg.macdFast);
  const mSlow = calculateEMA(closed, cfg.macdSlow);
  const macdObj = calculateMACD(closed, cfg.macdFast, cfg.macdSlow, cfg.macdSignal);

  // VWAP cumulative up to last closed bar of current UTC day
  let vwapDay = -1, cumTPV = 0, cumVol = 0;
  for (const d of closed) {
    const day = Math.floor(((d.time as number) * 1000) / 86400000);
    if (day !== vwapDay) { vwapDay = day; cumTPV = 0; cumVol = 0; }
    const tp = (d.high + d.low + d.close) / 3;
    const v = d.volume || 0;
    cumTPV += tp * v;
    cumVol += v;
  }

  return {
    lastClosedTime: lastClosed.time as number,
    lastClosedClose: lastClosed.close,
    emaFastPrev: emaF.length ? emaF[emaF.length - 1].value : null,
    emaMidPrev: emaM.length ? emaM[emaM.length - 1].value : null,
    emaSlowPrev: emaS.length ? emaS[emaS.length - 1].value : null,
    rsiAvgGainPrev: avgGain,
    rsiAvgLossPrev: avgLoss,
    macdFastPrev: mFast.length ? mFast[mFast.length - 1].value : null,
    macdSlowPrev: mSlow.length ? mSlow[mSlow.length - 1].value : null,
    macdSignalPrev: macdObj.signalLine.length ? macdObj.signalLine[macdObj.signalLine.length - 1].value : null,
    macdHistPrev: macdObj.histogram.length ? macdObj.histogram[macdObj.histogram.length - 1].value : 0,
    vwapDay,
    vwapCumTPVPrev: cumTPV,
    vwapCumVolPrev: cumVol,
  };
}

/** O(1) incremental tick computation for live bar (only touches last bar + O(bbPeriod) slice for BB/SMA) */
export function computeTickIndicators(
  state: IncrementalIndicatorState,
  currentData: any[],
  tick: { time: Time; open: number; high: number; low: number; close: number; volume: number },
  cfg: IndicatorConfig,
) {
  const c = tick.close;
  const t = tick.time;

  const smaTail = (period: number): number | null => {
    if (currentData.length < period) return null;
    let s = 0;
    for (let i = currentData.length - period; i < currentData.length; i++) s += currentData[i].close;
    return s / period;
  };

  const emaStep = (prev: number | null, period: number) =>
    prev !== null ? (c - prev) * (2 / (period + 1)) + prev : null;

  const maFast = cfg.maType === "SMA" ? smaTail(cfg.maFast) : emaStep(state.emaFastPrev, cfg.maFast);
  const maMid  = cfg.maType === "SMA" ? smaTail(cfg.maMid)  : emaStep(state.emaMidPrev, cfg.maMid);
  const maSlow = cfg.maType === "SMA" ? smaTail(cfg.maSlow) : emaStep(state.emaSlowPrev, cfg.maSlow);

  // Bollinger Bands over last bbPeriod bars (O(bbPeriod) ~ 20 ops)
  let bb: { upper: number; middle: number; lower: number } | null = null;
  if (currentData.length >= cfg.bbPeriod) {
    let sum = 0;
    for (let i = currentData.length - cfg.bbPeriod; i < currentData.length; i++) sum += currentData[i].close;
    const avg = sum / cfg.bbPeriod;
    let sq = 0;
    for (let i = currentData.length - cfg.bbPeriod; i < currentData.length; i++) {
      const diff = currentData[i].close - avg;
      sq += diff * diff;
    }
    const sd = Math.sqrt(sq / cfg.bbPeriod);
    bb = { upper: avg + cfg.bbStdDev * sd, middle: avg, lower: avg - cfg.bbStdDev * sd };
  }

  // RSI O(1)
  let rsi: number | null = null;
  if (state.rsiAvgGainPrev !== null && state.rsiAvgLossPrev !== null) {
    const diff = c - state.lastClosedClose;
    const ag = (state.rsiAvgGainPrev * (cfg.rsiPeriod - 1) + (diff > 0 ? diff : 0)) / cfg.rsiPeriod;
    const al = (state.rsiAvgLossPrev * (cfg.rsiPeriod - 1) + (diff < 0 ? -diff : 0)) / cfg.rsiPeriod;
    const rs = al === 0 ? 100 : ag / al;
    rsi = 100 - 100 / (1 + rs);
  }

  // MACD O(1)
  let macd: { line: number; signal: number; hist: number; histColor: string } | null = null;
  if (state.macdFastPrev !== null && state.macdSlowPrev !== null && state.macdSignalPrev !== null) {
    const mf = (c - state.macdFastPrev) * (2 / (cfg.macdFast + 1)) + state.macdFastPrev;
    const ms = (c - state.macdSlowPrev) * (2 / (cfg.macdSlow + 1)) + state.macdSlowPrev;
    const line = mf - ms;
    const sig = (line - state.macdSignalPrev) * (2 / (cfg.macdSignal + 1)) + state.macdSignalPrev;
    const hist = line - sig;
    const histColor = hist >= 0
      ? (hist >= state.macdHistPrev ? "rgba(34,197,94,0.8)" : "rgba(34,197,94,0.4)")
      : (hist <= state.macdHistPrev ? "rgba(239,68,68,0.8)" : "rgba(239,68,68,0.4)");
    macd = { line, signal: sig, hist, histColor };
  }

  // VWAP O(1)
  const day = Math.floor(((t as number) * 1000) / 86400000);
  const tp = (tick.high + tick.low + tick.close) / 3;
  const baseTPV = day === state.vwapDay ? state.vwapCumTPVPrev : 0;
  const baseVol = day === state.vwapDay ? state.vwapCumVolPrev : 0;
  const totVol = baseVol + tick.volume;
  const vwap = totVol > 0 ? (baseTPV + tp * tick.volume) / totVol : c;

  return { time: t, maFast, maMid, maSlow, bb, rsi, macd, vwap };
}
