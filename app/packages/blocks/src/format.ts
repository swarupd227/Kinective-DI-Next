// Number, unit and freshness formatting (spec 10.4 units and labels, 10.11 locale).
import type { ValueUnit } from '@dinext/block-schemas';

export type ColumnType = 'text' | 'number' | 'currency' | 'percent' | 'bp' | 'count' | 'date' | 'days';

const locale = () => (typeof navigator !== 'undefined' ? navigator.language : 'en-US');

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

/**
 * A moment in time sent as an ISO timestamp in UTC ("2026-11-17T07:33:58Z"), in the viewer's own time
 * zone ("Nov 17, 1:03 PM"). Anything else, such as a plain date, is returned as it came.
 */
export function formatInstant(value: unknown): string {
  if (typeof value !== 'string' || !INSTANT.test(value)) return String(value ?? '—');
  return new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}

export interface FormatOptions {
  compact?: boolean;
  decimals?: number;
  signed?: boolean;
}

/** Currency abbreviates to K, M, B with one decimal by default; percentages to one decimal; bp labelled "bp". */
export function formatValue(value: number | null | undefined, unit: ValueUnit | ColumnType, opts: FormatOptions = {}): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  const sign = opts.signed ? 'exceptZero' : 'auto';
  switch (unit) {
    case 'currency': {
      const compact = opts.compact ?? Math.abs(value) >= 1_000_000;
      return new Intl.NumberFormat(locale(), {
        style: 'currency',
        currency: 'USD',
        notation: compact ? 'compact' : 'standard',
        minimumFractionDigits: compact ? (opts.decimals ?? 1) : (opts.decimals ?? 0),
        maximumFractionDigits: compact ? (opts.decimals ?? 1) : (opts.decimals ?? 0),
        signDisplay: sign,
      }).format(value);
    }
    case 'percent':
      return `${new Intl.NumberFormat(locale(), {
        minimumFractionDigits: opts.decimals ?? 1,
        maximumFractionDigits: opts.decimals ?? 1,
        signDisplay: sign,
      }).format(value)}%`;
    case 'bp':
      return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 0, signDisplay: sign }).format(value)} bp`;
    case 'days':
      return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(value)} days`;
    case 'count':
    case 'number':
      return new Intl.NumberFormat(locale(), {
        notation: opts.compact ? 'compact' : 'standard',
        maximumFractionDigits: opts.decimals ?? (unit === 'count' ? 0 : 2),
        signDisplay: sign,
      }).format(value);
    default:
      return String(value);
  }
}

/** Decimals that keep a chart's rates distinct: about five ticks across the range, one to three places. */
export function rateDecimals(values: number[]) {
  const span = values.length ? Math.max(...values) - Math.min(...values) : 0;
  return span > 0 ? Math.min(3, Math.max(1, Math.ceil(-Math.log10(span / 5)))) : 1;
}

/** Axis labels: always compact so ticks stay short. */
export const formatAxis = (value: number, unit: ValueUnit | undefined, decimals?: number) => {
  // Balances sit in narrow ranges too ($1.21B-$1.24B), so ticks keep up to two decimals.
  if (unit === 'currency') return new Intl.NumberFormat(locale(), { style: 'currency', currency: 'USD', notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(value);
  // Rates sit in narrow ranges (0.39%-0.41%). Given the chart's decimals, every tick shows the same
  // number of places ("0.70%", not "0.7%" beside "0.72%"); otherwise up to three keep them distinct.
  if (unit === 'percent') return `${new Intl.NumberFormat(locale(), { minimumFractionDigits: decimals ?? 0, maximumFractionDigits: decimals ?? 3 }).format(value)}%`;
  return unit ? formatValue(value, unit) : String(value);
};

/** "24 Sep 2026": day, short month, year. Built by hand, because en-GB writes "Sept". */
export function formatDay(d: Date, utc = true): string {
  const month = new Intl.DateTimeFormat('en-US', { month: 'short', ...(utc ? { timeZone: 'UTC' } : {}) }).format(d);
  return utc ? `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}` : `${d.getDate()} ${month} ${d.getFullYear()}`;
}

/**
 * "Data as of nightly build 26 Oct 2026 04:10" (spec Part B freshness wording; never "live").
 * With the data's own day: "Data as of 25 Oct 2026 · nightly build 26 Oct 2026 04:10", so the
 * footer gives the same date as the answer above it.
 */
export function formatAsOf(iso: string | undefined, dataDate?: string): string {
  const built = buildLabel(iso);
  if (!dataDate || !iso || iso.endsWith('T00:00:00Z')) return built;
  const day = formatDay(new Date(`${dataDate}T12:00:00Z`));
  return built.startsWith(`Data as of nightly build ${day} `) ? built : `Data as of ${day} · ${built.replace(/^Data as of /, '')}`;
}

function buildLabel(iso: string | undefined): string {
  if (!iso) return 'Data as of nightly build';
  const d = new Date(iso);
  // A feed that only knows its date has no time to show; a converted midnight would be made up.
  if (iso.endsWith('T00:00:00Z')) return `Data as of ${formatDay(d)}`;
  // A build's time is the institution's own: "04:10" where it ran, not converted to the viewer's zone.
  const local = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  if (local && /[+-]\d{2}:\d{2}$/.test(iso)) return `Data as of nightly build ${formatDay(new Date(`${local[1]}T12:00:00Z`), false)} ${local[2]}`;
  const date = formatDay(d, false);
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return `Data as of nightly build ${date} ${time}`;
}

export function formatShortDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getDate()} ${new Intl.DateTimeFormat('en-US', { month: 'short' }).format(d)}`;
}

export function formatClock(iso: string): string {
  return new Intl.DateTimeFormat(locale(), { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms / 100) / 10)}s`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function formatRelativeFuture(iso: string, now = Date.now()): string {
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return 'expired';
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'in under a minute';
  if (min < 60) return `in ${min} min`;
  return `in ${Math.round(min / 60)} h`;
}

/** A table's date cell: a calendar day reads "Sep 30, 2026"; anything else as formatInstant has it. */
export function formatDateCell(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatInstant(value);
  return new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${value}T00:00:00Z`));
}
