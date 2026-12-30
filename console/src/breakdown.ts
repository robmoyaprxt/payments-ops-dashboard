// The rows of the breakdown tables (R-VIEW-04): per vendor, family and (operators only) tenant, the volume, approval rate and failure rate
// of the last 5 minutes (from the polls) and of the whole window (from the reloads), and for vendors and tenants the p95 latency of the
// last 5 minutes. Pure, so it is tested without a browser.
import type { Breakdowns, OutcomeCounts } from '../../contract/src/page.ts';
import { percentileFromHistogram } from '../../contract/src/histogram.ts';
import { vendorName } from './names.ts';

export const UNROUTABLE = '~none';
export type Kind = 'vendor' | 'family' | 'tenant';
export interface Figures {
  volume: number;
  approval: number | null;
  failure: number | null;
}
export interface BreakdownRow {
  key: string;
  label: string;
  five: Figures;
  day: Figures;
  p95: number | null;
}
export type Column = 'label' | 'v5' | 'a5' | 'f5' | 'p95' | 'v24' | 'a24' | 'f24';

// Over authorization and financial requests (R-DATA-10): approval = approved / (approved + declined), failure = (system error +
// format error + timeout) / all of them. The two denominators differ, so the rates do not add up to 100%.
export function figuresOf(c: OutcomeCounts | undefined): Figures {
  const n = (k: string) => c?.[k] ?? 0;
  const volume = Object.values(c ?? {}).reduce((a, b) => a + b, 0);
  const decided = n('approved') + n('declined');
  return {
    volume,
    approval: decided ? n('approved') / decided : null,
    failure: volume ? (n('system_error') + n('format_error') + n('timeout')) / volume : null,
  };
}

export function breakdownRows(kind: Kind, bd5: Breakdowns | undefined, bd24: Breakdowns | undefined): BreakdownRow[] {
  const five = bd5?.[kind] ?? {},
    day = bd24?.[kind] ?? {};
  const hists = kind === 'family' ? undefined : bd5?.latency?.[kind];
  return [...new Set([...Object.keys(five), ...Object.keys(day)])].map((key) => {
    const sparse = hists?.[key];
    let p95: number | null = null;
    if (sparse?.length) {
      const h = new Array(62).fill(0);
      for (const [b, n] of sparse) h[b] += n;
      p95 = percentileFromHistogram(h, 0.95);
    }
    return {
      key,
      label: key === UNROUTABLE ? 'Unroutable (no tenant)' : kind === 'vendor' ? vendorName(key) : key,
      five: figuresOf(five[key]),
      day: figuresOf(day[key]),
      p95,
    };
  });
}

const value = (r: BreakdownRow, c: Column): string | number | null =>
  ({
    label: r.label,
    v5: r.five.volume,
    a5: r.five.approval,
    f5: r.five.failure,
    p95: r.p95,
    v24: r.day.volume,
    a24: r.day.approval,
    f24: r.day.failure,
  })[c];

// Sort by any column. Rows with no value (no traffic in the window) go last, in either direction.
export function sortRows(rows: BreakdownRow[], column: Column, dir: 'asc' | 'desc'): BreakdownRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = value(a, column),
      y = value(b, column);
    if (x === null && y === null) return a.label.localeCompare(b.label);
    if (x === null) return 1;
    if (y === null) return -1;
    return (
      (typeof x === 'string' ? x.localeCompare(String(y)) : Number(x) - Number(y)) * sign ||
      a.label.localeCompare(b.label)
    );
  });
}

// Message types: advices and reversals are counted apart from the rates (R-DATA-10).
export const MESSAGE_TYPES = [
  ['authorization', 'Authorizations'],
  ['financial', 'Financial requests'],
  ['advice', 'Advices'],
  ['reversal', 'Reversals'],
] as const;
