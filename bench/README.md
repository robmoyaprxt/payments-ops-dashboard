# Phase 2 measurements

Question: can PostgreSQL serve the full dashboard page (about 5 queries) over 24 hours and 3 million rows within
1 s at p95? (R-VIEW-07, A-07, Q-02.) Results and conclusions are in `docs/measurements.md`.

Needs Docker and Node 24 or later (TypeScript runs directly). The database is local, throwaway and synthetic.

```
./setup.sh          # starts PostgreSQL 17, applies ../db/schema, creates .env with random passwords (not committed)
./seed.sh           # 3 M synthetic events over the last 24 hours, rerunnable (about 50 s)
npm install
psql ... < sql/backfill_rollup.sql   # builds the rollups from the seeded events (setup.sh creates the empty tables)
npm run checks      # row-level security and correctness checks, as the API role
npm run page -- --variant exact      # full page, 4 views, 10 warm-up + 30 timed runs each, events only
npm run page -- --variant hist       # same, with the width_bucket latency histogram
npm run page:rollup                  # same, reading the split rollups (db/schema/004_rollup.sql)
npm run accuracy    # exact percentiles against the histogram
npm run plans -- --variant exact     # EXPLAIN (ANALYZE, BUFFERS) for every query, saved in results/plans
npm run soak -- --views 10           # 10 views polling every 2 s for 60 s while inserting 150 rows/s (events only)
npm run soak:rollup                  # same with the split rollups, updated by the writer in the same statement
npm run rollupcheck                  # rollup counts and histograms against the events
```

- `sql/seed.sql`: the data generator. Day/night curve, 4 busy tenants and 46 small ones at 15:2, one vendor per tenant.
- `src/queries.ts`: the page queries, as the API would send them. `src/db.ts`: pools and the per-request scope.
- The schema is in `../db/schema` and is meant to be reused by the prototype.
- Re-seed before a run if the seed is older than about 20 minutes, so the window still holds a full 24 hours.
  Each result file records the seed age and the rows inside the window.
- Raw results go to `results/` (JSON) and `results/plans/` (query plans).

Other scripts: `run-batch3.sh` to `run-batch6.sh` are the orchestrated runs behind `docs/measurements.md` (results in `results/`,
`results/b4/` to `results/b6/`; batch 6 is the wide against split rollup comparison). `sql/rollup_wide_ddl.sql` and
`sql/backfill_rollup_wide.sql` keep the first, wide rollup (`txn_rollup_wide_1m`) for that comparison. Variants: `exact`, `hist`,
`rollup` (wide), `rollup2` (split, adopted).

