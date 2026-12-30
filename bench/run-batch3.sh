#!/usr/bin/env bash
# Reseed, 10-view test on events only, build the rollup, check it, then repeat the page and 10-view tests with it.
set -uo pipefail
cd "$(dirname "$0")"
D="docker exec -i ops-bench-db psql -U postgres -d ops -v ON_ERROR_STOP=1 -q"
./seed.sh > results/seed3.log 2>&1
node src/cli.ts soak --variant exact --views 10 > results/soak-exact-10.log 2>&1
$D < ../db/schema/004_rollup.sql > results/rollup-build.log 2>&1
$D < ../db/seed/backfill_rollup.sql >> results/rollup-build.log 2>&1
node src/cli.ts rollupcheck > results/rollupcheck.log 2>&1
node src/cli.ts page --variant rollup > results/page-rollup.log 2>&1
node src/cli.ts soak --variant rollup --views 10 > results/soak-rollup-10.log 2>&1
echo done > results/batch3-done.flag
