// The filters of the page (R-VIEW-02), kept in the URL so a view can be bookmarked and the back button works. Pure, so the parsing,
// the serializing and the chips are tested without a browser. Every value is checked against what the page offers: the address bar is
// input like any other.
import { vendorName } from './names.ts';

export const RANGES = ['1h', '6h', '24h'] as const;
export type Range = (typeof RANGES)[number];
export const RANGE_LABEL: Record<Range, string> = { '1h': 'last hour', '6h': 'last 6 hours', '24h': 'last 24 hours' };
export const RANGE_SHORT: Record<Range, string> = { '1h': '1 h', '6h': '6 h', '24h': '24 h' };

export const VENDORS = ['v1', 'v2', 'v3', 'v4', 'v5'];
export const TENANTS = Array.from({ length: 50 }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);
export const MTIS: [string, string][] = [
  ['0100', 'Authorization'],
  ['0200', 'Financial'],
  ['0220', 'Advice'],
  ['0400', 'Reversal'],
  ['0420', 'Reversal advice'],
];
export const FAMILIES = ['purchase', 'withdrawal', 'deposit', 'transfer', 'payment'];
export const OUTCOME_CLASSES = ['approved', 'declined', 'system_error', 'format_error', 'timeout', 'unmapped'];
export const OUTCOME_CODES = ['00', '51', '05', '61', '55', '14', '57', '91', '96', '92', '30', 'NR', '99'];
export const MIN_LATENCIES = [100, 200, 300, 500, 1000, 3000];
// Advices and reversals are not counted in the charts and rates, which cover authorizations and financial requests only (R-DATA-10).
export const NOT_COUNTED_MTIS = ['0120', '0220', '0400', '0420'];

export interface Filters {
  tenant?: string;
  vendor?: string;
  mti?: string;
  family?: string;
  outcomeClass?: string;
  outcomeCode?: string;
  minLatency?: number;
  range: Range;
  from?: string;
  to?: string; // a time window for the transaction list only, set by clicking a chart segment
}
export const NO_FILTERS: Filters = { range: '24h' };

const pick = (v: string | null, allowed: readonly string[]) => (v !== null && allowed.includes(v) ? v : undefined);
const iso = (v: string | null) =>
  v !== null && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined;

// platform: only a platform operator may filter on a tenant; the query API refuses it for anyone else (R-SEC-01).
export function parseFilters(search: string, platform: boolean): Filters {
  const q = new URLSearchParams(search);
  const lat = Number(q.get('minLatency'));
  const from = iso(q.get('from')),
    to = iso(q.get('to'));
  return {
    tenant: platform ? pick(q.get('tenant'), TENANTS) : undefined,
    vendor: pick(q.get('vendor'), VENDORS),
    mti: pick(
      q.get('mti'),
      MTIS.map((m) => m[0]),
    ),
    family: pick(q.get('family'), FAMILIES),
    outcomeClass: pick(q.get('outcomeClass'), OUTCOME_CLASSES),
    outcomeCode: pick(q.get('outcomeCode'), OUTCOME_CODES),
    minLatency: MIN_LATENCIES.includes(lat) ? lat : undefined,
    range: (pick(q.get('range'), RANGES) as Range | undefined) ?? '24h',
    ...(from && to ? { from, to } : {}),
  };
}

// forPage: what the page queries take. The list-only time window is left out, so clicking a chart segment does not change the charts.
export function toSearch(f: Filters, forPage = false): string {
  const q = new URLSearchParams();
  for (const k of ['tenant', 'vendor', 'mti', 'family', 'outcomeClass', 'outcomeCode', 'minLatency'] as const)
    if (f[k] !== undefined) q.set(k, String(f[k]));
  if (f.range !== '24h') q.set('range', f.range);
  if (!forPage && f.from && f.to) {
    q.set('from', f.from);
    q.set('to', f.to);
  }
  return q.toString();
}

export interface Chip {
  id: string;
  label: string;
  remove: Partial<Filters>;
}
const hhmm = (v: string) =>
  new Date(v).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });

// What is filtered, one removable chip each. Removing a chip clears exactly its filter(s).
export function chips(f: Filters): Chip[] {
  const out: Chip[] = [];
  if (f.tenant) out.push({ id: 'tenant', label: `Tenant ${f.tenant}`, remove: { tenant: undefined } });
  if (f.vendor) out.push({ id: 'vendor', label: vendorName(f.vendor), remove: { vendor: undefined } });
  if (f.mti)
    out.push({
      id: 'mti',
      label: `Type ${f.mti} ${MTIS.find((m) => m[0] === f.mti)?.[1] ?? ''}`.trim(),
      remove: { mti: undefined },
    });
  if (f.family) out.push({ id: 'family', label: `Family ${f.family}`, remove: { family: undefined } });
  if (f.outcomeClass)
    out.push({
      id: 'outcomeClass',
      label: `Outcome ${f.outcomeClass.replace('_', ' ')}`,
      remove: { outcomeClass: undefined },
    });
  if (f.outcomeCode)
    out.push({ id: 'outcomeCode', label: `Code ${f.outcomeCode}`, remove: { outcomeCode: undefined } });
  if (f.minLatency !== undefined)
    out.push({ id: 'minLatency', label: `Latency ≥ ${f.minLatency} ms`, remove: { minLatency: undefined } });
  if (f.range !== '24h') out.push({ id: 'range', label: `Range: ${RANGE_LABEL[f.range]}`, remove: { range: '24h' } });
  if (f.from && f.to)
    out.push({
      id: 'window',
      label: `Transactions from ${hhmm(f.from)} to ${hhmm(f.to)}`,
      remove: { from: undefined, to: undefined },
    });
  return out;
}
