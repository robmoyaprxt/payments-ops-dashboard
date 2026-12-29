# Design: payments operations dashboard

Status: draft 2, after critical review. Decisions cite requirement IDs from `requirements.md`. Each decision states the
trigger that would make us revisit it.

## 1. How the pieces work together (happy path)

An EFT vendor sends an ISO 8583 authorization request to the connector over its persistent TCP connection. The
platform routes it to the owning tenant by BIN, makes the decision, and the connector returns the response to the
vendor, typically in under 500 ms. Only after the response has been sent does the capture module copy a fixed
allowlist of fields (event id, event time, tenant, vendor, message type, family, outcome code and class, amount,
latency) into a bounded in-memory buffer. It never copies card data or the BIN, and it does no serialization or
network work on the authorization path, so authorization never waits on metrics. A background producer serializes
buffered events in batches and sends them to the `txn-metrics` Kafka topic, keyed by tenant. A consumer inside an
existing service reads them in batches of about one second and writes each batch to Aurora PostgreSQL in one
transaction. The event table is partitioned by hour. A unique key on event id and event time ignores any replayed
event, and counts are updated only for rows actually inserted. Heartbeats do not count as transactions; they update
each vendor's connection status. When a user opens the console page, the browser polls the query API every 2
seconds. The API takes the tenant from the user's session, applies the filters, and reads from the Aurora reader.
Row-level security enforces the tenant scope a second time, and a 1-second cache in each API instance absorbs
repeated requests for the same view. The page draws volume, approval rate, failures and p50/p95/p99 latency from
authorization and financial requests, shows reversals and advices separately, and always shows the data age, the
dropped-event count and each vendor's connection status. A click on any chart drills down to the individual
transactions. Older hourly partitions are dropped to keep 24 hours, and low-cardinality metrics go to OpenTelemetry
for Grafana trends beyond that window. When an instance is stopped for a deploy, capture flushes its buffer first.

(R-AUTH-01 to R-AUTH-03, R-DATA-01 to R-DATA-03, R-DATA-10, R-VIEW-01 to R-VIEW-08, R-SEC-01, R-SEC-02, R-OPS-07,
R-OPS-08, R-OPS-10, R-LOAD-03)

## 1a. Architecture diagram

```mermaid
flowchart LR
    V["EFT vendors (5)<br/>ISO 8583 over TCP"]
    subgraph CONN["Connector, existing service on EKS"]
        AUTH["Authorization path<br/>decision under 500 ms"]
        CAP["Capture module<br/>allowlist, bounded buffer,<br/>drop and count when full"]
    end
    K[("Kafka (MSK)<br/>topic txn-metrics<br/>6 partitions, key tenant")]
    ING["Ingest consumer<br/>existing service, 2+ replicas<br/>de-duplicate, partition upkeep"]
    W[("Aurora PostgreSQL writer<br/>hourly partitions, 24 h")]
    R[("Aurora reader")]
    API["Query API<br/>tenant from session,<br/>row-level security, 1 s cache"]
    UI["Console page, Next.js<br/>polls every 2 s"]
    OT["OpenTelemetry collector"]
    G["Grafana<br/>trends beyond 24 h"]

    V -- request --> AUTH
    AUTH -- response --> V
    AUTH -. after response .-> CAP
    CAP -- async batches --> K
    K --> ING
    ING -- batch insert --> W
    W -. replication .-> R
    R --> API
    API --> UI
    CAP -. low-cardinality metrics .-> OT
    ING -. pipeline health .-> OT
    OT --> G
```

Solid lines carry transaction events. Dotted lines are asynchronous or metrics-only. Nothing to the right of the
capture module can slow or block the authorization path (R-AUTH-02).

## 2. Decisions

### D-01 Build the 24-hour view in the console; use Grafana for long-term trends (closes Q-04)

**Question.** The platform already runs Grafana. Why not embed Grafana dashboards in the console?

**Decision.** Build one Next.js page in the existing console for the rolling 24 hours. Use the existing OpenTelemetry
to Grafana path for anything beyond 24 hours (R-OPS-05).

