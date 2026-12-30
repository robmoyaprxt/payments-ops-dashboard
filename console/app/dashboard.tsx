'use client';
// The console page (R-VIEW-01 to R-VIEW-04, R-VIEW-06, R-VIEW-09, R-VIEW-10). Loading follows D-03 and lives in src/loader.ts:
// a full load of the time range when the page opens, the role changes or a filter changes, retried with a backoff while it fails;
// only then a poll of the last 5 minutes every 2 s and a background reload every minute. The filters live in the URL.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ViewState } from '../src/merge.ts';
import { startLoader } from '../src/loader.ts';
import { buildSeries, figures, type Bucket } from '../src/series.ts';
import { breakdownRows, figuresOf, UNROUTABLE } from '../src/breakdown.ts';
import { NOT_COUNTED_MTIS, NO_FILTERS, RANGE_SHORT, parseFilters, toSearch, type Filters } from '../src/filters.ts';
import { CONNECTIONS_MEANING, vendorName, vendorTitle } from '../src/names.ts';
import { BreakdownTable, MessageTypes, PipelinePanel } from './breakdowns.tsx';
import { LatencyChart, Legend, VolumeChart } from './charts.tsx';
import { FilterBar } from './filter-bar.tsx';
import { IncidentRow, useIncident } from './incident.tsx';
import { Transactions } from './transactions.tsx';
import type { PageResponse, VendorState } from '../../contract/src/page.ts';

const TENANTS = Array.from({ length: 50 }, (_, i) => `t${String(i + 1).padStart(2, '0')}`);
const HOURS = { '1h': 1, '6h': 6, '24h': 24 } as const;
// The role switcher stands in for login (A-03): it sets a cookie that the console's backend turns into the session.
const readRole = () =>
  decodeURIComponent(
    document.cookie
      .split('; ')
      .find((c) => c.startsWith('ops_session='))
      ?.split('=')[1] ?? 'platform',
  );
const writeRole = (v: string) => {
  document.cookie = `ops_session=${encodeURIComponent(v)}; path=/; SameSite=Lax`;
};

const pct = (x: number | null) => (x === null ? '–' : `${(x * 100).toFixed(1)}%`);
const ms = (x: number) => (Number.isNaN(x) ? '–' : x < 10 ? `${x.toFixed(1)} ms` : `${Math.round(x)} ms`);
const n0 = (x: number) => x.toLocaleString('en-US');
const STATE_DOT: Record<VendorState, string> = { connected: 'ok', disconnected: 'bad', unknown: 'warn' };

