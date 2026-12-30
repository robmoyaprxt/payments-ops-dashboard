#!/usr/bin/env bash
# Diagnosis: is the 10-view result limited by the connection pool or by the CPU, and what does the 1 s cache change?
set -uo pipefail
cd "$(dirname "$0")"
D="docker exec -i ops-bench-db psql -U postgres -d ops -v ON_ERROR_STOP=1 -q"
R=results/b5
./seed.sh > $R/seed.log 2>&1
$D < ../db/seed/backfill_rollup.sql > $R/rollup-build.log 2>&1
node src/cli.ts rollupcheck > $R/rollupcheck.log 2>&1
node src/cli.ts soak --variant rollup --views 10 --pool 60 > $R/D-pool60.log 2>&1
node src/cli.ts soak --variant rollup --views 10 --viewers 3 --pool 60 > $R/E-30viewers-nocache.log 2>&1
node src/cli.ts soak --variant rollup --views 10 --viewers 3 --pool 60 --cache 1000 > $R/F-30viewers-cache1s.log 2>&1
node src/cli.ts soak --variant rollup --views 10 --pool 60 --cache 1000 > $R/G-10viewers-cache1s.log 2>&1
echo done > $R/done.flag
