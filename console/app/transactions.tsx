'use client';
import { useEffect, useRef, useState } from 'react';
import { vendorName } from '../src/names.ts';

type Row = Record<string, unknown>;
interface Fetched {
  rows: Row[];
  next: string | null;
}
const money = (minor: unknown, currency: unknown) =>
  minor == null
    ? '–'
    : `${(Number(minor) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency ?? ''}`.trim();
const time = (v: unknown) =>
  new Date(String(v)).toLocaleTimeString('en-US', { hour12: false }) +
  '.' +
  String(new Date(String(v)).getMilliseconds()).padStart(3, '0');

// The transactions behind the numbers (R-VIEW-03), with the page's filters (R-VIEW-02). 100 rows a page, newest first, identified by the
// internal transaction id only: no card and no customer identity (R-SEC-06). At first the newest 100 follow the live data. "Load older"
// freezes them and adds the next page by the keyset (event_time, event_id), so a page never repeats or skips a row while events arrive.
// A chart segment opens the list for its minutes only (a time window), which is not live either.
// stale: the page is still loading the data of the new filters, so the live rows are those of the old ones and are not shown.
export function Transactions({
  liveRows,
  search,
  windowed,
  showTenant,
  stale,
}: {
  liveRows: Row[];
  search: string;
  windowed: boolean;
  showTenant: boolean;
  stale: boolean;
}) {
  const [rows, setRows] = useState<Row[] | null>(null); // null: follow the live rows
  const [rowsFor, setRowsFor] = useState<string | null>(null); // the filters the loaded rows belong to
  const [next, setNext] = useState<string | null>(null);
  const [state, setState] = useState<{ loading: boolean; error: string | null }>({ loading: false, error: null });
  const seq = useRef(0);

  const fetchPage = async (before: string | null): Promise<Fetched> => {
    const q = new URLSearchParams(search);
    if (before) q.set('before', before);
    const r = await fetch(`/api/transactions?${q}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()) as Fetched;
  };
  const run = async (base: Row[], before: string | null) => {
    const n = ++seq.current;
    setState({ loading: true, error: null });
    try {
      const page = await fetchPage(before);
      if (n !== seq.current) return;
      setRows([...base, ...page.rows]);
      setRowsFor(search);
      setNext(page.next);
      setState({ loading: false, error: null });
    } catch (e) {
      if (n === seq.current) setState({ loading: false, error: (e as Error).message });
    }
  };

  // The filters changed (or the time window): start again, live, or from the window's newest rows.
  useEffect(
    () => {
      seq.current++;
      setNext(null);
      setState({ loading: false, error: null });
      if (windowed) void run([], null);
      else setRows(null);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [search],
  );

  // Rows of other filters are never shown under these filters, not even for the moment before the new rows arrive.
  const mine = rows !== null && rowsFor === search;
  const waiting = stale || (windowed && !mine) || (rows !== null && !mine);
  const shown = waiting ? [] : mine ? rows : liveRows;
  const cursorOf = (r: Row) => `${r.event_time}|${r.event_id}`;
  const canLoadMore = !waiting && (rows === null ? liveRows.length >= 100 : next !== null);
  return (
    <section className="panel" id="transactions" aria-label="Transactions">
      <div className="panel-head">
        <h2>Transactions</h2>
        <span className="hint">
          {waiting ? 'Loading…' : rows === null ? 'The newest 100, live.' : `${shown.length} loaded, newest first.`}
        </span>
        {rows !== null && !windowed && (
          <button
            className="link"
            onClick={() => {
              seq.current++;
              setRows(null);
              setNext(null);
            }}
          >
            Back to live
          </button>
        )}
      </div>
      <div className="tbl-wrap">
        <table className="tbl small-text">
          <thead>
            <tr>
              <th>Time</th>
              <th>Transaction</th>
              {showTenant && <th>Tenant</th>}
              <th>Vendor</th>
              <th>Type</th>
              <th>Family</th>
              <th>Outcome</th>
              <th className="num">Amount</th>
              <th className="num">Latency</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={String(r.event_id)}>
                <td>{time(r.event_time)}</td>
                <td title={String(r.event_id)}>{String(r.event_id).slice(0, 8)}</td>
                {showTenant && <td>{String(r.tenant_id ?? '–')}</td>}
                <td>{vendorName(String(r.vendor_id))}</td>
                <td>{String(r.mti)}</td>
                <td>{String(r.family ?? '–')}</td>
                <td>
                  <span className={`tag ${r.outcome_class}`}>{String(r.outcome_class).replace('_', ' ')}</span>{' '}
                  {String(r.outcome_code)}
                </td>
                <td className="num">{money(r.amount_minor, r.currency)}</td>
                <td className="num">{r.latency_ms == null ? '–' : `${r.latency_ms} ms`}</td>
              </tr>
            ))}
            {!shown.length && !waiting && !state.loading && (
              <tr>
                <td colSpan={showTenant ? 9 : 8} className="empty-row">
                  No transactions match
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {state.error && <p className="note">Could not load: {state.error}</p>}
      {canLoadMore && (
        <button
          className="more"
          disabled={state.loading}
          onClick={() => void run(shown, mine ? next : cursorOf(liveRows[liveRows.length - 1]))}
        >
          {state.loading ? 'Loading…' : 'Load older'}
        </button>
      )}
    </section>
  );
}
