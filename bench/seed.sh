#!/usr/bin/env bash
# Reseeds the measurement database. Usage: ./seed.sh [total_rows] [seed]
set -euo pipefail
cd "$(dirname "$0")"
TOTAL=${1:-3000000}; SEED=${2:-0.42}
docker exec -i ops-bench-db psql -U postgres -d ops -v ON_ERROR_STOP=1 -q -v total_rows="$TOTAL" -v seed="$SEED" < ../db/seed/seed.sql
