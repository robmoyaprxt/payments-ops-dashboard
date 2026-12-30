#!/usr/bin/env bash
# Starts the measurement database and applies the schema in db/schema. Safe to rerun.
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -f .env ]; then
  umask 077
  {
    echo "PG_ADMIN_PW=$(openssl rand -hex 16)"
    echo "OWNER_PW=$(openssl rand -hex 16)"
    echo "WRITER_PW=$(openssl rand -hex 16)"
    echo "API_PW=$(openssl rand -hex 16)"
    echo "DB_CPUS=4"
    echo "DB_MEM=6g"
  } > .env
fi
set -a; . ./.env; set +a
docker compose up -d
until docker exec ops-bench-db pg_isready -U postgres -d ops >/dev/null 2>&1; do sleep 1; done
psqlc() { docker exec -i ops-bench-db psql -U postgres -d ops -v ON_ERROR_STOP=1 -q "$@"; }
psqlc -v owner_pw="$OWNER_PW" -v writer_pw="$WRITER_PW" -v api_pw="$API_PW" < ../db/schema/000_roles.sql
for f in 001_tables 002_rls_and_views 003_partitions 004_rollup; do psqlc < ../db/schema/$f.sql; done
psqlc -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements" >/dev/null
echo "ready: $(psqlc -At -c 'show server_version')"
