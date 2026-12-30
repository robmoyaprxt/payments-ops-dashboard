#!/usr/bin/env bash
# Head to head on the same seed, with the event_time index (approved), 4 CPUs:
# wide rollup as first designed (rollup) against the split design (rollup2), page and 10 views.
set -uo pipefail
cd "$(dirname "$0")"
D="docker exec -i ops-bench-db psql -U postgres -d ops -v ON_ERROR_STOP=1 -q"
R=results/b6; mkdir -p $R
$D -c "DROP TABLE IF EXISTS ops_metrics.txn_rollup_1m, ops_metrics.txn_rollup_lat_1m, ops_metrics.txn_rollup_wide_1m CASCADE; DROP TABLE IF EXISTS bench.rollup_lat" > $R/drop.log 2>&1
$D < ../db/schema/001_tables.sql > $R/schema.log 2>&1
$D < ../db/schema/002_rls_and_views.sql >> $R/schema.log 2>&1
./seed.sh > $R/seed.log 2>&1
$D < ../db/schema/004_rollup.sql >> $R/schema.log 2>&1
$D < sql/rollup_wide_ddl.sql >> $R/schema.log 2>&1
$D < ../db/seed/backfill_rollup.sql > $R/build-split.log 2>&1
$D < sql/backfill_rollup_wide.sql > $R/build-wide.log 2>&1
$D -c "VACUUM (ANALYZE) ops_metrics.txn_event" >> $R/schema.log 2>&1
node src/cli.ts checks > $R/checks.log 2>&1
node src/cli.ts rollupcheck --variant rollup2 > $R/rollupcheck-split.log 2>&1
node src/cli.ts rollupcheck --variant rollup > $R/rollupcheck-wide.log 2>&1
node src/cli.ts page --variant rollup2 > $R/page-split.log 2>&1
node src/cli.ts page --variant rollup > $R/page-wide.log 2>&1
node src/cli.ts soak --variant rollup2 --views 10 > $R/soak-split.log 2>&1
node src/cli.ts soak --variant rollup --views 10 > $R/soak-wide.log 2>&1
node src/cli.ts plans --variant rollup2 > $R/plans-split.log 2>&1
echo done > $R/done.flag
