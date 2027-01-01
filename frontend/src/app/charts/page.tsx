"use client";

import MainLayout from "@/components/layout/MainLayout";
import TradingViewChart, { SetupOverlay } from "@/components/charts/TradingViewChart";
import AIAnalysisPanel from "@/components/charts/AIAnalysisPanel";
import MarketScreenerModal from "@/components/charts/MarketScreenerModal";
import DerivativesBar from "@/components/charts/DerivativesBar";
import SymbolNotesPanel from "@/components/charts/SymbolNotesPanel";
import ICTContextPanel from "@/components/charts/ICTContextPanel";
import { useState, useEffect, useCallback, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { api } from "@/lib/api";
import { API_URL, debounce } from "@/lib/utils";

const MTF_TIMEFRAMES = [
  { tf: "1w", label: "1W" },
  { tf: "1d", label: "1D" },
  { tf: "4h", label: "4H" },
  { tf: "1h", label: "1H" },
  { tf: "30m", label: "30m" },
  { tf: "15m", label: "15m" },
  { tf: "5m", label: "5m" },
  { tf: "1m", label: "1m" },
];

// Popular liquid pairs for quick access
const QUICK_PAIRS = [
  "BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT","DOGEUSDT",
  "ADAUSDT","AVAXUSDT","LINKUSDT","DOTUSDT","HYPEUSDT","ARBUSDT",
  "OPUSDT","SUIUSDT","INJUSDT","APTUSDT","NEARUSDT","UNIUSDT",
];

function Toast({ message, type, onClose }: { message: string; type: "error" | "success"; onClose: () => void }) {
  useEffect(() => {
    const t = setTimeout(onClose, 3500);
    return () => clearTimeout(t);
  }, [onClose]);
  return (
    <div style={{
      position: "fixed", bottom: 24, right: 24, zIndex: 9999,
      padding: "12px 20px", borderRadius: 12,
      background: type === "error" ? "rgba(239,68,68,0.15)" : "rgba(16,185,129,0.15)",
      border: `1px solid ${type === "error" ? "rgba(239,68,68,0.4)" : "rgba(16,185,129,0.4)"}`,
      color: type === "error" ? "#f87171" : "#10b981",
      fontSize: "0.85rem", fontWeight: 700, backdropFilter: "blur(8px)",
      display: "flex", alignItems: "center", gap: 10,
      boxShadow: "0 8px 32px rgba(0,0,0,0.4)",
    }}>
      {type === "error" ? "⚠️" : "✅"} {message}
      <button onClick={onClose} style={{ background: "none", border: "none", color: "inherit", cursor: "pointer", fontSize: "1rem", padding: 0, marginLeft: 4 }}>✕</button>
    </div>
  );
}

import { Suspense } from "react";

function ChartsPageContent() {
  const searchParams = useSearchParams();
  const initSymbol = searchParams.get("symbol") || "BTCUSDT";
  const initTf = searchParams.get("tf") || "1h";
  const initAi = searchParams.get("ai") === "true";

  const [selectedSymbol, setSelectedSymbol] = useState(initSymbol);
  const [searchInput, setSearchInput] = useState("");
  const [allSymbols, setAllSymbols] = useState<string[]>([]);
  const [selectedSetup, setSelectedSetup] = useState<SetupOverlay | null>(null);
  const [chartContext, setChartContext] = useState<{
    lastPrice: number | null;
    fibData: any;
    adr?: number;
    atr?: number;
    vpLevels?: { poc: number; vah: number; val: number } | null;
    confluenceZones?: any[];
    smcSummary?: any;
    pattern?: any;
  }>({
    lastPrice: null,
    fibData: null,
    adr: undefined,
  });
  const [noteKeyLevels, setNoteKeyLevels] = useState<{ label: string; price: number }[]>([]);
  const [isMTFGrid, setIsMTFGrid] = useState(false);
  const [mtfLayout, setMtfLayout] = useState<"2x1" | "swing" | "2x2" | "4x2">("2x2");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showWatchlist, setShowWatchlist] = useState(true);
  const [watchlist, setWatchlist] = useState<string[]>([]);
  const [watchlistInput, setWatchlistInput] = useState("");
  const [mtfData, setMtfData] = useState<Record<string, { candles: any[]; source: string; isSynthetic: boolean }>>({});
  const [isMtfLoading, setIsMtfLoading] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: "error" | "success" } | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [showSearch, setShowSearch] = useState(false);
  const [activeTimeframe, setActiveTimeframe] = useState(initTf);
  const [showAIPanel, setShowAIPanel] = useState(initAi);
  const [showScreener, setShowScreener] = useState(false); // Do not auto-block chart on page load
  const [showNotes, setShowNotes] = useState(false);
  const [showICT,   setShowICT]   = useState(true);   // Live ICT & Quant Intelligence Panel open by default
  // FIX #9: Live prices for watchlist
  const [watchlistPrices, setWatchlistPrices] = useState<Record<string, { price: number; chg: number }>>({});
  const pageRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const mtfAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("chart-watchlist");
      if (saved) setWatchlist(JSON.parse(saved));
      else setWatchlist(["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT"]);
    } catch (_) {}
  }, []);

  const saveWatchlist = (list: string[]) => {
    setWatchlist(list);
    localStorage.setItem("chart-watchlist", JSON.stringify(list));
  };

  const addToWatchlist = (sym: string) => {
    const s = sym.trim().toUpperCase();
    if (!s || watchlist.includes(s)) return;
    saveWatchlist([...watchlist, s.endsWith("USDT") ? s : `${s}USDT`]);
  };

  const removeFromWatchlist = (sym: string) => saveWatchlist(watchlist.filter(s => s !== sym));

  useEffect(() => {
    const fetchData = async () => {
      try {
        const symbolsRes = await api.getSymbols().catch(() => ({ symbols: [] }));
        const syms = Array.isArray(symbolsRes?.symbols) ? symbolsRes.symbols : [];
        setAllSymbols(syms.length > 0 ? syms.map((s: any) => s.symbol) : QUICK_PAIRS);
      } catch (err) {
        console.error(err);
      }
    };
    fetchData();
  }, []);

  // Poll live prices for watchlist every 15s via backend proxy (OKX -> Binance fallback)
  useEffect(() => {
    if (!showWatchlist) return;
    const allPairs = [...new Set([...watchlist, ...QUICK_PAIRS.slice(0, 10)])];
    if (allPairs.length === 0) return;

    const fetchPrices = async () => {
      try {
        const res = await fetch(`${API_URL}/api/v1/market/tickers?symbols=${encodeURIComponent(allPairs.join(","))}`);
        if (!res.ok) return;
        const json = await res.json();
        const prices: Record<string, { price: number; chg: number }> = {};
        (Array.isArray(json.tickers) ? json.tickers : []).forEach((t: any) => {
          prices[t.symbol] = {
            price: Number(t.lastPrice),
            chg: Number(t.priceChangePercent),
          };
        });
        setWatchlistPrices(prices);
      } catch (_) {}
    };

    fetchPrices();
    const timer = setInterval(fetchPrices, 15000);
    return () => clearInterval(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showWatchlist, watchlist]);

  // Preload Symbol Notes key levels for active symbol so they plot on chart even when Notes drawer is closed
  useEffect(() => {
    api.getNote(selectedSymbol)
      .then(res => setNoteKeyLevels(res?.note?.key_levels || []))
      .catch(() => setNoteKeyLevels([]));
  }, [selectedSymbol]);


  const visibleMtfTimeframes =
    mtfLayout === "2x1"
      ? [{ tf: "1d", label: "1D" }, { tf: "4h", label: "4H" }]
      : mtfLayout === "swing"
        ? [{ tf: "1w", label: "1W" }, { tf: "1d", label: "1D" }, { tf: "4h", label: "4H" }, { tf: "1h", label: "1H" }]
        : mtfLayout === "2x2"
          ? [{ tf: "1d", label: "1D" }, { tf: "4h", label: "4H" }, { tf: "1h", label: "1H" }, { tf: "15m", label: "15m" }]
          : MTF_TIMEFRAMES;

  const fetchMTFData = useCallback(async (sym: string, tfs: { tf: string; label: string }[]) => {
    if (mtfAbortRef.current) mtfAbortRef.current.abort();
    const controller = new AbortController();
    mtfAbortRef.current = controller;
    setIsMtfLoading(true);
    setMtfData({});
    try {
      const results = await Promise.all(
        tfs.map(({ tf }) =>
          fetch(`${API_URL}/api/v1/market/candles/${sym}?timeframe=${tf}&limit=200`, { signal: controller.signal })
            .then(r => r.json())
            .then(j => ({
              tf,
              candles: j.candles ?? [],
              source: j.source ?? "okx",
              isSynthetic: Boolean(j.is_synthetic || j.source === "synthetic"),
            }))
            .catch(() => ({ tf, candles: [], source: "none", isSynthetic: false }))
        )
      );
      const dataMap: Record<string, { candles: any[]; source: string; isSynthetic: boolean }> = {};
      results.forEach(({ tf, candles, source, isSynthetic }) => {
        dataMap[tf] = { candles, source, isSynthetic };
      });
      setMtfData(dataMap);
    } catch (e: any) {
      if (e.name !== "AbortError") console.error(e);
    } finally {
      setIsMtfLoading(false);
    }
  }, []);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const debouncedFetchMTF = useCallback(debounce((sym: string, tfs: { tf: string; label: string }[]) => fetchMTFData(sym, tfs), 250), [fetchMTFData]);

  useEffect(() => {
    if (isMTFGrid) debouncedFetchMTF(selectedSymbol, visibleMtfTimeframes);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMTFGrid, selectedSymbol, mtfLayout]);

  // Keyboard shortcut: '/' to open search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "/" && !["INPUT", "TEXTAREA"].includes((e.target as HTMLElement).tagName)) {
        e.preventDefault();
        setShowSearch(true);
        setTimeout(() => searchRef.current?.focus(), 50);
      }
      if (e.key === "Escape") setShowSearch(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (searchInput.trim()) {
      const formatted = searchInput.trim().toUpperCase();
      const finalSymbol = formatted.endsWith("USDT") ? formatted : `${formatted}USDT`;
      if (allSymbols.length > 0 && !allSymbols.includes(finalSymbol)) {
        setToast({ message: `"${finalSymbol}" not found in market list`, type: "error" });
      }
      setSelectedSymbol(finalSymbol);
      setSelectedSetup(null);
      setSearchInput("");
      setShowSearch(false);
    }
  };

  const handleRefresh = () => {
    setRefreshKey(k => k + 1);
    setToast({ message: "Chart refreshed", type: "success" });
  };

  const toggleFullscreen = useCallback(() => {
    if (!isFullscreen) pageRef.current?.requestFullscreen?.();
    else document.exitFullscreen?.();
  }, [isFullscreen]);

  useEffect(() => {
    const handler = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", handler);
    return () => document.removeEventListener("fullscreenchange", handler);
  }, []);

  const selectSymbol = (sym: string) => {
    setSelectedSymbol(sym);
    setSelectedSetup(null);
    setChartContext({ lastPrice: null, fibData: null });
  };

  return (
    <MainLayout>
      <div ref={pageRef} id="charts-page-root">

        {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}

        {/* ── Top Bar ── */}
        <div id="charts-topbar">
          {/* Left: Symbol + TF selector */}
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <button
              onClick={() => { setShowSearch(v => !v); setTimeout(() => searchRef.current?.focus(), 50); }}
              id="symbol-pill"
              title="Search symbol (press /)"
            >
              <span id="symbol-pill-name">{selectedSymbol.replace("USDT", "")}</span>
              <span id="symbol-pill-quote">/USDT</span>
              <span id="symbol-pill-caret">▾</span>
            </button>

            {/* TF selector (single clean bar — includes Day 1D & Weekly 1W) */}
            <div style={{ display: "flex", gap: 3 }}>
              {[
                { tf: "1m", label: "1M", title: "1 Minute" },
                { tf: "5m", label: "5M", title: "5 Minutes" },
                { tf: "15m", label: "15M", title: "15 Minutes" },
                { tf: "30m", label: "30M", title: "30 Minutes" },
                { tf: "1h", label: "1H", title: "1 Hour" },
                { tf: "2h", label: "2H", title: "2 Hours" },
                { tf: "4h", label: "4H", title: "4 Hours" },
                { tf: "1d", label: "1D", title: "Daily (1 Day)" },
                { tf: "1w", label: "1W", title: "Weekly (1 Week)" },
              ].map(({ tf, label, title }) => (
                <button
                  key={tf}
                  onClick={() => setActiveTimeframe(tf)}
                  title={title}
                  className={`tf-btn${activeTimeframe === tf ? " tf-btn-active" : ""}`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* MTF toggle + layout selector */}
            <button
              onClick={() => setIsMTFGrid(!isMTFGrid)}
              className={`icon-btn${isMTFGrid ? " icon-btn-active-purple" : ""}`}
              title="Multi-Timeframe Grid"
            >
              <span style={{ fontSize: "0.75rem" }}>⊞</span> MTF
            </button>
            {isMTFGrid && (
              <div style={{ display: "flex", gap: 2 }}>
                {([
                  { id: "2x1", label: "1D/4H", title: "Daily + 4H Split" },
                  { id: "swing", label: "1W/1D", title: "Swing 2x2 (1W, 1D, 4H, 1H)" },
                  { id: "2x2", label: "2x2", title: "Intraday 2x2 (1D, 4H, 1H, 15m)" },
                  { id: "4x2", label: "4x2", title: "All 8 Timeframes (1W to 1m)" },
                ] as const).map(lay => (
                  <button
                    key={lay.id}
                    onClick={() => setMtfLayout(lay.id)}
                    className={`tf-btn${mtfLayout === lay.id ? " tf-btn-active" : ""}`}
                    title={lay.title}
                  >
                    {lay.label}
                  </button>
                ))}
              </div>
            )}

            {/* Screener toggle */}
            <button
              onClick={() => setShowScreener(true)}
              className={`icon-btn icon-btn-active-purple`}
              title="Market Screener"
              style={{ background: "rgba(59,130,246,0.15)", color: "#93c5fd", border: "1px solid rgba(59,130,246,0.3)" }}
            >
              <span style={{ fontSize: "0.75rem" }}>🔍</span> Screener
            </button>
          </div>

          {/* Right: actions */}
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button onClick={handleRefresh} className="icon-btn" title="Refresh">↺</button>
            <button
              onClick={() => setShowWatchlist(v => !v)}
              className={`icon-btn${showWatchlist ? " icon-btn-active" : ""}`}
              title="Watchlist"
            >
              ★
            </button>

            <button
              onClick={() => setShowNotes(v => !v)}
              className={`icon-btn${showNotes ? " icon-btn-active-purple" : ""}`}
              title="Symbol Notes"
              id="notes-toggle-btn"
            >
              <span style={{ fontSize: "0.8rem" }}>📝</span> Notes
            </button>
            <button
              onClick={toggleFullscreen}
              className={`icon-btn${isFullscreen ? " icon-btn-active-green" : ""}`}
              title="Fullscreen"
            >
              {isFullscreen ? "⊡" : "⛶"}
            </button>
            {selectedSetup && (
              <button
                onClick={() => setSelectedSetup(null)}
                className="icon-btn"
                title="Sembunyikan garis Entry/SL/TP dari chart"
                style={{
                  background: "rgba(245,158,11,0.12)",
                  borderColor: "rgba(245,158,11,0.4)",
                  color: "#fbbf24",
                }}
              >
                <span style={{ fontSize: "0.75rem" }}>📐</span> Clear Setup ✕
              </button>
            )}
            <button
              onClick={() => setShowAIPanel(v => !v)}
              className={`icon-btn${showAIPanel ? " icon-btn-active-purple" : ""}`}
              title="DeepSeek-R1 AI Agent (Chain-of-Thought Chart Analysis & Chat)"
              id="ai-toggle-btn"
            >
              <span style={{ fontSize: "0.8rem" }}>🧠</span> DeepSeek R1
            </button>
            <button
              onClick={() => setShowICT(v => !v)}
              className={`icon-btn${showICT ? " icon-btn-active-yellow" : ""}`}
              title="ICT Market Context — Kill Zones, Premium/Discount, Day-of-Week"
              id="ict-toggle-btn"
            >
              <span style={{ fontSize: "0.8rem" }}>🧭</span> ICT
            </button>
          </div>
        </div>

        {/* ── Search Overlay ── */}
        {showSearch && (
          <div id="search-overlay" onClick={() => setShowSearch(false)}>
            <div id="search-box" onClick={e => e.stopPropagation()}>
              <form onSubmit={handleSearchSubmit} style={{ display: "flex", gap: 8 }}>
                <span style={{ color: "var(--text-muted)", fontSize: "1.1rem", alignSelf: "center" }}>🔍</span>
                <input
                  ref={searchRef}
                  type="text"
                  value={searchInput}
                  onChange={e => setSearchInput(e.target.value)}
                  placeholder="Search pair… (e.g. ETH, SOL, HYPE)"
                  id="search-input"
                  autoComplete="off"
                />
              </form>
              {searchInput.length > 0 && (
                <div style={{ 
                  marginTop: 8, 
                  maxHeight: 200, 
                  overflowY: "auto", 
                  background: "rgba(15, 23, 42, 0.9)", 
                  borderRadius: 8, 
                  border: "1px solid rgba(255,255,255,0.1)",
                  padding: "4px 0" 
                }}>
                  {allSymbols
                    .filter(s => s.toLowerCase().includes(searchInput.toLowerCase()))
                    .slice(0, 10)
                    .map(s => (
                      <div 
                        key={s} 
                        onClick={() => { selectSymbol(s); setShowSearch(false); setSearchInput(""); }}
                        style={{ 
                          padding: "8px 16px", 
                          cursor: "pointer", 
                          fontSize: "0.85rem",
                          display: "flex",
                          justifyContent: "space-between",
                          color: "var(--text-primary)"
                        }}
                        onMouseEnter={e => e.currentTarget.style.background = "rgba(255,255,255,0.05)"}
                        onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                      >
                        <span style={{ fontWeight: 600 }}>{s.replace("USDT", "")}</span>
                        <span style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>/USDT</span>
                      </div>
                  ))}
                  {allSymbols.filter(s => s.toLowerCase().includes(searchInput.toLowerCase())).length === 0 && (
                     <div style={{ padding: "8px 16px", color: "var(--text-muted)", fontSize: "0.8rem", textAlign: "center" }}>No results found</div>
                  )}
                </div>
              )}
              {/* Quick pairs */}
              <div style={{ marginTop: 14 }}>
                <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", fontWeight: 700, letterSpacing: "0.08em", marginBottom: 8 }}>QUICK ACCESS</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {QUICK_PAIRS.map(p => (
                    <button
                      key={p}
                      onClick={() => { selectSymbol(p); setShowSearch(false); }}
                      className={`quick-pair-btn${selectedSymbol === p ? " quick-pair-btn-active" : ""}`}
                    >
                      {p.replace("USDT", "")}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ── Main layout ── */}
        {/* Derivatives Bar */}
        <DerivativesBar symbol={selectedSymbol} />

        <div id="charts-body">

          {/* Watchlist sidebar */}
          {showWatchlist && !isMTFGrid && (
            <div id="watchlist-sidebar" className="glass-card">
              <div className="sidebar-title">WATCHLIST</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 2, flex: 1, overflowY: "auto" }}>
                {/* Quick pairs header */}
                <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", fontWeight: 600, marginBottom: 4, marginTop: 2 }}>MY LIST</div>
                {watchlist.map(sym => {
                  const lp = watchlistPrices[sym];
                  const chgClr = !lp ? "var(--text-muted)" : lp.chg >= 0 ? "#22c55e" : "#ef4444";
                  return (
                    <div
                      key={sym}
                      onClick={() => selectSymbol(sym)}
                      className={`watchlist-item${selectedSymbol === sym ? " watchlist-item-active" : ""}`}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <span className="wl-base">{sym.replace("USDT", "")}</span>
                          {lp && <span style={{ fontSize: "0.58rem", fontWeight: 800, color: chgClr }}>{lp.chg >= 0 ? "+" : ""}{lp.chg.toFixed(2)}%</span>}
                        </div>
                        {lp && <div style={{ fontSize: "0.6rem", fontFamily: "'JetBrains Mono',monospace", color: "var(--text-secondary)", fontWeight: 700 }}>
                          {lp.price < 0.01 ? lp.price.toFixed(6) : lp.price < 1 ? lp.price.toFixed(4) : lp.price.toFixed(2)}
                        </div>}
                      </div>
                      <button
                        onClick={e => { e.stopPropagation(); removeFromWatchlist(sym); }}
                        className="wl-remove"
                      >×</button>
                    </div>
                  );
                })}
                {/* Separator */}
                <div style={{ height: 1, background: "var(--border)", margin: "8px 0" }} />
                <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", fontWeight: 600, marginBottom: 4 }}>POPULAR</div>
                {QUICK_PAIRS.filter(p => !watchlist.includes(p)).slice(0, 10).map(sym => (
                  <div
                    key={sym}
                    onClick={() => selectSymbol(sym)}
                    className={`watchlist-item watchlist-item-muted${selectedSymbol === sym ? " watchlist-item-active" : ""}`}
                  >
                    <div>
                      <span className="wl-base">{sym.replace("USDT", "")}</span>
                      <span className="wl-quote">/USDT</span>
                    </div>
                    <button
                      onClick={e => { e.stopPropagation(); addToWatchlist(sym); }}
                      className="wl-add"
                      title="Add to watchlist"
                    >+</button>
                  </div>
                ))}
              </div>

              {/* Add custom */}
              <form
                onSubmit={e => { e.preventDefault(); addToWatchlist(watchlistInput); setWatchlistInput(""); }}
                style={{ display: "flex", gap: 4, marginTop: 8 }}
              >
                <input
                  value={watchlistInput}
                  onChange={e => setWatchlistInput(e.target.value)}
                  placeholder="Add symbol…"
                  className="wl-input"
                />
                <button type="submit" className="wl-add-btn">+</button>
              </form>
            </div>
          )}

          {/* Chart area */}
          <div id="chart-area">
            {isMTFGrid ? (
              <div style={{ position: "relative", height: "100%" }}>
                {isMtfLoading && (
                  <div style={{
                    position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center",
                    zIndex: 30, background: "rgba(10,14,23,0.7)", borderRadius: 12,
                  }}>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
                      <div style={{ width: 28, height: 28, border: "2px solid var(--border)", borderTopColor: "var(--accent-blue)", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                      <span style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>Loading MTF…</span>
                    </div>
                  </div>
                )}
                <div
                  id="mtf-grid"
                  style={{
                    gridTemplateColumns: mtfLayout === "2x1" ? "repeat(2, minmax(0, 1fr))" : (mtfLayout === "2x2" || mtfLayout === "swing") ? "repeat(2, minmax(0, 1fr))" : undefined,
                    gridTemplateRows: mtfLayout === "2x1" ? "1fr" : (mtfLayout === "2x2" || mtfLayout === "swing") ? "repeat(2, minmax(220px, 1fr))" : undefined,
                  }}
                >
                  {visibleMtfTimeframes.map(({ tf, label }) => {
                    const cell = mtfData[tf];
                    return (
                      <div key={`${tf}-${refreshKey}`} style={{ position: "relative", minHeight: 0 }}>
                        <div className="mtf-label">{label}</div>
                        <button
                          onClick={() => { setActiveTimeframe(tf); setIsMTFGrid(false); }}
                          title={`Maximize ${label}`}
                          style={{
                            position: "absolute", top: 6, right: 8, zIndex: 12,
                            background: "rgba(59,130,246,0.16)", border: "1px solid rgba(59,130,246,0.4)",
                            color: "#93c5fd", borderRadius: 5, padding: "1px 6px",
                            fontSize: "0.62rem", fontWeight: 800, cursor: "pointer",
                          }}
                        >
                          ⛶ {label}
                        </button>
                        {cell && (
                          <TradingViewChart
                            symbol={selectedSymbol}
                            data={cell.candles}
                            dataSource={cell.source}
                            isSynthetic={cell.isSynthetic}
                            setup={selectedSetup}
                            autoFetchSMC={false}
                            timeframeInterval={tf}
                            compactToolbar
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <TradingViewChart
                key={`${refreshKey}-${selectedSymbol}`}
                symbol={selectedSymbol}
                setup={selectedSetup}
                noteKeyLevels={noteKeyLevels}
                autoFetchSMC={true}
                timeframeInterval={activeTimeframe}
                hideInternalTimeframes={true}
                onTimeframeChange={setActiveTimeframe}
                onContextChange={setChartContext}
              />
            )}
          </div>



          {/* Notes Panel */}
          {showNotes && !isMTFGrid && (
            <SymbolNotesPanel
              symbol={selectedSymbol}
              onClose={() => setShowNotes(false)}
              onKeyLevelsChange={setNoteKeyLevels}
            />
          )}

          {/* ICT Context Panel — collapsible right sidebar */}
          {showICT && !isMTFGrid && (
            <div style={{
              width: 256, flexShrink: 0,
              display: "flex", flexDirection: "column", gap: 8,
              overflowY: "auto", padding: "0 0 8px",
            }}>
              <ICTContextPanel
                symbol={selectedSymbol}
                currentPrice={chartContext.lastPrice ?? watchlistPrices[selectedSymbol]?.price ?? null}
                fibData={chartContext.fibData}
                adr={chartContext.adr}
                atr={chartContext.atr}
                vpLevels={chartContext.vpLevels}
                confluenceZones={chartContext.confluenceZones}
                smcSummary={chartContext.smcSummary}
                pattern={chartContext.pattern}
                onOpenAI={() => setShowAIPanel(true)}
              />
            </div>
          )}

          {/* AI Analysis Panel */}
          <AIAnalysisPanel
            symbol={selectedSymbol}
            timeframe={activeTimeframe}
            isOpen={showAIPanel}
            onClose={() => setShowAIPanel(false)}
            onSetupChange={setSelectedSetup}
          />
        </div>

        <style>{`
          @keyframes spin { to { transform: rotate(360deg); } }
          @keyframes fadeIn { from { opacity: 0; transform: scale(0.97); } to { opacity: 1; transform: scale(1); } }
          @keyframes pulse-entry { 0%,100% { box-shadow: 0 0 0 0 rgba(34,197,94,0.4); opacity: 1; } 50% { box-shadow: 0 0 0 4px rgba(34,197,94,0); opacity: 0.7; } }

          #charts-page-root {
            display: flex;
            flex-direction: column;
            height: calc(100vh - 68px);
            overflow: hidden;
            gap: 0;
          }

          /* ── Top Bar ── */
          #charts-topbar {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 8px 0 10px;
            flex-shrink: 0;
            gap: 8px;
          }

          #symbol-pill {
            display: flex;
            align-items: center;
            gap: 3px;
            background: rgba(255,255,255,0.05);
            border: 1px solid var(--border);
            border-radius: 10px;
            padding: 7px 14px;
            cursor: pointer;
            transition: all 0.2s;
          }
          #symbol-pill:hover { background: rgba(255,255,255,0.08); border-color: rgba(255,255,255,0.2); }
          #symbol-pill-name { font-size: 0.95rem; font-weight: 800; color: var(--text-primary); letter-spacing: -0.02em; }
          #symbol-pill-quote { font-size: 0.78rem; color: var(--text-muted); margin-right: 4px; }
          #symbol-pill-caret { font-size: 0.7rem; color: var(--text-muted); }

          .tf-btn {
            padding: 5px 10px;
            border-radius: 7px;
            border: 1px solid var(--border);
            background: transparent;
            color: var(--text-muted);
            font-size: 0.75rem;
            font-weight: 700;
            cursor: pointer;
            transition: all 0.15s;
          }
          .tf-btn:hover { color: var(--text-primary); border-color: rgba(255,255,255,0.2); }
          .tf-btn-active {
            background: rgba(59,130,246,0.15);
            border-color: rgba(59,130,246,0.4);
            color: var(--accent-blue);
          }

          .icon-btn {
            display: flex;
            align-items: center;
            gap: 5px;
            padding: 6px 12px;
            border-radius: 9px;
            border: 1px solid var(--border);
            background: rgba(255,255,255,0.03);
            color: var(--text-secondary);
            font-size: 0.8rem;
            cursor: pointer;
            transition: all 0.2s;
            white-space: nowrap;
          }
          .icon-btn:hover { color: var(--text-primary); border-color: rgba(255,255,255,0.15); background: rgba(255,255,255,0.06); }
          .icon-btn-active { background: rgba(59,130,246,0.12); border-color: rgba(59,130,246,0.35); color: var(--accent-blue); }
          .icon-btn-active-purple { background: rgba(139,92,246,0.12); border-color: rgba(139,92,246,0.35); color: #a78bfa; }
          .icon-btn-active-green { background: rgba(16,185,129,0.12); border-color: rgba(16,185,129,0.35); color: #10b981; }
          .icon-btn-active-yellow { background: rgba(250,204,21,0.10); border-color: rgba(250,204,21,0.35); color: #facc15; }


          /* ── Search overlay ── */
          #search-overlay {
            position: fixed;
            inset: 0;
            background: rgba(0,0,0,0.6);
            backdrop-filter: blur(4px);
            z-index: 1000;
            display: flex;
            align-items: flex-start;
            justify-content: center;
            padding-top: 100px;
          }
          #search-box {
            background: var(--card-bg);
            border: 1px solid var(--border);
            border-radius: 16px;
            padding: 20px;
            width: min(560px, 90vw);
            box-shadow: 0 20px 60px rgba(0,0,0,0.5);
            animation: fadeIn 0.15s ease;
          }
          #search-input {
            flex: 1;
            background: rgba(255,255,255,0.04);
            border: 1px solid var(--border);
            border-radius: 8px;
            padding: 9px 14px;
            color: var(--text-primary);
            font-size: 0.9rem;
            outline: none;
            width: 100%;
          }
          #search-input:focus { border-color: rgba(59,130,246,0.5); }
          .quick-pair-btn {
            padding: 5px 11px;
            border-radius: 7px;
            border: 1px solid var(--border);
            background: rgba(255,255,255,0.03);
            color: var(--text-secondary);
            font-size: 0.78rem;
            font-weight: 700;
            cursor: pointer;
            transition: all 0.15s;
          }
          .quick-pair-btn:hover { background: rgba(255,255,255,0.07); color: var(--text-primary); }
          .quick-pair-btn-active { background: rgba(59,130,246,0.15); border-color: rgba(59,130,246,0.4); color: var(--accent-blue); }

          /* ── Main body ── */
          #charts-body {
            display: flex;
            flex: 1;
            gap: 10px;
            min-height: 0;
            overflow: hidden;
          }

          /* Watchlist sidebar */
          #watchlist-sidebar {
            width: 178px;
            flex-shrink: 0;
            display: flex;
            flex-direction: column;
            padding: 14px 10px;
            overflow: hidden;
            gap: 0;
          }

          .sidebar-title {
            font-size: 0.65rem;
            font-weight: 800;
            color: var(--text-muted);
            letter-spacing: 0.1em;
            margin-bottom: 10px;
          }

          .watchlist-item {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 6px 8px;
            border-radius: 7px;
            cursor: pointer;
            transition: background 0.12s;
          }
          .watchlist-item:hover { background: rgba(255,255,255,0.04); }
          .watchlist-item-active { background: rgba(59,130,246,0.1) !important; }
          .watchlist-item-muted .wl-base { color: var(--text-muted); }
          .wl-base { font-size: 0.82rem; font-weight: 700; color: var(--text-primary); }
          .wl-quote { font-size: 0.65rem; color: var(--text-muted); }
          .wl-remove {
            background: none; border: none; color: var(--text-muted);
            cursor: pointer; font-size: 0.85rem; padding: 0 2px; line-height: 1;
            opacity: 0; transition: opacity 0.1s;
          }
          .watchlist-item:hover .wl-remove { opacity: 1; }
          .wl-add {
            background: none; border: none; color: var(--text-muted);
            cursor: pointer; font-size: 0.85rem; padding: 0 2px; line-height: 1;
            opacity: 0; transition: opacity 0.1s;
          }
          .watchlist-item:hover .wl-add { opacity: 1; }
          .wl-input {
            flex: 1;
            background: rgba(255,255,255,0.04);
            border: 1px solid var(--border);
            border-radius: 6px;
            padding: 4px 8px;
            color: var(--text-primary);
            font-size: 0.75rem;
            outline: none;
          }
          .wl-add-btn {
            background: rgba(59,130,246,0.15);
            border: 1px solid rgba(59,130,246,0.3);
            border-radius: 6px;
            padding: 4px 9px;
            color: var(--accent-blue);
            cursor: pointer;
            font-size: 0.85rem;
            font-weight: 700;
          }

          /* Chart area */
          #chart-area {
            flex: 1;
            min-width: 0;
            min-height: 0;
            display: flex;
            flex-direction: column;
          }

          /* MTF grid — 8 timeframes (1W, 1D, 4H, 1H, 30m, 15m, 5m, 1m) in 4×2 grid */
          #mtf-grid {
            display: grid;
            grid-template-columns: repeat(4, minmax(0, 1fr));
            grid-template-rows: repeat(2, minmax(200px, 1fr));
            gap: 8px;
            height: 100%;
            overflow-y: auto;
          }
          @media (max-width: 1280px) {
            #mtf-grid {
              grid-template-columns: repeat(2, minmax(0, 1fr));
              grid-template-rows: repeat(4, minmax(220px, 1fr));
            }
          }
          .mtf-label {
            position: absolute;
            top: 40px;
            left: 12px;
            z-index: 5;
            pointer-events: none;
            font-size: 1.6rem;
            font-weight: 900;
            opacity: 0.1;
            color: #fff;
            letter-spacing: -0.05em;
          }

          /* Setups sidebar */
          #setups-sidebar {
            width: 276px;
            flex-shrink: 0;
            display: flex;
            flex-direction: column;
            padding: 14px 12px;
            overflow: hidden;
          }

          .setup-card {
            background: rgba(255,255,255,0.02);
            border: 1px solid var(--border);
            border-radius: 10px;
            padding: 12px;
            cursor: pointer;
            transition: all 0.18s;
          }
          .setup-card:hover { background: rgba(255,255,255,0.04); border-color: rgba(255,255,255,0.12); }
          .setup-card-active { background: rgba(59,130,246,0.08) !important; border-color: rgba(59,130,246,0.35) !important; }

          .setup-grid {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 4px;
            font-size: 0.7rem;
            color: var(--text-muted);
          }
          .setup-val { display: block; font-size: 0.75rem; font-weight: 700; color: var(--text-primary); font-family: 'JetBrains Mono', monospace; }
          .setup-val-red { color: var(--accent-red) !important; }
          .setup-val-green { color: var(--accent-green) !important; }
          .setup-val-blue { color: var(--accent-blue) !important; }

          .dir-filter-btn {
            padding: 3px 8px; border-radius: 6px; font-size: 0.68rem; font-weight: 700; cursor: pointer;
            border: 1px solid var(--border); background: transparent; color: var(--text-muted); transition: all 0.15s;
          }
          .dir-filter-ALL { background: rgba(255,255,255,0.07); color: #fff; border-color: rgba(255,255,255,0.2); }
          .dir-filter-BUY { background: rgba(34,197,94,0.12); color: #22c55e; border-color: rgba(34,197,94,0.35); }
          .dir-filter-SELL { background: rgba(239,68,68,0.12); color: #ef4444; border-color: rgba(239,68,68,0.35); }

          .tf-select {
            padding: 3px 7px; border-radius: 6px; font-size: 0.68rem;
            background: rgba(255,255,255,0.04); border: 1px solid var(--border);
            color: var(--text-secondary); outline: none; cursor: pointer;
          }

          @media (max-width: 1100px) {
            #watchlist-sidebar { width: 150px; }
            #setups-sidebar { width: 240px; }
          }
          @media (max-width: 768px) {
            #charts-page-root { height: auto; overflow: visible; }
            #charts-topbar { flex-direction: column; align-items: flex-start; gap: 14px; }
            #charts-body { flex-direction: column; }
            #watchlist-sidebar, #setups-sidebar { width: 100%; height: auto; max-height: 200px; }
            #chart-area { min-height: 400px; }
          }
        `}</style>
      </div>

      {showScreener && (
        <MarketScreenerModal 
          onClose={() => setShowScreener(false)}
          onSelect={(sym) => {
            selectSymbol(sym); // Clears previous symbol's selectedSetup & chartContext!
            setShowScreener(false);
            if (!watchlist.includes(sym)) {
              addToWatchlist(sym);
            }
            window.history.pushState(null, "", `/charts?symbol=${sym}&tf=${activeTimeframe}`);
          }}
        />
      )}
    </MainLayout>
  );
}

export default function ChartsPage() {
  return (
    <Suspense fallback={<div style={{ padding: "40px", textAlign: "center", color: "var(--text-muted)" }}>Loading charts...</div>}>
      <ChartsPageContent />
    </Suspense>
  );
}
