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
  # Nothing may write while the tables are rebuilt: stop the simulator, then ingest. Messages still unread on the topic belong to the old
  # history, so move ingest's position to the end of the topic; otherwise it would add them to the new history when it starts.
  # Kafka refuses while it still counts ingest as connected (up to about 45 s after a crash), so retry.
  docker compose stop simulator >/dev/null 2>&1 || true
  docker compose stop ingest >/dev/null 2>&1 || true
  skipped=0
  for _ in $(seq 1 20); do
    out=$(docker compose exec -T kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 \
      --group ops-ingest --topic txn-metrics --reset-offsets --to-latest --execute 2>&1 || true)
    # Success lists the topic's partitions; a refusal does not name the topic.
    if grep -q 'txn-metrics' <<<"$out"; then skipped=1; break; fi
    sleep 3
  done
  if [ "$skipped" = 0 ]; then echo "Could not skip old Kafka messages: $out" >&2; exit 1; fi
  echo "Loading 24 hours of history (about 2 minutes)..."
  psqlc -v total_rows=3000000 -v seed=0.42 < db/seed/seed.sql >/dev/null
  psqlc < db/seed/backfill_rollup.sql >/dev/null
else
  echo "History is $((age / 60)) minutes old: keeping it (use --reseed to rebuild)."
fi
# The simulator's rate matches the end of the seeded history (messages a second over the last 10 minutes before the seed anchor, network
# messages left out), so the charts have no jump where live traffic starts. The load tests set it by hand: SIM_TPS=152 or 750.
rate=$(psqlc -At -c "SELECT greatest(1, round(count(*) / 600.0))::int FROM ops_metrics.txn_event e, bench.meta m WHERE m.k = 'anchor' AND e.message_class <> 'network' AND e.event_time >= m.v::timestamptz - interval '10 minutes' AND e.event_time < m.v::timestamptz")
( umask 077; grep -v '^SIM_TPS=' .env > .env.new || true; echo "SIM_TPS=$rate" >> .env.new; mv .env.new .env )
echo "Live traffic starts at $rate messages a second, the rate at the end of the history."
[ "$SMOKE" = 1 ] && docker compose run --rm smoke
docker compose up -d --build --wait
echo "Up. Console: http://localhost:3100  (services: see docker compose ps)"