export default function Dashboard() {
  const [role, setRole] = useState('platform');
  const [ready, setReady] = useState(false);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [receivedAt, setReceivedAt] = useState(0);
  const [reloadedAt, setReloadedAt] = useState(0);
  const [applying, setApplying] = useState(false);
  const [loadedKey, setLoadedKey] = useState<string | null>(null); // the role and filters what the page holds was loaded for
  const [now, setNow] = useState(0);
  const [chartRange, setChartRange] = useState<'60m' | 'long'>('60m');
  const vs = useRef(new ViewState());
  const platform = role === 'platform';
  const incident = useIncident(ready && platform);

  // The role and the filters come from the cookie and the address bar when the page opens, and again on back and forward.
  useEffect(() => {
    const r = readRole();
    setRole(r);
    setFilters(parseFilters(window.location.search, r === 'platform'));
    setReady(true);
    setNow(Date.now());
    const onPop = () => setFilters(parseFilters(window.location.search, readRole() === 'platform'));
    window.addEventListener('popstate', onPop);
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(t);
      window.removeEventListener('popstate', onPop);
    };
  }, []);

  const applyFilters = useCallback((next: Filters) => {
    setFilters(next);
    const s = toSearch(next);
    window.history.pushState(null, '', s ? `?${s}` : window.location.pathname);
  }, []);

  const pageSearch = toSearch(filters, true);
  const key = `${role}|${pageSearch}`;
  useEffect(() => {
    if (!ready) return;
    setApplying(true);
    setError(null);
    setRetryAt(null);
    return startLoader({
      fetchPage: async (mode) => {
        const r = await fetch(`/api/page?mode=${mode}${pageSearch ? `&${pageSearch}` : ''}`, { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as PageResponse;
      },
      schedule: (fn, delay) => {
        const id = window.setTimeout(fn, delay);
        return () => window.clearTimeout(id);
      },
      hidden: () => document.hidden,
      // The first full load worked: the page now holds this, and until then it kept the previous view (dimmed) or its loading state.
      onLoaded: (state) => {
        vs.current = state;
        setLoadedKey(key);
        setApplying(false);
      },
      onChange: (mode) => {
        setReceivedAt(Date.now());
        if (mode === 'full') setReloadedAt(Date.now());
        setVersion((v) => v + 1);
      },
      onError: (message, retryIn) => {
        setError(message);
        setRetryAt(retryIn === null ? null : Date.now() + retryIn);
        if (message) setApplying(false);
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, role, pageSearch]);

  const stale = loadedKey !== key; // what the page holds belongs to the previous role or filters: shown dimmed, and not in the list
  const hours = HOURS[filters.range];
  const long = filters.range === '1h' ? false : chartRange === 'long';
  const view = useMemo(() => {
    const s = vs.current,
      t = s.totals();
    const series = long ? buildSeries(s, 5, hours * 12, Date.now()) : buildSeries(s, 1, 60, Date.now());
    const bd5 = s.bd5?.v,
      bd24 = s.bd24?.v;
    return {
      series,
      totals: t,
      fig: figures(t.counts),
      status: s.status?.v,
      loaded: s.end !== '',
      bd5,
      bd24,
      liveRows: s.list.map((x) => x.row),
      vendors: breakdownRows('vendor', bd5, bd24),
      families: breakdownRows('family', bd5, bd24),
      tenants: breakdownRows('tenant', bd5, bd24),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, long, hours]);

  const status = view.status;
  const ageMs = status?.dataAgeMs == null ? null : status.dataAgeMs + Math.max(0, now - receivedAt);
  const ageClass = ageMs === null ? 'bad' : ageMs <= 10000 ? 'ok' : ageMs <= 30000 ? 'warn' : 'bad';
  const short = RANGE_SHORT[filters.range];
  const retrySec = retryAt === null ? null : Math.max(0, Math.ceil((retryAt - now) / 1000));
  const retryText = retrySec === null ? '' : ` Trying again in ${retrySec} s.`;
  const changeRole = (v: string) => {
    writeRole(v);
    setRole(v);
    applyFilters({ ...filters, tenant: v === 'platform' ? filters.tenant : undefined, from: undefined, to: undefined });
  };
  const toTransactions = () =>
    window.setTimeout(
      () => document.getElementById('transactions')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
      60,
    );

  // Clicking a breakdown row applies that row as a filter and shows its transactions (R-VIEW-03).
  const select = (kind: 'vendor' | 'family' | 'tenant') => (rowKey: string) => {
    if (rowKey === UNROUTABLE) return; // no tenant: nothing to filter on
    applyFilters({ ...filters, [kind]: rowKey, from: undefined, to: undefined });
    toTransactions();
  };
  // Clicking a chart segment lists the transactions of that outcome class in that bucket's minutes.
  const segment = (b: Bucket, outcomeClass: string) => {
    applyFilters({
      ...filters,
      outcomeClass,
      from: new Date(b.startMs).toISOString(),
      to: new Date(b.startMs + b.minutes * 60000).toISOString(),
    });
    toTransactions();
  };

  return (
    <>
      <header className="bar">
        <div className="bar-inner">
          <span className="brand">Payments operations</span>
          <label>
            View as{' '}
            <select value={role} onChange={(e) => changeRole(e.target.value)} aria-label="View as">
              <option value="platform">Platform operator (all tenants)</option>
              {TENANTS.map((t) => (
                <option key={t} value={`tenant:${t}`}>
                  Tenant {t}
                </option>
              ))}
            </select>
          </label>
          <span className="spacer" />
          <span className="pill" title="Age of the newest health event received by ingest (R-VIEW-06)">
            <span className={`dot ${ageClass}`} />
            Data age <b>{ageMs === null ? 'unknown' : `${Math.round(ageMs / 1000)} s`}</b>
          </span>
          <span className="vendors" aria-label="Vendor connections">
            <span className="conn-label" title={CONNECTIONS_MEANING}>
              Vendor connections
            </span>
            {(status?.vendors ?? []).map((v) => (
              <span key={v.vendorId} className="pill" title={vendorTitle(v, platform, now)}>
                <span className={`dot ${STATE_DOT[v.state]}`} />
                {vendorName(v.vendorId)} <small>{v.state}</small>
              </span>
            ))}
          </span>
        </div>
      </header>
      {platform && <IncidentRow incident={incident} />}

      <main className={`page${stale && view.loaded ? ' stale' : ''}`}>
        <FilterBar filters={filters} platform={platform} busy={applying} onChange={applyFilters} />
        {error && !view.loaded && (
          <div className="banner" role="status">
            Cannot load the page: {error}.{retryText}
          </div>
        )}
        {error && view.loaded && stale && (
          <div className="banner" role="status">
            Cannot load this view ({error}). Showing the previous view, dimmed, until it loads.{retryText}
          </div>
        )}
        {error && view.loaded && !stale && (
          <div className="banner" role="status">
            The query API is not answering ({error}). Showing the last result, received{' '}
            {Math.round((now - receivedAt) / 1000)} s ago.
          </div>
        )}

        {!view.loaded ? (
          !error && <p className="empty">Loading…</p>
        ) : (
          <>
            {filters.mti && NOT_COUNTED_MTIS.includes(filters.mti) && (
              <div className="banner" role="status">
                The charts and rates count authorization and financial requests only. Advices and reversals are in the
                transaction list.
              </div>
            )}
            <section className="cards" aria-label={`Key figures, ${short}`}>
              <div className="card">
                <div className="label">Volume, {short}</div>
                <div className="value">{n0(view.fig.volume)}</div>
                <div className="sub">
                  authorization and financial requests{view.fig.unmapped ? ` · ${n0(view.fig.unmapped)} unmapped` : ''}
                </div>
              </div>
              <div className="card">
                <div className="label">Approval rate</div>
                <div className="value">{pct(view.fig.approvalRate)}</div>
                <div className="sub">approved ÷ (approved + declined)</div>
              </div>
              <div className="card">
                <div className="label">Failure rate</div>
                <div className="value">{pct(view.fig.failureRate)}</div>
                <div className="sub">(system error + format error + timeout) ÷ all</div>
              </div>
              <div className="card">
                <div className="label">Latency p50</div>
                <div className="value">{ms(view.totals.p50)}</div>
                <div className="sub">{short}</div>
              </div>
              <div className="card">
                <div className="label">Latency p95</div>
                <div className="value">{ms(view.totals.p95)}</div>
                <div className="sub">{short}</div>
              </div>
              <div className="card">
                <div className="label">Latency p99</div>
                <div className="value">{ms(view.totals.p99)}</div>
                <div className="sub">{short}</div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>
                  Volume{' '}
                  {long
                    ? `per 5 minutes, ${hours === 24 ? 'last 24 hours' : `last ${hours} hours`}`
                    : 'per minute, last hour'}
                </h2>
                {filters.range !== '1h' && (
                  <span className="tabs" role="group" aria-label="Chart range">
                    <button className={!long ? 'on' : ''} onClick={() => setChartRange('60m')}>
                      Last hour
                    </button>
                    <button className={long ? 'on' : ''} onClick={() => setChartRange('long')}>
                      {hours === 24 ? '24 hours' : `${hours} hours`}
                    </button>
                  </span>
                )}
                <span className="hint">Click a bar segment to list its transactions.</span>
              </div>
              <VolumeChart series={view.series} onSegment={segment} />
              <Legend kind="volume" />
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>
                  Latency{' '}
                  {long
                    ? `per 5 minutes, ${hours === 24 ? 'last 24 hours' : `last ${hours} hours`}`
                    : 'per minute, last hour'}
                </h2>
              </div>
              <LatencyChart series={view.series} />
              <Legend kind="latency" />
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>Breakdowns</h2>
                <span className="hint">
                  Click a row to filter on it. Last 5 min updates with every poll.{' '}
                  {reloadedAt
                    ? `The ${short} figures were reloaded ${Math.max(0, Math.round((now - reloadedAt) / 1000))} s ago; they reload every minute.`
                    : `The ${short} figures load with the first reload.`}
                </span>
              </div>
              <BreakdownTable
                title="Vendors"
                nameHeader="Vendor"
                rows={view.vendors}
                windowLabel={short}
                showP95
                onSelect={select('vendor')}
                selected={filters.vendor}
              />
              <BreakdownTable
                title="Families"
                nameHeader="Family"
                rows={view.families}
                windowLabel={short}
                showP95={false}
                onSelect={select('family')}
                selected={filters.family}
              />
              {platform && !filters.tenant && (
                <BreakdownTable
                  title="Tenants"
                  nameHeader="Tenant"
                  rows={view.tenants}
                  windowLabel={short}
                  showP95
                  onSelect={select('tenant')}
                  selected={filters.tenant}
                  limit={10}
                />
              )}
              <MessageTypes five={view.bd5} day={view.bd24} windowLabel={short} />
            </section>

            <Transactions
              liveRows={view.liveRows}
              search={toSearch(filters)}
              windowed={!!(filters.from && filters.to)}
              showTenant={platform}
              stale={stale}
            />

            {platform && (
              <PipelinePanel
                status={status}
                nowMs={now}
                receivedAt={receivedAt}
                unroutable={{
                  five: figuresOf(view.bd5?.tenant?.[UNROUTABLE]).volume,
                  day: figuresOf(view.bd24?.tenant?.[UNROUTABLE]).volume,
                  failure: figuresOf(view.bd24?.tenant?.[UNROUTABLE]).failure,
                }}
              />
            )}

            <p className="note">
              {platform
                ? 'Operator view: all tenants and unroutable traffic. '
                : `Tenant view: ${role.slice(7)} only. `}
              Percentiles are read from latency histograms: within about 2% of the exact values for a whole window
              (measured on 3 million events); a single minute with few requests is less exact, most of all p99. The page
              asks for new data every 2 s. The latest minute is drawn lighter while it is in progress. A minute is shown
              as zero only when its coverage is complete; otherwise it is marked partial or no data.
            </p>
          </>
        )}
      </main>
    </>
  );
}