| Criterion | Embedded Grafana | Page in the console |
|---|---|---|
| Tenant isolation (R-SEC-01, R-SEC-02) | Grafana connects to the database with one service credential that can read every tenant. A tenant filter as a dashboard variable can be changed by the viewer. Grafana can isolate tenants with one organization per tenant (about 50) and a data source per organization, provisioned automatically, with JWT login from the console. That works, but it is about 50 organizations to operate and keep in step with the console's tenants and roles | Tenant comes from the console session, enforced again by row-level security |
| Drill-down to one transaction (R-VIEW-03) | Possible with table panels and data links, but each step is a dashboard configuration, and cross-filtering is limited | Click-through is application code and can pass filters directly |
| Console experience | Separate look, separate login path, embedding needs extra auth configuration | Same login, roles and design as the rest of the console |
| Refresh (R-VIEW-01) | The minimum refresh interval defaults to 5 s (A-13), and an administrator can lower it. Minor: the 5 s target is our own (A-06) | Controlled by the page |
| Who can query transaction data | Grafana's service credential and every Grafana administrator can read all tenants' transactions. The data does not leave the platform, so R-SEC-05 is not at stake, but the set of people and systems with access grows | Only the query API reads transaction data, always with a tenant or platform scope |
| Effort | Fast for charts. The per-tenant organizations, JWT login and drill-down configuration take back much of the saving | More code, one component to own |

**Main reasons.** Drill-down to single transactions and the console experience. Isolation in Grafana is possible,
but operating about 50 organizations is a real cost.

**Hybrid considered.** The console page for tenant users, and Grafana for platform operators, who are one
trusted audience and need no tenant isolation. Not chosen, because the brief asks for the dashboard inside the
console for both audiences, and two tools would mean two definitions of every figure. It remains a reasonable
step if platform operators prefer Grafana.

**Where Grafana wins.** Long-term trends, alerting and the platform-wide view for platform operators. We use it there.

**Revisit when.** Only the platform operators need the view (no tenant audience), or the console cannot host a custom page.

**Assumed (A-13).** The existing Grafana is self-hosted with default settings, and only low-cardinality metrics go
to it. We do not know how it authenticates users, and the design does not depend on that. A hosted Grafana would not
change the decision, because no transaction data is sent there.

### D-02 Kafka partition key is the tenant id (closes Q-03)

**Question.** What key spreads events across partitions of `txn-metrics`, given one tenant can send about 15 TPS (A-10)?

**Facts.**
- Total peak is 150 TPS. A single Kafka partition handles far more than that, so throughput does not drive the choice.
- Events are independent facts with unique ids. The store ignores duplicates (R-DATA-03). Nothing in this design needs
  global ordering.
- The key does not give strict per-tenant order. One tenant's events come from several connector instances, and Kafka
  orders messages only per producer within a partition.
- What the key does give is locality: all of a tenant's events go to one partition, so one consumer replica handles
  them. If rollups are added (Q-02), each rollup row then has a single writer, which avoids row-lock contention between
  replicas. A future per-tenant consumer, such as alerting (R-ARCH-02), also benefits.

| Option | Balance | Locality | Verdict |
|---|---|---|---|
| Tenant id | Uneven but mild: the 15 TPS tenant is about 10% of traffic | One partition per tenant | **Chosen** |
| No key (producer spreads events) | Even, and the best batching | None | Fallback if skew appears, or if rollups are not used |
| Event id | Even | None | No advantage over no key |
| Tenant + vendor | Same as tenant while there is one vendor per tenant | Per pair | Equal today. Not needed until R-DATA-09 is used |

**Decision.** The key is chosen in this order:
1. Tenant id, when the event has one.
2. Otherwise the vendor id. This covers heartbeats and unroutable BINs, which arrive on a vendor connection but have
   no tenant (R-DATA-06).
3. Otherwise no key, and the producer spreads these events across partitions. This covers anything that fails before
   the source is known. Order does not matter for them.

In the store, a missing tenant is NULL and a missing vendor is the value `unknown`. Row-level security hides NULL-tenant
rows from tenant users, and only platform operators see them. These events are rare (heartbeats are a handful a
minute per connection, an assumption to check).

