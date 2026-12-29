/**
 * Unified ICT Killzone Helper (America/New_York — Automatic EST/EDT DST)
 * =======================================================================
 * Single frontend source of truth matching backend/app/utils/killzones.py.
 */

export interface NYKillzoneDef {
  name: string;
  label: string;
  nyStart: number; // 0-24 in America/New_York local time
  nyEnd: number;
  color: string;
  rgb: string;
  isHighVolume: boolean;
}

export const NY_KILLZONES: NYKillzoneDef[] = [
  { name: "ASIA",        label: "Asia",        nyStart: 20, nyEnd: 24, color: "#f59e0b", rgb: "245,158,11", isHighVolume: false },
  { name: "LONDON_OPEN", label: "London Open", nyStart: 2,  nyEnd: 5,  color: "#10b981", rgb: "16,185,129", isHighVolume: true },
  { name: "NY_OPEN",     label: "NY Open",     nyStart: 7,  nyEnd: 10, color: "#ef4444", rgb: "239,68,68",  isHighVolume: true },
  { name: "NY_AM",       label: "NY AM / SB",  nyStart: 10, nyEnd: 12, color: "#a78bfa", rgb: "167,139,250", isHighVolume: true },
];

export interface NYClockInfo {
  nyHour: number;
  nyMinute: number;
  nyDay: number; // 0=Sun..6=Sat
  nyTimeStr: string;
  utcTimeStr: string;
  tzAbbr: "EDT" | "EST";
  nyOffsetHours: number; // -4 (EDT) or -5 (EST)
}

/** Get current New York time & DST offset using Intl API (automatic EST/EDT). */
export function getNYClock(date: Date = new Date()): NYClockInfo {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour12: false,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    }).formatToParts(date);

    const get = (t: string) => parts.find(p => p.type === t)?.value ?? "";
    const nyHour = parseInt(get("hour"), 10) % 24;
    const nyMinute = parseInt(get("minute"), 10) || 0;
    const tzName = get("timeZoneName");
    const tzAbbr: "EDT" | "EST" = tzName.includes("EDT") ? "EDT" : "EST";
    const nyOffsetHours = tzAbbr === "EDT" ? -4 : -5;
    const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const nyDay = dayMap[get("weekday")] ?? date.getUTCDay();

    return {
      nyHour,
      nyMinute,
      nyDay,
      nyTimeStr: `${String(nyHour).padStart(2, "0")}:${String(nyMinute).padStart(2, "0")} ${tzAbbr}`,
      utcTimeStr: date.toUTCString().slice(17, 22) + " UTC",
      tzAbbr,
      nyOffsetHours,
    };
  } catch {
    // Fallback EST (-5)
    const est = new Date(date.getTime() - 5 * 3600_000);
    return {
      nyHour: est.getUTCHours(),
      nyMinute: est.getUTCMinutes(),
      nyDay: est.getUTCDay(),
      nyTimeStr: `${String(est.getUTCHours()).padStart(2, "0")}:${String(est.getUTCMinutes()).padStart(2, "0")} EST`,
      utcTimeStr: date.toUTCString().slice(17, 22) + " UTC",
      tzAbbr: "EST",
      nyOffsetHours: -5,
    };
  }
}

/** Convert an NY hour window to UTC hours for a specific timestamp (handles historical DST). */
export function getNYKillzoneUTCRangesForDate(date: Date): Array<NYKillzoneDef & { utcStart: number; utcEnd: number }> {
  const { nyOffsetHours } = getNYClock(date);
  return NY_KILLZONES.map(kz => {
    const utcStart = (kz.nyStart - nyOffsetHours + 24) % 24;
    let utcEnd = (kz.nyEnd - nyOffsetHours + 24) % 24;
    if (utcEnd === 0) utcEnd = 24;
    return { ...kz, utcStart, utcEnd };
  });
}

export function getActiveNYKillzones(nyHour: number) {
  const active = NY_KILLZONES.filter(kz => nyHour >= kz.nyStart && nyHour < kz.nyEnd);
  const sorted = [...NY_KILLZONES].sort((a, b) => a.nyStart - b.nyStart);
  const next = sorted.find(kz => kz.nyStart > nyHour) ?? sorted[0];
  return { active, next };
}
