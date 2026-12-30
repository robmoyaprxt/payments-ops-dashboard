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
npm run checks       # row-level security and correctness checks, as the API role (reads only)
npm run rollupcheck  # the three rollups, their breakdowns and histograms against the events (reads only)
npm run page         # first load (24 h) and poll (5 min) for 9 views, 5 warm-up + 30 timed runs each (writes health events)
npm run soak         # 10 mixed views: polls of 5 min every 2 s, background reloads every 60 s, 150 rows/s (writes)
npm run soak:tenants # the same with 50 tenant viewers (writes)
npm run deltacheck   # polls plus reloads equal a full load; coverage for 5 min equals 24 h; 20-minute gap (writes)
npm run partcheck    # partition upkeep as the ingest role: allowlist, 24 h guard, time zones, lock timeout (writes)
```

- `../db/seed/seed.sql`: the data generator (also used by the product stack). Day/night curve, 4 busy tenants and 46 small ones at 15:2, one vendor per tenant.
- The harness runs the product's own code: the page queries (`../api/src/queries.ts`), the per-request scope (`../api/src/scope.ts`), the
  rollup upsert (`../ingest/src/`) and the merge logic (`../console/src/merge.ts`). `src/db.ts` makes the pools (and lifts the API role's 5 s
  statement timeout for measurement, through the connection), `src/checks3.ts` holds `deltacheck` and `partcheck`.
- Phase 4 removed what only the phase 2 experiments used: the `exact`, `hist` and wide-rollup variants, the `accuracy`, `plans` and `serial`
  commands and the `run-batch` scripts. They are in git history up to commit 24007b1.
- The schema is in `../db/schema` and is meant to be reused by the prototype.
- Re-seed before a run if the seed is older than about 20 minutes, so the window still holds a full 24 hours.
  Each result file records the seed age and the rows inside the window.
- Raw results go to `results/` (JSON).

The phase 2 results (`results/`, `results/b4/` to `results/b6/`, `docs/measurements.md`) came from the earlier 24-hour polling loop and the
experiment variants, which the harness no longer runs.

## Write tests against a scratch database

The write commands and `ingest/src/write.test.ts` must not touch the demo data or the benchmark database. They run against a scratch
database in the product's PostgreSQL server (about 1 minute to create):

```
set -a; . ../.env; set +a
P() { docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }   # from the repository root
P -d ops -c "DROP DATABASE IF EXISTS ops_scratch" -c "CREATE DATABASE ops_scratch"
P -d ops_scratch -v owner_pw="$OWNER_PW" -v writer_pw="$WRITER_PW" -v api_pw="$API_PW" < db/schema/000_roles.sql
for f in 001_tables 002_rls_and_views 003_partitions 004_rollup; do P -d ops_scratch < db/schema/$f.sql; done
P -d ops_scratch -v total_rows=100000 -v seed=0.42 < db/seed/seed.sql
P -d ops_scratch < db/seed/backfill_rollup.sql
# then
BENCH_ENV_FILE=../.env BENCH_DB_PORT=55433 BENCH_DB_NAME=ops_scratch node src/cli.ts deltacheck     # also partcheck, page, soak
SCRATCH_DB=ops_scratch npm test                                                                    # from the repository root
```
