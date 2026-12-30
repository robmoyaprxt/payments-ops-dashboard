'use client';
// The console page (R-VIEW-01, R-VIEW-04, R-VIEW-06, R-VIEW-09, R-VIEW-10). It follows D-03:
//   - a full load of 24 hours when the page opens or the role changes;
//   - then a poll of the last 5 minutes every 2 s (10% jitter, timed from the start of each request, a tick skipped while
//     the previous poll runs, paused while the tab is hidden);
//   - and a background reload of 24 hours, the first at a random point in the first 60 s, then every 60 s (10% jitter).
// Every response is merged into what the page holds by the sequence number of its request, so a slow reload never
// overwrites minutes that a newer poll already updated (ViewState).
import { useEffect, useMemo, useRef, useState } from 'react';
import { ViewState } from '../src/merge.ts';
import { buildSeries, figures } from '../src/series.ts';
import { breakdownRows, figuresOf, UNROUTABLE } from '../src/breakdown.ts';
import { BreakdownTable, MessageTypes, PipelinePanel } from './breakdowns.tsx';
import { LatencyChart, Legend, VolumeChart } from './charts.tsx';
import type { PageResponse, VendorState } from '../../contract/src/page.ts';

const TENANTS = Array.from({ length: 50 }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);
// The role switcher stands in for login (A-03): it sets a cookie that the console's backend turns into the session.
const readRole = () => decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('ops_session='))?.split('=')[1] ?? 'platform');
const writeRole = (v: string) => { document.cookie = `ops_session=${encodeURIComponent(v)}; path=/; SameSite=Lax`; };

const pct = (x: number | null) => (x === null ? '–' : `${(x * 100).toFixed(1)}%`);
const ms = (x: number) => (Number.isNaN(x) ? '–' : x < 10 ? `${x.toFixed(1)} ms` : `${Math.round(x)} ms`);
const n0 = (x: number) => x.toLocaleString('en-US');
const STATE_DOT: Record<VendorState, string> = { connected: 'ok', disconnected: 'bad', unknown: 'warn' };