**Partitions: start with 6.** Peak load needs 1 (150 TPS). The count is set by consumer parallelism and headroom:
- A consumer group runs at most one active consumer per partition, so partitions must be at least the number of
  replicas. We want 2 or more replicas across 3 zones (R-OPS-04), so at least 3.
- Doubling gives room to scale the consumer to 6 replicas without changing the topic.
- Changing the partition count later moves tenants to different partitions. During the change, two replicas can
  briefly write the same tenant's rollup rows. This is safe but loses the single-writer benefit for a while, so it is
  better to start with some headroom.
- More partitions cost the brokers file handles and replication work. At this volume 6 is cheap, and 50 would be waste.

**Cost.** Partition count is not a cost driver (AWS MSK pricing and broker guidance, checked 2026-12-29):
- Provisioned MSK charges for broker hours and storage, not per partition. The recommended maximum is 300 partitions
  including replicas on the smallest broker and 1,000 on `m5.large`. Six partitions with three copies each is 18
  replicas over 3 brokers, 6 per broker.
- MSK Serverless charges $0.0015 per partition-hour: about $6.57 a month for 6 partitions, $3.29 for 3, and $55 for 50.
  Cluster and data charges are far larger.
- Data volume is small: 2 to 3 million events a day is roughly 1 GB a day.

Choosing 3 instead of 6 would save at most a few dollars a month. The cost argument therefore does not change the
decision.

This is a judgment, and 3 would also work. The real count depends on the cluster setup we do not know (A-12).

**Check in the prototype.** Run the hot tenant at 15 TPS with the others at about 2 TPS (R-LOAD-01) and report lag per
partition.

**Revisit when.** One partition's consumer lags while others are idle, or the phase 2 measurement shows rollups are
not needed. Then switch to no key, which gives up locality.

### D-03 The console polls every 2 seconds. No push channel (closes Q-01)

**Question.** How does the page get new data: repeated requests (polling) or a channel the server pushes on?

**Delay.** R-VIEW-01 sets 5 s at p95. From A-06, with queries taking up to 1 s, the waits for the consumer batch
(0-1 s), the poll (0-2 s) and the cache age (0-1 s) are random and rarely all at their maximum. A simulation of the
budget gives:

| Poll interval | Median | p95 | Worst case |
|---|---|---|---|
| 2 s | about 3.3 s | about 4.5 s | about 5.3 s |
| 3 s | about 3.8 s | about 5.3 s | about 6.3 s |

A 2 s poll meets the target with about 0.5 s of margin. A 3 s poll would miss it once queries take 1 s. The cache
window counts, because a cached answer can be up to 1 s old. The stated worst case is about 6 s, allowing for reader
lag and network time.

| Criterion | Polling every 2 s | Server-sent events | WebSockets | Long polling |
|---|---|---|---|---|
| Instance restarts (R-OPS-03) | Stateless. The next request goes to any instance | Every restart drops its streams, and viewers reconnect together | Same as server-sent events | Open requests are cut, the client retries |
| Load balancer and session | Normal requests | Idle timeouts need keep-alive messages. A session that expires mid-stream needs handling | Needs upgrade support and keep-alive. Same session issue | Requests held open up to a timeout |
| Tenant scope (R-SEC-01) | Checked on every request | Checked at connect, and again when the session or filters change | Same as server-sent events | Checked on every request |
| Query load (R-LOAD-03) | One answer per distinct view per instance per second, through the cache | Server must compute updates per distinct view anyway | Same | Same as polling, plus held connections |
| Typical delay | About 3 s | About 1.5 s | About 1.5 s | About 1.5 s |
| Code | A timer and a fetch | Streaming handler, reconnect and backfill | Two-way protocol, reconnect and backfill. Two-way is not needed | Hold-and-release logic on the server |

**Polling, pros and cons**
- Pros: stateless, so any instance can answer and restarts are harmless. Plain requests work with the existing load
  balancer, session handling and the tenant check on every call. Identical requests share a cache entry. The code is
  a timer and a fetch.
- Cons: the delay is about 1.5 s longer than a push channel. Polls repeat work even when little has changed. The page
  cannot react faster than the interval.

**Server-sent events, pros and cons**
- Pros: new data reaches the page about 1.5 s sooner. No requests are wasted when nothing happens. The server decides
  when to send, for example only after a batch commits.
