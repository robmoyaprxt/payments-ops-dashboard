#!/usr/bin/env bash
# After the row-level security fix: reseed, rebuild the rollup, re-check, re-measure; then the experiments
# (event_time index for the transaction list, and 8 CPUs instead of 4 as a sensitivity run).
set -uo pipefail
cd "$(dirname "$0")"
D="docker exec -i ops-bench-db psql -U postgres -d ops -v ON_ERROR_STOP=1 -q"
R=results/b4; mkdir -p $R
ready() { until docker exec ops-bench-db pg_isready -U postgres -d ops >/dev/null 2>&1; do sleep 1; done; }
$D < ../db/schema/002_rls_and_views.sql > $R/schema.log 2>&1
./seed.sh > $R/seed.log 2>&1
$D < ../db/schema/004_rollup.sql >> $R/schema.log 2>&1
$D < ../db/seed/backfill_rollup.sql > $R/rollup-build.log 2>&1
node src/cli.ts checks > $R/checks.log 2>&1
node src/cli.ts rollupcheck > $R/rollupcheck.log 2>&1
node src/cli.ts page --variant rollup > $R/A-page-rollup-4cpu.log 2>&1
node src/cli.ts soak --variant rollup --views 10 > $R/A-soak-rollup-4cpu.log 2>&1
node src/cli.ts soak --variant exact --views 10 > $R/A-soak-exact-4cpu.log 2>&1
node src/cli.ts page --variant exact > $R/A-page-exact-4cpu.log 2>&1
# experiment 1: index for the transaction list
$D < sql/experiment_event_time_index.sql > $R/index.log 2>&1
$D -c "VACUUM (ANALYZE) ops_metrics.txn_event" >> $R/index.log 2>&1
node src/cli.ts page --variant rollup > $R/B-page-rollup-4cpu-index.log 2>&1
node src/cli.ts soak --variant rollup --views 10 > $R/B-soak-rollup-4cpu-index.log 2>&1
node src/cli.ts soak --variant exact --views 10 > $R/B-soak-exact-4cpu-index.log 2>&1
# experiment 2: 8 CPUs, with the index
DB_CPUS=8 DB_WORKERS=16 docker compose up -d > $R/cpu8.log 2>&1; ready; sleep 5
node src/cli.ts page --variant rollup > $R/C-page-rollup-8cpu-index.log 2>&1
node src/cli.ts soak --variant rollup --views 10 > $R/C-soak-rollup-8cpu-index.log 2>&1
DB_CPUS=4 DB_WORKERS=8 docker compose up -d >> $R/cpu8.log 2>&1; ready
echo done > $R/done.flag
