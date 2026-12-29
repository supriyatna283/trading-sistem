"use client";

import { useState, useEffect, useCallback } from "react";
import { API_URL, apiHeaders } from "@/lib/utils";

interface PriceAlertItem {
  id: number;
  phone: string;
  symbol: string;
  condition: "ABOVE" | "BELOW";
  target_price: number;
  note?: string;
  active: number;
  triggered_at?: string | null;
  created_at: string;
}

export function ConditionalAlertWidget({ symbol }: { symbol: string }) {
  const [phone, setPhone] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [watchedSymbols, setWatchedSymbols] = useState<string[]>([symbol]);
  const [loading, setLoading] = useState(false);
  const [testingWA, setTestingWA] = useState(false);
  const [saved, setSaved] = useState(false);
  const [testMsg, setTestMsg] = useState("");
  const [error, setError] = useState("");

  // Price level alerts state
  const [priceAlerts, setPriceAlerts] = useState<PriceAlertItem[]>([]);
  const [paCond, setPaCond] = useState<"ABOVE" | "BELOW">("ABOVE");
  const [paPrice, setPaPrice] = useState("");
  const [paNote, setPaNote] = useState("");
  const [paBusy, setPaBusy] = useState(false);

  const [settings, setSettings] = useState({
    killzone_start: true,
    fvg_hit: true,
    sweep_confirmed: true,
    composite_score: true,
    min_score: 70,
    min_grade: "A",
    only_killzone: true
  });

  const loadPriceAlerts = useCallback(async (targetPhone: string) => {
    const cleaned = targetPhone.trim();
    if (!cleaned || cleaned.length < 6) return;
    try {
      const res = await fetch(`${API_URL}/api/v1/alerts/price-alerts?phone=${encodeURIComponent(cleaned)}`);
      if (!res.ok) return;
      const json = await res.json();
      if (Array.isArray(json.alerts)) setPriceAlerts(json.alerts);
    } catch {}
  }, []);

  const loadConfigForPhone = useCallback(async (targetPhone: string) => {
    const cleaned = targetPhone.trim();
    if (!cleaned || cleaned.length < 6) return;
    try {
      const res = await fetch(`${API_URL}/api/v1/alerts/config/${encodeURIComponent(cleaned)}`);
      if (!res.ok) return;
      const json = await res.json();
      if (json?.found && json?.config) {
        const cfg = json.config;
        setEnabled(Boolean(cfg.enabled ?? true));
        if (Array.isArray(cfg.symbols) && cfg.symbols.length > 0) {
          setWatchedSymbols(Array.from(new Set([...cfg.symbols, symbol])));
        }
        setSettings(s => ({
          ...s,
          killzone_start: Boolean(cfg.killzone_start ?? s.killzone_start),
          fvg_hit: Boolean(cfg.fvg_hit ?? s.fvg_hit),
          sweep_confirmed: Boolean(cfg.sweep_confirmed ?? s.sweep_confirmed),
          composite_score: Boolean(cfg.composite_score ?? s.composite_score),
          min_score: Number(cfg.min_score ?? s.min_score),
          min_grade: String(cfg.min_grade ?? s.min_grade),
          only_killzone: Boolean(cfg.only_killzone ?? s.only_killzone),
        }));
      }
    } catch {}
  }, [symbol]);

  useEffect(() => {
    const savedPhone = localStorage.getItem("wa_alert_phone");
    const savedSyms = localStorage.getItem("wa_alert_symbols");
    if (savedSyms) {
      try {
        const parsed = JSON.parse(savedSyms);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setWatchedSymbols(Array.from(new Set([...parsed, symbol])));
        }
      } catch {}
    }
    if (savedPhone) {
      setPhone(savedPhone);
      loadConfigForPhone(savedPhone);
      loadPriceAlerts(savedPhone);
    }
  }, [loadConfigForPhone, loadPriceAlerts, symbol]);

  useEffect(() => {
    setWatchedSymbols(prev => prev.includes(symbol) ? prev : [...prev, symbol]);
  }, [symbol]);

  const toggleWatchedSymbol = (sym: string) => {
    setWatchedSymbols(prev =>
      prev.includes(sym)
        ? (prev.length > 1 ? prev.filter(s => s !== sym) : prev)
        : [...prev, sym]
    );
  };

  const handleSave = async () => {
    if (!phone.trim()) {
      setError("Please enter WhatsApp number");
      return;
    }
    setLoading(true);
    setError("");
    setSaved(false);
    try {
      const finalSymbols = watchedSymbols.length > 0 ? watchedSymbols : [symbol];
      localStorage.setItem("wa_alert_phone", phone.trim());
      localStorage.setItem("wa_alert_symbols", JSON.stringify(finalSymbols));
      const res = await fetch(`${API_URL}/api/v1/alerts/config`, {
        method: "POST",
        headers: apiHeaders(),
        body: JSON.stringify({
          phone: phone.trim(),
          enabled,
          symbols: finalSymbols,
          ...settings,
        }),
      });
      if (!res.ok) throw new Error(`Failed to save alert settings (HTTP ${res.status})`);
      setSaved(true);
      loadPriceAlerts(phone.trim());
      setTimeout(() => setSaved(false), 3000);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  const handleTestWA = async () => {
    if (!phone.trim()) {
      setError("Masukkan nomor WhatsApp terlebih dahulu");
      return;
    }
    setTestingWA(true);
    setTestMsg("");
    setError("");
    try {
      const res = await fetch(`${API_URL}/api/v1/alerts/test?phone=${encodeURIComponent(phone.trim())}`, {
        method: "POST",
        headers: apiHeaders(),
      });
      const json = await res.json();
      if (json.ok) setTestMsg("✅ Pesan test berhasil dikirim ke WhatsApp!");
      else setError(`Test gagal: ${json.detail || "unknown error"}`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setTestingWA(false);
    }
  };

  const handleAddPriceAlert = async () => {
    const target = parseFloat(paPrice);
    if (!phone.trim()) {
      setError("Masukkan nomor WhatsApp sebelum menambah Price Alert.");
      return;
    }
    if (isNaN(target) || target <= 0) {
      setError("Masukkan harga target yang valid (> 0).");
      return;
    }
    setPaBusy(true);
    setError("");
    try {
      const res = await fetch(`${API_URL}/api/v1/alerts/price-alerts`, {
        method: "POST",
        headers: apiHeaders(),
        body: JSON.stringify({
          phone: phone.trim(),
          symbol,
          condition: paCond,
          target_price: target,
          note: paNote.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.detail || "Gagal menambah price alert");
      setPaPrice("");
      setPaNote("");
      loadPriceAlerts(phone.trim());
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPaBusy(false);
    }
  };

  const handleDeletePriceAlert = async (id: number) => {
    try {
      await fetch(`${API_URL}/api/v1/alerts/price-alerts/${id}`, {
        method: "DELETE",
        headers: apiHeaders(),
      });
      setPriceAlerts(prev => prev.filter(a => a.id !== id));
    } catch {}
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* ── Conditional Technical Alerts (SQLite Persisted) ── */}
      <div style={{ padding: 20, borderRadius: 16, background: "rgba(255,255,255,0.02)", border: "1px solid var(--border)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: "1.2rem" }}>🔔</span>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontWeight: 800, fontSize: "0.9rem", color: "#fff" }}>Conditional WA Alerts</span>
                <span style={{ fontSize: "0.55rem", fontWeight: 800, padding: "2px 6px", borderRadius: 4, background: "rgba(16,185,129,0.12)", color: "#10b981", border: "1px solid rgba(16,185,129,0.3)" }}>
                  SQLITE PERSISTENT
                </span>
              </div>
              <div style={{ fontSize: "0.62rem", color: "var(--text-muted)" }}>Evaluasi independen: FVG Hit · Liquidity Sweep · Killzone Start · Composite Score</div>
            </div>
          </div>
          <label style={{ fontSize: "0.72rem", color: "#fff", display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
            Enable Alerts
          </label>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 16 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontSize: "0.65rem", textTransform: "uppercase", color: "var(--text-muted)", fontWeight: 800 }}>Independent Triggers</div>
            <label style={{ fontSize: "0.75rem", display: "flex", alignItems: "center", gap: 8, color: settings.fvg_hit ? "#10b981" : "var(--text-muted)", cursor: "pointer" }}>
              <input type="checkbox" checked={settings.fvg_hit} onChange={e => setSettings(s => ({ ...s, fvg_hit: e.target.checked }))} />
              Fresh FVG Hit (Price Enters Gap)
            </label>
            <label style={{ fontSize: "0.75rem", display: "flex", alignItems: "center", gap: 8, color: settings.sweep_confirmed ? "#10b981" : "var(--text-muted)", cursor: "pointer" }}>
              <input type="checkbox" checked={settings.sweep_confirmed} onChange={e => setSettings(s => ({ ...s, sweep_confirmed: e.target.checked }))} />
              Liquidity Sweep Confirmed (Displacement)
            </label>
            <label style={{ fontSize: "0.75rem", display: "flex", alignItems: "center", gap: 8, color: settings.killzone_start ? "#3b82f6" : "var(--text-muted)", cursor: "pointer" }}>
              <input type="checkbox" checked={settings.killzone_start} onChange={e => setSettings(s => ({ ...s, killzone_start: e.target.checked }))} />
              Killzone Session Start (NY DST-Aware)
            </label>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontSize: "0.65rem", textTransform: "uppercase", color: "var(--text-muted)", fontWeight: 800 }}>Quality Filters</div>
            <label style={{ fontSize: "0.75rem", display: "flex", alignItems: "center", gap: 8, color: settings.only_killzone ? "#f59e0b" : "var(--text-muted)", cursor: "pointer" }}>
              <input type="checkbox" checked={settings.only_killzone} onChange={e => setSettings(s => ({ ...s, only_killzone: e.target.checked }))} />
              Only during active NY/London Killzones
            </label>
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              <span style={{ fontSize: "0.75rem", color: "#fff" }}>Min Grade:</span>
              <select value={settings.min_grade} onChange={e => setSettings(s => ({ ...s, min_grade: e.target.value }))} style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", color: "#fff", padding: "4px 8px", borderRadius: 6, outline: "none", fontSize: "0.75rem" }}>
                <option value="A+">A+ Only</option>
                <option value="A">A and above</option>
                <option value="B">B and above</option>
              </select>
            </div>
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              <span style={{ fontSize: "0.75rem", color: "#fff" }}>Min Score:</span>
              <input type="number" min="0" max="100" value={settings.min_score} onChange={e => setSettings(s => ({ ...s, min_score: parseInt(e.target.value) || 0 }))} style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", color: "#fff", padding: "4px 8px", borderRadius: 6, outline: "none", fontSize: "0.75rem", width: 64 }} />
            </div>
          </div>
        </div>

        <div style={{ marginBottom: 14 }}>
          <div style={{ fontSize: "0.62rem", textTransform: "uppercase", color: "var(--text-muted)", fontWeight: 800, marginBottom: 6 }}>
            Watched Pairs ({watchedSymbols.length})
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {Array.from(new Set(["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", symbol, ...watchedSymbols])).map(sym => {
              const active = watchedSymbols.includes(sym);
              return (
                <button
                  key={sym}
                  type="button"
                  onClick={() => toggleWatchedSymbol(sym)}
                  style={{
                    padding: "4px 10px", borderRadius: 6, fontSize: "0.68rem", fontWeight: 700, cursor: "pointer", fontFamily: "monospace",
                    background: active ? "rgba(16,185,129,0.15)" : "rgba(255,255,255,0.03)",
                    border: `1px solid ${active ? "rgba(16,185,129,0.4)" : "rgba(255,255,255,0.08)"}`,
                    color: active ? "#10b981" : "var(--text-muted)",
                  }}
                >
                  {active ? "✓ " : "+ "}{sym}
                </button>
              );
            })}
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 16, paddingTop: 16, borderTop: "1px solid rgba(255,255,255,0.05)", flexWrap: "wrap" }}>
          <input
            type="text"
            placeholder="WhatsApp Number (e.g. 62812...)"
            value={phone}
            onChange={e => setPhone(e.target.value)}
            onBlur={() => { loadConfigForPhone(phone); loadPriceAlerts(phone); }}
            style={{ flex: 1, minWidth: 200, background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.1)", padding: "10px 14px", borderRadius: 10, color: "#fff", outline: "none", fontSize: "0.8rem" }}
          />
          <button onClick={handleTestWA} disabled={testingWA} style={{ background: "rgba(59,130,246,0.12)", border: "1px solid rgba(59,130,246,0.3)", color: "#60a5fa", padding: "10px 14px", borderRadius: 10, fontWeight: 800, fontSize: "0.75rem", cursor: "pointer" }}>
            {testingWA ? "Sending..." : "📨 Test WA"}
          </button>
          <button onClick={handleSave} disabled={loading} style={{ background: "rgba(16,185,129,0.15)", border: "1px solid rgba(16,185,129,0.3)", color: "#10b981", padding: "10px 20px", borderRadius: 10, fontWeight: 800, fontSize: "0.78rem", cursor: "pointer" }}>
            {loading ? "Saving..." : saved ? "✅ Saved!" : "Save Settings"}
          </button>
        </div>
        {testMsg && <div style={{ color: "#10b981", fontSize: "0.72rem", marginTop: 8 }}>{testMsg}</div>}
        {error && <div style={{ color: "#ef4444", fontSize: "0.72rem", marginTop: 8 }}>⚠️ {error}</div>}
      </div>

      {/* ── Price Level Alerts (SQLite Persisted) ── */}
      <div style={{ padding: 20, borderRadius: 16, background: "rgba(255,255,255,0.02)", border: "1px solid var(--border)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
          <div>
            <div style={{ fontWeight: 800, fontSize: "0.88rem", color: "#fff" }}>🎯 Price Level Alerts — {symbol}</div>
            <div style={{ fontSize: "0.62rem", color: "var(--text-muted)" }}>Kirim WA otomatis saat harga menembus level target (persisten di SQLite)</div>
          </div>
          <span style={{ fontSize: "0.62rem", color: "#94a3b8", fontFamily: "monospace" }}>
            {priceAlerts.filter(a => a.active).length} active
          </span>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
          <select
            value={paCond}
            onChange={e => setPaCond(e.target.value as "ABOVE" | "BELOW")}
            style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", color: paCond === "ABOVE" ? "#10b981" : "#ef4444", padding: "8px 10px", borderRadius: 8, fontSize: "0.75rem", fontWeight: 800 }}
          >
            <option value="ABOVE">▲ Price Above</option>
            <option value="BELOW">▼ Price Below</option>
          </select>
          <input
            type="number"
            step="any"
            placeholder={`Target price (${symbol})`}
            value={paPrice}
            onChange={e => setPaPrice(e.target.value)}
            style={{ width: 150, background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.1)", padding: "8px 12px", borderRadius: 8, color: "#fff", fontFamily: "monospace", fontSize: "0.78rem", outline: "none" }}
          />
          <input
            type="text"
            placeholder="Catatan opsional (mis. Sweep EQH / OB Entry)"
            value={paNote}
            onChange={e => setPaNote(e.target.value)}
            style={{ flex: 1, minWidth: 160, background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.1)", padding: "8px 12px", borderRadius: 8, color: "#fff", fontSize: "0.75rem", outline: "none" }}
          />
          <button
            onClick={handleAddPriceAlert}
            disabled={paBusy}
            style={{ padding: "8px 16px", borderRadius: 8, background: "rgba(99,102,241,0.18)", border: "1px solid rgba(99,102,241,0.4)", color: "#a5b4fc", fontWeight: 800, fontSize: "0.75rem", cursor: "pointer" }}
          >
            {paBusy ? "..." : "+ Add Alert"}
          </button>
        </div>

        {priceAlerts.length === 0 ? (
          <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", textAlign: "center", padding: "14px 0", border: "1px dashed rgba(255,255,255,0.08)", borderRadius: 10 }}>
            Belum ada Price Level Alert untuk nomor ini.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {priceAlerts.map(a => (
              <div key={a.id} style={{
                display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10,
                padding: "8px 12px", borderRadius: 8,
                background: a.active ? "rgba(255,255,255,0.03)" : "rgba(255,255,255,0.01)",
                border: `1px solid ${a.active ? "rgba(255,255,255,0.08)" : "rgba(255,255,255,0.04)"}`,
                opacity: a.active ? 1 : 0.55,
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontFamily: "monospace", fontWeight: 800, fontSize: "0.75rem", color: "#fff" }}>{a.symbol}</span>
                  <span style={{
                    fontSize: "0.62rem", fontWeight: 800, padding: "2px 6px", borderRadius: 4,
                    background: a.condition === "ABOVE" ? "rgba(16,185,129,0.15)" : "rgba(239,68,68,0.15)",
                    color: a.condition === "ABOVE" ? "#10b981" : "#ef4444",
                  }}>
                    {a.condition === "ABOVE" ? "▲ ABOVE" : "▼ BELOW"} {Number(a.target_price).toLocaleString("en", { maximumFractionDigits: 6 })}
                  </span>
                  {a.note && <span style={{ fontSize: "0.66rem", color: "var(--text-muted)" }}>— {a.note}</span>}
                  {!a.active && <span style={{ fontSize: "0.58rem", color: "#10b981", fontWeight: 700 }}>✓ TRIGGERED</span>}
                </div>
                <button
                  onClick={() => handleDeletePriceAlert(a.id)}
                  style={{ background: "none", border: "none", color: "#f87171", cursor: "pointer", fontSize: "0.8rem", fontWeight: 800 }}
                  title="Hapus alert"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