- Cons: every deploy or restart drops its streams and viewers reconnect together. Keep-alive messages are needed for
  load balancer idle timeouts. A session that expires mid-stream and a change of filters need explicit handling.
  Reconnects need a backfill of what was missed. The code and the tests are larger, and the gain is not needed for
  the 5 s target.

**WebSockets.** The same trade-offs as server-sent events, plus a two-way protocol this view does not need, since the
browser only sends filter changes, which are ordinary requests.

**Hybrid considered.** A push channel that only says "new data is ready", after which the page fetches as it would
when polling. It cuts wasted polls but keeps every streaming cost. Worth it only if polling load becomes a problem.

**Decision.** Poll every 2 s with 10% random jitter so viewers do not synchronize. Pause polling while the tab is
hidden. Each response carries an "as of" time, which drives the data-age display (R-VIEW-06). Each API instance
keeps a 1 s cache keyed by tenant scope and filters (R-LOAD-03).

**Revisit when.** The delay target drops below about 2 s, or polling load on the database exceeds what the cache can
absorb (see section 4). The change would be local to the console and the API (R-ARCH-01), because capture and ingest
do not change.

### D-04 The ingest service manages hourly partitions itself. pg_partman only if the cluster already runs it (closes Q-05)

**Question.** The event table is partitioned by hour and keeps 24 hours (R-OPS-07, R-OPS-08). Who creates the next
partitions and drops the old ones?

**What we checked (2026-12-29).**
- pg_partman is actively maintained: release 5.5.1 is current, and 5.5.0 fixed several security issues in the
  background worker and helper functions (project release notes).
- Aurora PostgreSQL supports pg_partman. AWS documents scheduling its maintenance with pg_cron, which must be added to
  `shared_preload_libraries` in the cluster parameter group. That change needs an instance restart, and creating the
  extension needs `rds_superuser` (AWS Aurora user guide).
- We could not confirm which pg_partman version the platform's Aurora engine version ships. Older versions lack the
  5.5 security fixes.

| Criterion | pg_partman + pg_cron | Maintenance in the ingest service |
|---|---|---|
| Change to the shared Aurora cluster | Parameter group change and a restart of a cluster the product depends on, plus superuser-level setup | None beyond the schema and a role that can create and drop partitions in it |
| Code to own | None, configuration only | About 40 lines: create partitions ahead, drop those older than the window |
| Maturity | Proven across many installations | Simple, but ours to test |
| Prototype (plain PostgreSQL container) | Needs a custom image with both extensions | Works on the stock image |
| Visibility | Inside the database. Failures appear in database logs | Same service, logs and metrics as the rest of ingest (R-OPS-06) |

**Decision.** The ingest service runs partition maintenance every 10 minutes:
- It creates partitions 6 hours ahead, so a few missed runs do not matter.
- It drops partitions whose whole hour is older than 24 hours. That keeps about 25 partitions, so a full rolling
  24-hour window is always present.
- Only one replica runs it at a time, guarded by a PostgreSQL advisory lock, so 2 or more replicas are safe (R-OPS-04).
- No default partition. A default partition would catch stray rows but slows every new partition creation, because
  PostgreSQL must check it. An event with a timestamp outside the created range is counted and dropped instead.

**Failure.** If maintenance stops, inserts fail once the 6 hours of premade partitions run out. The consumer stops
committing, Kafka keeps the events, and authorization is unaffected (R-AUTH-02). An alert fires when fewer than 3
future partitions exist, well before that point.

**Why not pg_partman by default.** The principle is to reuse maintained libraries, and pg_partman is the obvious
candidate. Its cost here is the change to a shared production cluster, not the library itself. For one table with
hourly partitions, the hand-written job is small enough that the cluster change is the larger risk.

**Revisit when.** The platform already runs pg_partman and pg_cron on this cluster (then use them, the cluster cost is
already paid), or more partitioned tables are added (the hand-written job stops being small).

## 3. Alternatives considered (whole approach)

The chosen approach: events go through Kafka into hourly partitions in Aurora PostgreSQL, a small rollup table may be
added if needed (Q-02), and the console queries through a tenant-scoped API.

