'use client';
import { useCallback, useEffect, useState } from 'react';
import { VENDORS } from '../src/filters.ts';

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

export function IncidentBanner({
  active,
  busy,
  onStop,
}: {
  active: Slowdown | null;
  busy: boolean;
  onStop: () => void;
}) {
  if (!active) return null;
  return (
    <div className="incident-banner" role="alert">
      <b>SIMULATED INCIDENT</b> Vendor {active.vendorId} is running {active.factor}× slower. This is a demonstration,
      not real traffic.
      <button onClick={onStop} disabled={busy}>
        Stop the incident
      </button>
    </div>
  );
}

export function IncidentPanel({ incident }: { incident: ReturnType<typeof useIncident> }) {
  const [vendor, setVendor] = useState('v3');
  const { active, busy, error, start, stop } = incident;
  return (
    <section className="panel incident" aria-label="Simulated incident">
      <div className="panel-head">
        <h2>Simulated incident</h2>
        <span className="hint">
          Operators only. Demonstration: it slows the simulated traffic of one vendor, nothing else.
        </span>
      </div>
      <div className="incident-row">
        <label className="f">
          Vendor
          <select
            value={active?.vendorId ?? vendor}
            onChange={(e) => setVendor(e.target.value)}
            disabled={!!active || busy}
            aria-label="Vendor to slow down"
          >
            {VENDORS.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {active ? (
          <button className="stop" onClick={stop} disabled={busy}>
            Stop the incident
          </button>
        ) : (
          <button className="start" onClick={() => start(vendor)} disabled={busy}>
            Slow down vendor {vendor} ({SLOWDOWN_FACTOR}×)
          </button>
        )}
        <span className="hint">
          {active
            ? `Running since ${new Date(active.since).toLocaleTimeString('en-US', { hour12: false })}. Sort the Vendors table by p95 to find it.`
            : 'Then sort the Vendors table by p95 to find the slow vendor.'}
        </span>
        {error && <span className="hint bad">Could not reach the incident control ({error})</span>}
      </div>
    </section>
  );
}
