// Message generator for the stand-in connector. The mix follows the phase 2 seed (db/seed/seed.sql), so live traffic
// looks like the 24 hours of history: 4 busy tenants at 15 TPS and 46 at 2 TPS (about 152 TPS in all, A-10), one vendor per
// tenant (A-11), 70% financial, 22% authorization, 4% advices, 4% reversals, 90.3% approved.
import type { SourceMessage } from '../../capture/src/capture.ts';

export const TENANTS = Array.from({ length: 50 }, (_, i) => ({
  id: `t${String(i + 1).padStart(2, '0')}`,
  vendorId: `v${(i % 5) + 1}`,
  tps: i < 4 ? 15 : 2,
}));
export const PEAK_TPS = TENANTS.reduce((a, t) => a + t.tps, 0); // 152
// The tenant weights add up to the peak of 152 TPS (A-10). They set how traffic is shared between tenants; the rate the simulator
// runs at is TPS in main.ts, 152 by default.
export const VENDORS = ['v1', 'v2', 'v3', 'v4', 'v5'];
const BASE_LATENCY_MS: Record<string, number> = { v1: 70, v2: 85, v3: 100, v4: 120, v5: 60 };
const TIMEOUT_MS = 3000;
const UNROUTABLE = 0.0015;

const normal = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
const pick = <T>(table: [number, T][]): T => {
  const u = Math.random();
  for (const [p, v] of table) if (u < p) return v;
  return table[table.length - 1][1];
};

const MTI = (): string =>
  pick([
    [0.22, '0100'],
    [0.9, '0200'],
    [0.94, '0220'],
    [0.9775, '0420'],
    [0.98, '0400'],
    [1, '0200'],
  ]);
const FAMILY = (): string =>
  pick([
    [0.7, 'purchase'],
    [0.88, 'withdrawal'],
    [0.91, 'deposit'],
    [0.96, 'transfer'],
    [1, 'payment'],
  ]);
// Response code and the factor it applies to the latency (a format error is rejected early, a system error is slow).
const OUTCOME = (): { code: string; factor: number } =>
  pick([
    [0.904, { code: '00', factor: 1 }],
    [0.949, { code: '51', factor: 1 }],
    [0.964, { code: '05', factor: 1 }],
    [0.976, { code: '61', factor: 1 }],
    [0.984, { code: '55', factor: 1 }],
    [0.9885, { code: '14', factor: 1 }],
    [0.9915, { code: '91', factor: 3 }],
    [0.9935, { code: '96', factor: 3 }],
    [0.995, { code: '30', factor: 0.3 }],
    [0.9962, { code: 'NR', factor: 0 }],
    [0.9964, { code: '99', factor: 1 }],
    [1, { code: '57', factor: 1 }],
  ]);

// slowdown: extra latency factor per vendor (the incident button, task 8).
export function nextMessage(
  tenantPick: number,
  slowdown: Record<string, number> = {},
): { msg: SourceMessage; latencyMs: number } {
  let tenantId: string | null = null,
    vendorId: string;
  if (Math.random() < UNROUTABLE) {
    vendorId = VENDORS[Math.floor(Math.random() * VENDORS.length)];
  } else {
    let r = tenantPick * PEAK_TPS,
      t = TENANTS[TENANTS.length - 1];
    for (const x of TENANTS) {
      r -= x.tps;
      if (r < 0) {
        t = x;
        break;
      }
    }
    tenantId = t.id;
    vendorId = t.vendorId;
  }
  const unroutable = tenantId === null;
  const o = unroutable ? { code: '92', factor: 1 } : OUTCOME();
  const base =
    BASE_LATENCY_MS[vendorId] * Math.exp(0.55 * normal()) * (Math.random() < 0.005 ? 4 : 1) * (slowdown[vendorId] ?? 1);
  const latencyMs = o.code === 'NR' ? TIMEOUT_MS : Math.max(1, Math.min(29999, Math.round(base * o.factor)));
  const msg: SourceMessage = {
    tenantId,
    vendorId,
    mti: unroutable ? '0200' : MTI(),
    family: unroutable ? 'purchase' : FAMILY(),
    outcomeCode: o.code,
    amountMinor: Math.max(100, Math.round(4000 * Math.exp(normal()))),
    currency: 'USD',
    latencyMs,
  };
  return { msg, latencyMs };
}

export function heartbeat(vendorId: string): SourceMessage {
  return {
    tenantId: null,
    vendorId,
    mti: '0800',
    family: null,
    outcomeCode: '00',
    amountMinor: null,
    currency: null,
    latencyMs: 5 + Math.round(Math.random() * 35),
  };
}

export function poisson(mean: number): number {
  const l = Math.exp(-mean);
  let k = 0,
    p = 1;
  do {
    k++;
    p *= Math.random();
  } while (p > l);
  return k - 1;
}
