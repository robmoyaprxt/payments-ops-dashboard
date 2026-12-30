#!/usr/bin/env bash
# Starts the product stack: PostgreSQL, Kafka, the topic, the schema, 24 hours of seeded history, then the services.
# Usage: ./start.sh            (reseeds the history only if it is missing or older than 1 hour)
#        ./start.sh --reseed   (always reseed)
#        ./start.sh --smoke    (also run the Kafka smoke test)
# Stop with: docker compose down        (add -v to delete the database volume)
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -f .env ]; then
  umask 077
  { echo "PG_ADMIN_PW=$(openssl rand -hex 16)"; echo "OWNER_PW=$(openssl rand -hex 16)"
    echo "WRITER_PW=$(openssl rand -hex 16)"; echo "API_PW=$(openssl rand -hex 16)"; } > .env
fi
set -a; . ./.env; set +a
RESEED=0; SMOKE=0
for a in "$@"; do case "$a" in --reseed) RESEED=1 ;; --smoke) SMOKE=1 ;; esac; done

docker compose up -d --build --wait postgres kafka
docker compose run --rm kafka-init >/dev/null
psqlc() { docker compose exec -T postgres psql -U postgres -d ops -v ON_ERROR_STOP=1 -q "$@"; }
psqlc -v owner_pw="$OWNER_PW" -v writer_pw="$WRITER_PW" -v api_pw="$API_PW" < db/schema/000_roles.sql
for f in 001_tables 002_rls_and_views 003_partitions 004_rollup; do psqlc < db/schema/$f.sql >/dev/null; done

# History: 24 hours of synthetic events and health events, and the rollups built from them (db/seed). The services start
# after it, so the live rollup updates never mix with the backfill.
age=$(psqlc -At -c "SELECT coalesce(extract(epoch FROM now() - (v)::timestamptz)::int, 999999) FROM bench.meta WHERE k = 'anchor'" 2>/dev/null || echo 999999)
if [ "$RESEED" = 1 ] || [ -z "$age" ] || [ "$age" -gt 3600 ]; then
  echo "Loading 24 hours of history (about 2 minutes)..."
  psqlc -v total_rows=3000000 -v seed=0.42 < db/seed/seed.sql >/dev/null
  psqlc < db/seed/backfill_rollup.sql >/dev/null
else
  echo "History is $((age / 60)) minutes old: keeping it (use --reseed to rebuild)."
fi
[ "$SMOKE" = 1 ] && docker compose run --rm smoke
docker compose up -d --build --wait
echo "Up. Console: http://localhost:3100  (services: see docker compose ps)"