| Alternative | How it would work | Why it is not the first choice | When it would win |
|---|---|---|---|
| Redis/Valkey time buckets | Capture or ingest increments counters and latency histograms per minute and per dimension in the existing cluster | Dimensions must be chosen up front, so a new filter combination needs new counters. No drill-down to a single transaction. Shares memory with the platform's other state (the brief says the cluster is "already used for other shared state") | Sub-second refresh on a few fixed views |
| Connector writes directly to PostgreSQL | Capture inserts batches into Aurora, no Kafka | Simpler, one fewer hop. But a database slowdown backs up into the connector's buffer and causes drops, and there is no replay after an ingest bug (R-AUTH-02, R-DATA-03) | If Kafka were not already deployed |
| OpenTelemetry and Grafana only | Connector emits metrics, Grafana shows them | Tenant isolation is weak in shared dashboards, per-transaction labels explode metric cardinality, drill-down is limited, and it sits outside the console. See D-01 | Long-term trends and alerting. Used for that (R-OPS-05) |
| Pre-aggregated rollups only, no events | Ingest keeps only per-minute aggregates | At 150 TPS there are at most 9,000 events a minute. A rollup that keeps every dimension barely compresses that. Rollups with few dimensions lose drill-down and arbitrary filters (R-VIEW-02, R-VIEW-03) | Retention far beyond 24 hours |
| Column store or time-series database (ClickHouse, Druid, TimescaleDB) | Ingest writes to a store built for analytical queries | A new system to run, secure and back up in a platform that is not greenfield (R-OPS-01). TimescaleDB is not offered as an Aurora extension. At 2-3 million rows a day PostgreSQL is enough, to be confirmed by measurement (A-07) | Roughly 10x the volume or much longer retention |
| DynamoDB | Ingest writes items keyed by tenant and time | Not part of the existing platform (R-OPS-01). Each filter combination needs its own index, aggregation and percentiles move into application code, and there is no row-level security (R-VIEW-02, R-DATA-04, R-SEC-02) | Very high write volume with fixed lookups such as one transaction by id |

## 4. Scaling triggers (R-ARCH-04)

Each step is taken only when its signal appears. Thresholds are starting points.

| Signal | Threshold | Step | What stays unchanged |
|---|---|---|---|
| Consumer lag grows | Over 10 s sustained for 5 minutes | Add consumer replicas, up to the 6 partitions (D-02) | Capture, store, UI |
| Lag persists with 6 replicas | Every replica busy | Add partitions. This moves tenants to other partitions, so do it at a quiet hour | Capture code, store, UI |
| One partition lags while others are idle | Hot tenant (A-10) | Stop keying by tenant and let the producer spread events (D-02) | Everything except the producer key |
| Wide 24-hour platform queries are slow | p95 over 1 s (A-07) | Add the rollup table for wide views. Drill-down still reads events (Q-02) | Capture, contract, UI |
| Dashboard reads affect the product | Product query latency or reader CPU rises when the dashboard is in use | Give the dashboard its own Aurora reader through a custom endpoint | Everything except the API connection string |
| Viewers multiply queries | Dashboard queries above about 100 a second (A-08) | Move the cache from each API instance to the existing Redis/Valkey, so all instances share it. Do not lengthen the window, which would break the delay budget (A-06) | Store, ingest |
| Capture drops in normal operation | Dropped count above zero without a Kafka outage | Tune producer batching, then the buffer size (R-AUTH-03) | Everything downstream |
| Volume or retention outgrows PostgreSQL | Roughly 10x the volume (about 1,500 TPS, 25-30 million rows a day) or retention beyond about 7 days | Replace the store behind ingest and the query API with a column store | Contract, capture, Kafka topic, UI (R-ARCH-01) |

## 5. Still to decide

| ID | Question | Depends on |
|---|---|---|
| Q-02 | Rollup grain, and whether rollups are needed | Phase 2 measurement, A-07 |
| - | Kafka client library for Node.js. KafkaJS has had little maintenance recently; Confluent's JavaScript client is the candidate. Verify both | Phase 3 |
| - | Confirm that TimescaleDB is not offered on Aurora before the summary repeats the claim in section 3 | Before the summary |
