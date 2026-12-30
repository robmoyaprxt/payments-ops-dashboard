'use client';
import { vendorName } from '../src/names.ts';
import {
  chips,
  FAMILIES,
  MIN_LATENCIES,
  MTIS,
  OUTCOME_CLASSES,
  OUTCOME_CODES,
  RANGES,
  RANGE_LABEL,
  TENANTS,
  VENDORS,
  type Filters,
} from '../src/filters.ts';

// The filters (R-VIEW-02) and, under them, one removable chip for each filter that is on. Any change loads the page again with the filters.
export function FilterBar({
  filters,
  platform,
  busy,
  onChange,
}: {
  filters: Filters;
  platform: boolean;
  busy: boolean;
  onChange: (next: Filters) => void;
}) {
  const set = (patch: Partial<Filters>) => onChange({ ...filters, ...patch, from: undefined, to: undefined }); // a changed filter drops the list's time window
  const select = (
    label: string,
    value: string | undefined,
    options: [string, string][],
    apply: (v: string | undefined) => void,
    any = 'Any',
  ) => (
    <label className="f">
      {label}
      <select value={value ?? ''} onChange={(e) => apply(e.target.value || undefined)} aria-label={label}>
        <option value="">{any}</option>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
  const list = chips(filters);
  return (
    <section className="filters" aria-label="Filters">
      <div className="filter-row">
        {platform &&
          select(
            'Tenant',
            filters.tenant,
            TENANTS.map((t) => [t, t]),
            (v) => set({ tenant: v }),
            'All',
          )}
        {select(
          'Vendor',
          filters.vendor,
          VENDORS.map((v) => [v, vendorName(v)]),
          (v) => set({ vendor: v }),
          'All',
        )}
        {select(
          'Message type',
          filters.mti,
          MTIS.map(([v, l]) => [v, `${v} ${l}`]),
          (v) => set({ mti: v }),
        )}
        {select(
          'Family',
          filters.family,
          FAMILIES.map((v) => [v, v]),
          (v) => set({ family: v }),
        )}
        {select(
          'Outcome',
          filters.outcomeClass,
          OUTCOME_CLASSES.map((v) => [v, v.replace('_', ' ')]),
          (v) => set({ outcomeClass: v }),
        )}
        {select(
          'Response code',
          filters.outcomeCode,
          OUTCOME_CODES.map((v) => [v, v]),
          (v) => set({ outcomeCode: v }),
        )}
        {select(
          'Min latency',
          filters.minLatency === undefined ? undefined : String(filters.minLatency),
          MIN_LATENCIES.map((v) => [String(v), `${v} ms`]),
          (v) => set({ minLatency: v === undefined ? undefined : Number(v) }),
        )}
        <label className="f">
          Time range
          <select
            value={filters.range}
            onChange={(e) => set({ range: e.target.value as Filters['range'] })}
            aria-label="Time range"
          >
            {RANGES.map((r) => (
              <option key={r} value={r}>
                {RANGE_LABEL[r]}
              </option>
            ))}
          </select>
        </label>
        {busy && <span className="hint">Updating…</span>}
      </div>
      {list.length > 0 && (
        <div className="chips" aria-label="Active filters">
          {list.map((c) => (
            <span key={c.id} className="chip">
              {c.label}
              <button
                aria-label={`Remove filter: ${c.label}`}
                title="Remove this filter"
                onClick={() => onChange({ ...filters, ...c.remove })}
              >
                ×
              </button>
            </span>
          ))}
          <button className="link" onClick={() => onChange({ range: '24h' })}>
            Clear all
          </button>
        </div>
      )}
    </section>
  );
}