export default function Dashboard() {
  const [role, setRole] = useState('platform');
  const [ready, setReady] = useState(false);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [receivedAt, setReceivedAt] = useState(0);
  const [reloadedAt, setReloadedAt] = useState(0);
  const [now, setNow] = useState(0);
  const [range, setRange] = useState<'60m' | '24h'>('60m');
  const vs = useRef(new ViewState());

  useEffect(() => { setRole(readRole()); setReady(true); setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);

  useEffect(() => {
    if (!ready) return;
    let alive = true, seq = 0, pollBusy = false, reloadBusy = false;
    const timers: number[] = [];
    const later = (f: () => void, delay: number) => { if (alive) timers.push(window.setTimeout(f, delay)); };
    vs.current = new ViewState(); setVersion((v) => v + 1); setError(null); setReceivedAt(0); setReloadedAt(0);

    const request = async (mode: 'full' | 'poll') => {
      const n = ++seq;   // taken when the request starts
      try {
        const r = await fetch(`/api/page?mode=${mode}`, { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const body = (await r.json()) as PageResponse;
        if (!alive) return;
        vs.current.apply(body, n); setReceivedAt(Date.now()); if (mode === 'full') setReloadedAt(Date.now()); setError(null); setVersion((v) => v + 1);
      } catch (e) { if (alive) setError((e as Error).message); }   // the last result stays on the screen
    };
    const poll = () => {
      later(poll, 2000 * (0.9 + Math.random() * 0.2));
      if (document.hidden || pollBusy) return;
      pollBusy = true; void request('poll').finally(() => { pollBusy = false; });
    };
    const reload = () => {
      later(reload, 60000 * (0.9 + Math.random() * 0.2));
      if (document.hidden || reloadBusy) return;
      reloadBusy = true; void request('full').finally(() => { reloadBusy = false; });
    };
    void request('full').then(() => { poll(); later(reload, Math.random() * 60000); });
    return () => { alive = false; timers.forEach(clearTimeout); };
  }, [ready, role]);

  const view = useMemo(() => {
    const s = vs.current, t = s.totals();
    const series = range === '60m' ? buildSeries(s, 1, 60, Date.now()) : buildSeries(s, 5, 288, Date.now());
    const bd5 = s.bd5?.v, bd24 = s.bd24?.v;
    return { series, totals: t, fig: figures(t.counts), status: s.status?.v, loaded: s.end !== '', bd5, bd24,
      vendors: breakdownRows('vendor', bd5, bd24), families: breakdownRows('family', bd5, bd24), tenants: breakdownRows('tenant', bd5, bd24) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, range]);

  const status = view.status;
  const ageMs = status?.dataAgeMs == null ? null : status.dataAgeMs + Math.max(0, now - receivedAt);
  const ageClass = ageMs === null ? 'bad' : ageMs <= 10000 ? 'ok' : ageMs <= 30000 ? 'warn' : 'bad';
  const platform = role === 'platform';
  const changeRole = (v: string) => { writeRole(v); setRole(v); };

  return (
    <>
      <header className="bar"><div className="bar-inner">
        <span className="brand">Payments operations</span>
        <label>View as{' '}
          <select value={role} onChange={(e) => changeRole(e.target.value)} aria-label="View as">
            <option value="platform">Platform operator (all tenants)</option>
            {TENANTS.map((t) => <option key={t} value={`tenant:${t}`}>Tenant {t}</option>)}
          </select>
        </label>
        <span className="spacer" />
        <span className="pill" title="Age of the newest health event received by ingest (R-VIEW-06)">
          <span className={`dot ${ageClass}`} />Data age <b>{ageMs === null ? 'unknown' : `${Math.round(ageMs / 1000)} s`}</b>
        </span>
        <span className="vendors" aria-label="Vendor status">
          {(status?.vendors ?? []).map((v) => (
            <span key={v.vendorId} className="pill" title={`Vendor ${v.vendorId}: ${v.state}`}>
              <span className={`dot ${STATE_DOT[v.state]}`} />{v.vendorId} <small>{v.state}</small>
            </span>
          ))}
        </span>
      </div></header>

      <main className="page">
        {error && view.loaded && <div className="banner" role="status">The query API is not answering ({error}). Showing the last result, received {Math.round((now - receivedAt) / 1000)} s ago.</div>}
        {error && !view.loaded && <div className="banner" role="status">Cannot load the page: {error}. Retrying.</div>}

        {!view.loaded ? (!error && <p className="empty">Loading the last 24 hours…</p>) : (
          <>
            <section className="cards" aria-label="Key figures, last 24 hours">
              <div className="card"><div className="label">Volume, 24 h</div><div className="value">{n0(view.fig.volume)}</div><div className="sub">authorization and financial requests{view.fig.unmapped ? ` · ${n0(view.fig.unmapped)} unmapped` : ''}</div></div>
              <div className="card"><div className="label">Approval rate</div><div className="value">{pct(view.fig.approvalRate)}</div><div className="sub">approved ÷ (approved + declined)</div></div>
              <div className="card"><div className="label">Failure rate</div><div className="value">{pct(view.fig.failureRate)}</div><div className="sub">(system error + format error + timeout) ÷ all</div></div>
              <div className="card"><div className="label">Latency p50</div><div className="value">{ms(view.totals.p50)}</div><div className="sub">24 h</div></div>
              <div className="card"><div className="label">Latency p95</div><div className="value">{ms(view.totals.p95)}</div><div className="sub">24 h</div></div>
              <div className="card"><div className="label">Latency p99</div><div className="value">{ms(view.totals.p99)}</div><div className="sub">24 h</div></div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>Volume {range === '60m' ? 'per minute, last hour' : 'per 5 minutes, last 24 hours'}</h2>
                <span className="tabs" role="group" aria-label="Chart range">
                  <button className={range === '60m' ? 'on' : ''} onClick={() => setRange('60m')}>Last hour</button>
                  <button className={range === '24h' ? 'on' : ''} onClick={() => setRange('24h')}>24 hours</button>
                </span>
              </div>
              <VolumeChart series={view.series} />
              <Legend kind="volume" />
            </section>

            <section className="panel">
              <div className="panel-head"><h2>Latency {range === '60m' ? 'per minute, last hour' : 'per 5 minutes, last 24 hours'}</h2></div>
              <LatencyChart series={view.series} />
              <Legend kind="latency" />
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>Breakdowns</h2>
                <span className="hint">Last 5 min updates with every poll. {reloadedAt ? `The 24 h figures were reloaded ${Math.max(0, Math.round((now - reloadedAt) / 1000))} s ago; they reload every minute.` : 'The 24 h figures load with the first reload.'}</span>
              </div>
              <BreakdownTable title="Vendors" nameHeader="Vendor" rows={view.vendors} windowLabel="24 h" showP95 />
              <BreakdownTable title="Families" nameHeader="Family" rows={view.families} windowLabel="24 h" showP95={false} />
              {platform && <BreakdownTable title="Tenants" nameHeader="Tenant" rows={view.tenants} windowLabel="24 h" showP95 />}
              <MessageTypes five={view.bd5} day={view.bd24} windowLabel="24 h" />
            </section>

            {platform && <PipelinePanel status={status} nowMs={now} receivedAt={receivedAt} unroutable={{
              five: figuresOf(view.bd5?.tenant?.[UNROUTABLE]).volume, day: figuresOf(view.bd24?.tenant?.[UNROUTABLE]).volume, failure: figuresOf(view.bd24?.tenant?.[UNROUTABLE]).failure }} />}

            <p className="note">
              {platform ? 'Operator view: all tenants and unroutable traffic. ' : `Tenant view: ${role.slice(7)} only. `}
              Percentiles come from merged latency histograms, within about 8% for a whole window; per-minute p99 of a small tenant is not reliable.
              The page asks for new data every 2 s. The latest minute is drawn lighter while it is in progress. A minute is shown as zero only when its coverage is complete; otherwise it is marked partial or no data.
            </p>
          </>
        )}
      </main>
    </>
  );
}
