'use client';
import { useState } from 'react';
import { MESSAGE_TYPES, sortRows, UNROUTABLE, type BreakdownRow, type Column } from '../src/breakdown.ts';
import type { Breakdowns, PageStatus } from '../../contract/src/page.ts';

const pct = (x: number | null) => (x === null ? '–' : `${(x * 100).toFixed(1)}%`);
const n0 = (x: number) => x.toLocaleString('en-US');
const ms = (x: number | null) =>
  x === null || Number.isNaN(x) ? '–' : x < 10 ? `${x.toFixed(1)} ms` : `${Math.round(x)} ms`;

// One breakdown table (R-VIEW-04): per row, the volume, approval rate and failure rate of the last 5 minutes and of the whole window,
// and, for vendors and tenants, the p95 latency of the last 5 minutes. Click a column header to sort by it, so the slow vendor
// (p95) or the busiest tenant (volume) comes first. limit: show only the first rows of the sorted table, with a button for all of
// them; the sort covers every row, not only the ones shown. The unroutable row is not a tenant: it stays at the foot, is not sorted,
// not counted in the limit, and there is nothing to click on it.
export function BreakdownTable({
  title,
  nameHeader,
  rows,
  windowLabel,
  showP95,
  onSelect,
  selected,
  limit,
}: {
  title: string;
  nameHeader: string;
  rows: BreakdownRow[];
  windowLabel: string;
  showP95: boolean;
  onSelect?: (key: string) => void;
  selected?: string | null;
  limit?: number;
}) {
  const [sort, setSort] = useState<{ col: Column; dir: 'asc' | 'desc' }>({ col: 'v24', dir: 'desc' });
  const [all, setAll] = useState(false);
  const pinned = rows.filter((r) => r.key === UNROUTABLE);
  const sortable = rows.filter((r) => r.key !== UNROUTABLE);
  const sorted = sortRows(sortable, sort.col, sort.dir);
  const shown = limit && !all ? sorted.slice(0, limit) : sorted;
  const click = (col: Column) =>
    setSort((s) =>
      s.col === col ? { col, dir: s.dir === 'desc' ? 'asc' : 'desc' } : { col, dir: col === 'label' ? 'asc' : 'desc' },
    );
  const th = (col: Column, label: string, className = 'num') => (
    <th
      className={`sortable ${className}`}
      aria-sort={sort.col === col ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button onClick={() => click(col)} title={`Sort by ${label.toLowerCase()}`}>
        {label}
        {sort.col === col ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}
      </button>
    </th>
  );
  const line = (r: BreakdownRow, clickable: boolean) => (
    <tr
      key={r.key}
      className={`${clickable ? 'click' : ''} ${selected === r.key ? 'selected' : ''}`}
      onClick={clickable ? () => onSelect?.(r.key) : undefined}
    >
      <td>{r.label}</td>
      <td className="num">{n0(r.five.volume)}</td>
      <td className="num">{pct(r.five.approval)}</td>
      <td className="num">{pct(r.five.failure)}</td>
      {showP95 && <td className="num">{ms(r.p95)}</td>}
      <td className="num">{n0(r.day.volume)}</td>
      <td className="num">{pct(r.day.approval)}</td>
      <td className="num">{pct(r.day.failure)}</td>
    </tr>
  );
  return (
    <div className="tbl-wrap">
      <h3>{title}</h3>
      <table className="tbl">
        <thead>
          <tr>
            <th
              rowSpan={2}
              className="sortable"
              aria-sort={sort.col === 'label' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            >
              <button onClick={() => click('label')}>
                {nameHeader}
                {sort.col === 'label' ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}
              </button>
            </th>
            <th colSpan={showP95 ? 4 : 3} className="group">
              Last 5 min
            </th>
            <th colSpan={3} className="group">
              {windowLabel}
            </th>
          </tr>
          <tr>
            {th('v5', 'Volume')}
            {th('a5', 'Approval')}
            {th('f5', 'Failure')}
            {showP95 && th('p95', 'p95')}
            {th('v24', 'Volume')}
            {th('a24', 'Approval')}
            {th('f24', 'Failure')}
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => line(r, !!onSelect))}
          {pinned.map((r) => line(r, false))}
          {!rows.length && (
            <tr>
              <td colSpan={showP95 ? 8 : 7} className="empty-row">
                No traffic
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {limit && sorted.length > limit && (
        <button className="link more-rows" onClick={() => setAll(!all)}>
          {all ? `Show top ${limit}` : `Show all ${sorted.length}`}
        </button>
      )}
    </div>
  );
}

// Advices and reversals are counted apart from the rates (R-DATA-10).
export function MessageTypes({ five, day, windowLabel }: { five?: Breakdowns; day?: Breakdowns; windowLabel: string }) {
  return (
    <div className="tbl-wrap">
      <h3>Message types</h3>
      <table className="tbl small">
        <thead>
          <tr>
            <th>Type</th>
            <th className="num">Last 5 min</th>
            <th className="num">{windowLabel}</th>
          </tr>
        </thead>
        <tbody>
          {MESSAGE_TYPES.map(([key, label]) => (
            <tr key={key}>
              <td>{label}</td>
              <td className="num">{n0(five?.messageClass[key]?.all ?? 0)}</td>
              <td className="num">{n0(day?.messageClass[key]?.all ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="note tight">
        Approval and failure rates count authorizations and financial requests only. Advices and reversals are shown
        here, apart.
      </p>
    </div>
  );
}

// What only platform operators see (R-VIEW-06, R-VIEW-10): dropped events, the health of each connector instance, unroutable traffic.
export function PipelinePanel({
  status,
  nowMs,
  receivedAt,
  unroutable,
}: {
  status: PageStatus | undefined;
  nowMs: number;
  receivedAt: number;
  unroutable: { five: number; day: number; failure: number | null };
}) {
  const instances = status?.instances ?? [];
  const dropped = instances.reduce((a, i) => a + i.droppedTotal, 0);
  const lag = Math.max(0, nowMs - receivedAt);
  return (
    <section className="panel" aria-label="Pipeline">
      <div className="panel-head">
        <h2>Pipeline</h2>
        <span className="hint">Operators only</span>
      </div>
      <div className="mini-cards">
        <div className="mini">
          <div className="label">Dropped events</div>
          <div className={`value ${dropped > 0 ? 'bad' : ''}`}>{n0(dropped)}</div>
          <div className="sub">since the connectors started</div>
        </div>
        <div className="mini">
          <div className="label">Unroutable, last 5 min</div>
          <div className="value">{n0(unroutable.five)}</div>
          <div className="sub">no tenant; {n0(unroutable.day)} in the window</div>
        </div>
        <div className="mini">
          <div className="label">Unroutable failure rate</div>
          <div className="value">{pct(unroutable.failure)}</div>
          <div className="sub">over the window</div>
        </div>
      </div>
      <table className="tbl small">
        <thead>
          <tr>
            <th>Connector instance</th>
            <th className="num">Partition</th>
            <th className="num">Last health event</th>
            <th className="num">Captured</th>
            <th className="num">Dropped</th>
          </tr>
        </thead>
        <tbody>
          {instances.map((i) => {
            const age = status ? new Date(status.serverNow).getTime() - new Date(i.sentAt).getTime() + lag : 0;
            return (
              <tr key={`${i.instanceId}/${i.partition}`}>
                <td>
                  <span className={`dot ${age <= 15000 ? 'ok' : 'bad'}`} /> {i.instanceId}
                </td>
                <td className="num">{i.partition}</td>
                <td className="num">{Math.round(age / 1000)} s ago</td>
                <td className="num">{n0(i.capturedTotal)}</td>
                <td className={`num ${i.droppedTotal > 0 ? 'bad' : ''}`}>{n0(i.droppedTotal)}</td>
              </tr>
            );
          })}
          {!instances.length && (
            <tr>
              <td colSpan={5} className="empty-row">
                No health event in the last 10 minutes
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
