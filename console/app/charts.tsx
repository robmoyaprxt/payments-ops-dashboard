import type { Bucket } from '../src/series.ts';
import { CLASSES } from '../src/series.ts';

const W = 720, H = 190, L = 46, R = 8, T = 8, B = 34;   // chart area inside the viewBox; the coverage strip sits under the bars
const STRIP = 7;
const STRIP_COLOR = { complete: '#cfe8d5', partial: '#f6c177', no_data: '#b6bcc6' } as const;
export const CLASS_LABEL: Record<string, string> = { approved: 'Approved', declined: 'Declined', system_error: 'System error', format_error: 'Format error', timeout: 'Timeout', unmapped: 'Unmapped' };

const nice = (max: number) => { if (max <= 0) return 1; const p = 10 ** Math.floor(Math.log10(max)); const m = max / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; };
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
const fmt = (n: number) => n.toLocaleString('en-US');

function Frame({ series, yMax, yLabel, children }: { series: Bucket[]; yMax: number; yLabel: (v: number) => string; children: React.ReactNode }) {
  const ticks = [0, 0.5, 1].map((f) => f * yMax);
  const xs = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.min(series.length - 1, Math.round(f * (series.length - 1))));
  const iw = W - L - R, ih = H - T - B;
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img">
      {ticks.map((v) => { const y = T + ih - (v / yMax) * ih; return (<g key={v}><line x1={L} x2={W - R} y1={y} y2={y} stroke="#e3e6ec" /><text x={L - 6} y={y + 4} textAnchor="end">{yLabel(v)}</text></g>); })}
      {children}
      {xs.map((i) => (<text key={i} x={Math.min(L + ((i + 0.5) / series.length) * iw, W - R - 14)} y={H - 4} textAnchor="middle">{series[i] ? hhmm(series[i].startMs) : ''}</text>))}
    </svg>
  );
}

// Volume by outcome class. A bucket with no events is shown as zero only when its coverage is complete; the strip under the
// bars marks partial minutes and minutes with no data (R-VIEW-09), so a pipeline failure never looks like a drop in traffic.
export function VolumeChart({ series }: { series: Bucket[] }) {
  const yMax = nice(Math.max(1, ...series.map((b) => b.total)));
  const iw = W - L - R, ih = H - T - B, bw = iw / Math.max(1, series.length);
  return (
    <Frame series={series} yMax={yMax} yLabel={(v) => fmt(Math.round(v))}>
      {series.map((b, i) => {
        let y = T + ih - STRIP - 2;
        const x = L + i * bw;
        const scale = (ih - STRIP - 2) / yMax;
        return (
          <g key={b.startMs}>
            <title>{`${hhmm(b.startMs)}: ${fmt(b.total)} requests${b.state !== 'complete' ? `, coverage: ${b.state === 'partial' ? 'partial' : 'no data'}` : ''}`}</title>
            {CLASSES.map((c) => { const n = b.counts[c] ?? 0; if (!n) return null; const h = n * scale; y -= h; return <rect key={c} x={x + 0.4} y={y} width={Math.max(0.6, bw - 0.8)} height={h} fill={`var(--${c})`} />; })}
            <rect x={x} y={T + ih - STRIP} width={Math.max(0.8, bw)} height={STRIP} fill={STRIP_COLOR[b.state]} />
          </g>
        );
      })}
    </Frame>
  );
}

const LINES = [{ key: 'p50', color: '#1c6dd0', label: 'p50' }, { key: 'p95', color: '#e8890c', label: 'p95' }, { key: 'p99', color: '#d92d20', label: 'p99' }] as const;

export function LatencyChart({ series }: { series: Bucket[] }) {
  const vals = series.flatMap((b) => (b.latencyCount ? [b.p99] : []));
  const yMax = nice(Math.max(1, ...vals));
  const iw = W - L - R, ih = H - T - B, bw = iw / Math.max(1, series.length);
  return (
    <Frame series={series} yMax={yMax} yLabel={(v) => (v >= 1000 ? `${v / 1000} s` : `${Math.round(v)} ms`)}>
      {LINES.map(({ key, color }) => {
        const pts = series.map((b, i) => (b.latencyCount ? `${(L + (i + 0.5) * bw).toFixed(1)},${(T + ih - Math.min(1, b[key] / yMax) * ih).toFixed(1)}` : null));
        // a gap in the data breaks the line: split into runs
        const runs: string[][] = []; let cur: string[] = [];
        pts.forEach((p) => { if (p) cur.push(p); else if (cur.length) { runs.push(cur); cur = []; } });
        if (cur.length) runs.push(cur);
        return runs.map((r, i) => <polyline key={`${key}${i}`} points={r.join(' ')} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" />);
      })}
    </Frame>
  );
}

export function Legend({ kind }: { kind: 'volume' | 'latency' }) {
  return kind === 'volume' ? (
    <div className="legend">
      {CLASSES.map((c) => (<span key={c}><i style={{ background: `var(--${c})` }} />{CLASS_LABEL[c]}</span>))}
      <span><i style={{ background: STRIP_COLOR.partial }} />partial coverage</span>
      <span><i style={{ background: STRIP_COLOR.no_data }} />no data</span>
    </div>
  ) : (
    <div className="legend">{LINES.map((l) => (<span key={l.key}><i style={{ background: l.color }} />{l.label}</span>))}</div>
  );
}
