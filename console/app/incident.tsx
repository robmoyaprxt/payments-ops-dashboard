'use client';
import { useCallback, useEffect, useState } from 'react';
import { VENDORS } from '../src/filters.ts';
import { vendorName } from '../src/names.ts';

export interface Slowdown {
  vendorId: string;
  factor: number;
  since: string;
}
export const SLOWDOWN_FACTOR = 5;

// The simulated incident (task 8): operators only. It slows one vendor's simulated decisions down so the breakdown can be used to find it.
// The query API refuses the calls from anyone who is not a platform operator.
export function useIncident(enabled: boolean) {
  const [active, setActive] = useState<Slowdown | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const call = useCallback(async (method: 'GET' | 'PUT' | 'DELETE', body?: unknown) => {
    try {
      const r = await fetch('/api/incident', {
        method,
        cache: 'no-store',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setActive(((await r.json()) as { active: Slowdown | null }).active);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    if (!enabled) {
      setActive(null);
      return;
    }
    void call('GET');
    const t = setInterval(() => void call('GET'), 5000);
    return () => clearInterval(t);
  }, [enabled, call]);
  const start = async (vendorId: string) => {
    setBusy(true);
    await call('PUT', { vendorId, factor: SLOWDOWN_FACTOR });
    setBusy(false);
  };
  const stop = async () => {
    setBusy(true);
    await call('DELETE');
    setBusy(false);
  };
  return { active, busy, error, start, stop };
}

// One compact row under the header, for operators. Idle: a small labelled control. Running: a red bar that stays in view, with the
// vendor and a stop button. It says "simulated" in both states, because it is a demonstration, not real traffic.
export function IncidentRow({ incident }: { incident: ReturnType<typeof useIncident> }) {
  const [vendor, setVendor] = useState('v3');
  const { active, busy, error, start, stop } = incident;
  if (active) {
    return (
      <div className="incident active" role="alert">
        <div className="incident-inner">
          <b>SIMULATED INCIDENT</b>
          <span>
            {vendorName(active.vendorId)} is running {active.factor}× slower. A demonstration, not real traffic. Sort
            the Vendors table by p95 to find it.
          </span>
          <button onClick={stop} disabled={busy}>
            Stop the incident
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="incident" aria-label="Simulated incident">
      <div className="incident-inner">
        <b>Simulated incident</b>
        <span className="hint">demo, operators only</span>
        <select
          value={vendor}
          onChange={(e) => setVendor(e.target.value)}
          disabled={busy}
          aria-label="Vendor to slow down"
        >
          {VENDORS.map((v) => (
            <option key={v} value={v}>
              {vendorName(v)}
            </option>
          ))}
        </select>
        <button className="start" onClick={() => start(vendor)} disabled={busy}>
          Slow down {vendorName(vendor)} ({SLOWDOWN_FACTOR}×)
        </button>
        {error && <span className="hint bad">Could not reach the incident control ({error})</span>}
      </div>
    </div>
  );
}
