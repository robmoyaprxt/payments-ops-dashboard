# Phase 2 measurements

Question: can PostgreSQL serve the full dashboard page (about 6 queries) over 24 hours and 3 million rows within
1 s at p95, and polls of the last 5 minutes within 250 ms? (R-VIEW-07, R-LOAD-04, A-07, Q-02.) Results and conclusions are
in `docs/measurements.md`; the delta-polling round after the third review is its section 13.

`soak`, `deltacheck`, `partcheck`, `page`, `serial` and `plans` write to the database (inserted rows, health events), so they refuse to run unless
`BENCH_DB_PORT` is set (`55432` is the benchmark database, `55433` with `BENCH_ENV_FILE=../.env` the product stack). `checks`, `rollupcheck`
and `accuracy` only read and default to the benchmark database.

Needs Docker and Node 24 or later (TypeScript runs directly). The database is local, throwaway and synthetic.

```
./setup.sh          # starts PostgreSQL 17, applies ../db/schema, creates .env with random passwords (not committed)
./seed.sh           # 3 M synthetic events over the last 24 hours, rerunnable (about 50 s)
npm install
psql ... < ../db/seed/backfill_rollup.sql   # builds the rollups from the seeded events (setup.sh creates the empty tables)
npm run checks      # row-level security and correctness checks, as the API role
npm run page -- --variant exact      # same views, events only with exact percentiles (phase 2 comparison)
npm run page:rollup                  # first load (24 h) and poll (5 min) for 9 views, reading the rollups (db/schema/004_rollup.sql)
npm run accuracy    # exact percentiles against the histogram
npm run plans -- --variant exact     # EXPLAIN (ANALYZE, BUFFERS) for every query, saved in results/plans
npm run soak:rollup                  # 10 mixed views: polls of 5 min every 2 s, background reloads every 60 s, 150 rows/s
npm run soak:tenants                 # same with 50 tenant viewers
npm run rollupcheck                  # the three rollups and their breakdowns against the events
npm run deltacheck                   # polls plus reloads equal a full load; coverage for 5 min equals 24 h; 20-minute gap
npm run partcheck                    # partition upkeep as the ingest role: allowlist, 24 h guard, time zones, lock timeout
```

- `../db/seed/seed.sql`: the data generator (also used by the product stack). Day/night curve, 4 busy tenants and 46 small ones at 15:2, one vendor per tenant.
- `src/queries.ts`: the page queries and the API response, for a full load or a poll. `src/client.ts`: what the console holds and how polls and reloads merge. `src/db.ts`: pools and the per-request scope. `src/checks3.ts`: `deltacheck` and `partcheck`.
- The schema is in `../db/schema` and is meant to be reused by the prototype.
- Re-seed before a run if the seed is older than about 20 minutes, so the window still holds a full 24 hours.
  Each result file records the seed age and the rows inside the window.
- Raw results go to `results/` (JSON) and `results/plans/` (query plans).

Other scripts: `run-batch3.sh` to `run-batch6.sh` are the orchestrated runs behind `docs/measurements.md` (results in `results/`,
`results/b4/` to `results/b6/`; batch 6 is the wide against split rollup comparison). `sql/rollup_wide_ddl.sql` and
`sql/backfill_rollup_wide.sql` keep the first, wide rollup (`txn_rollup_wide_1m`) for that comparison. Variants: `exact`, `hist`,
`rollup` (wide), `rollup2` (split, adopted). The phase 2 soak results came from the earlier 24-hour polling loop, which `soak` no longer runs. The wide comparison still loads (`sql/backfill_rollup_wide.sql`) into one all-time partition, because the upkeep functions accept only the adopted tables.

