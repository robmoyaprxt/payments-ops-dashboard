# Design: payments operations dashboard

Status: draft 6, after three independent reviews (the first is in `docs/design-review.md`) and the phase 2 measurements (`docs/measurements.md`, the third-review round in section 13). Decisions cite requirement IDs from `requirements.md`. Each decision states the
trigger that would make us revisit it. The pipeline was built and tested after sections 1 to 7 were written: where they say something
is untested until phase 5, the results are in `docs/measurements.md` section 14.

## 1. How the pieces work together (happy path)

An EFT vendor sends an ISO 8583 request to the connector over its persistent TCP connection. The platform routes it
to the owning tenant by BIN, makes the decision, and the connector returns the response to the vendor, typically in
under 500 ms. When processing of the message ends, whatever the result and including a timeout with no response, the
capture module copies a fixed allowlist of fields (event id, event time, tenant, vendor, message type, family, outcome
code and class, amount, latency) into a bounded in-memory buffer. It never copies card data or the BIN, and it does no
serialization inside the request (D-05). Every 5 seconds the capture module also emits a health event with its
cumulative captured and dropped counts. A producer loop serializes buffered events in batches and hands them to a
Kafka client that does its network work off the event loop, sending them to the `txn-metrics` topic keyed by tenant.
The ingest consumer runs as its own deployment, never inside the connector process. It reads in batches of about one
second and writes each batch to Aurora PostgreSQL in one transaction. The event table is partitioned by hour. A unique
key on event id and event time ignores any replayed event, and counts are updated only for rows actually inserted.
Heartbeats do not count as transactions; they update each vendor's connection status. Health events tell the console
whether each minute is complete, partial or has no data, so a pipeline failure never shows as a drop in traffic.

When a user opens the console page, the browser loads the full 24 hours once, then every 2 seconds, measured from
the start of each request, asks only for the last 5 minutes and replaces them in what it holds; every 60 seconds it
reloads the full 24 hours in the background (D-03). The API takes the tenant from the user's session, rejects a request naming another tenant,
applies the filters, and reads from the Aurora reader. Views filtered only by tenant or vendor read per-minute rollups that ingest keeps up to date in the same transaction as each insert; views with any other filter, and drill-down, read the events (D-06). Row-level security enforces the tenant scope a second time. A
tenant user sees its own traffic, its own vendor's status, the data age and the minute coverage. A platform
operator also sees all vendors, a tenant ranking, unroutable traffic, drop counts and instance health. The page draws volume,
approval rate, failures and p50/p95/p99 latency from authorization and financial requests, shows reversals and advices
separately, and a click on any chart drills down to the individual transactions. Older hourly partitions are dropped
to keep 24 hours, and low-cardinality metrics go to OpenTelemetry for Grafana trends beyond that window. When an
instance is stopped for a deploy, capture flushes its buffer first.

(R-AUTH-01 to R-AUTH-03, R-DATA-01 to R-DATA-03, R-DATA-10, R-VIEW-01 to R-VIEW-10, R-SEC-01, R-SEC-02, R-OPS-04,
R-OPS-07, R-OPS-08, R-OPS-10, R-OPS-11)

## 1a. Architecture diagram

```mermaid
flowchart LR
    V["EFT vendors (5)<br/>ISO 8583 over TCP"]
    subgraph CONN["Connector, existing service on EKS"]
        AUTH["Authorization path<br/>decision under 500 ms"]
        CAP["Capture module<br/>allowlist, bounded buffer,<br/>health event every 5 s"]
    end
    K[("Kafka (MSK)<br/>topic txn-metrics<br/>6 partitions, key tenant")]
    ING["Ingest consumer<br/>own deployment, 2+ replicas<br/>de-duplicate, partition upkeep"]
    W[("Aurora PostgreSQL writer<br/>hourly partitions, 24 h")]
    R[("Aurora reader")]
    API["Query API<br/>tenant from session,<br/>row-level security"]
    UI["Console page, Next.js<br/>tenant and operator views<br/>polls last 5 min every 2 s,<br/>reloads 24 h every 60 s"]
    OT["OpenTelemetry collector"]
    G["Grafana<br/>trends beyond 24 h"]

    V -- request --> AUTH
    AUTH -- response --> V
    AUTH -. when processing ends .-> CAP
    CAP -- events and health, async batches --> K
    K --> ING
    ING -- batch insert --> W
    W -. replication .-> R
    R --> API
    API -- audit entries --> W
    API --> UI
    CAP -. low-cardinality metrics .-> OT
    ING -. pipeline health .-> OT
    OT --> G
```

Solid lines carry transaction events, health events or queries. Dotted lines are asynchronous or metrics-only.
Nothing to the right of the capture module can slow or block the authorization path (R-AUTH-02); the capture module's
own cost on the event loop is bounded and measured (D-05).

## 2. Decisions

### D-00 Events travel through Kafka and are stored individually in Aurora PostgreSQL for 24 hours

**Question.** How are per-transaction metrics captured, moved, stored and aggregated? The brief leaves this to the
design. This is the central decision; D-01 to D-05 refine it.

**Decision.** Capture in the connector, send through a Kafka topic, and have an ingest consumer store every event as a
row in hourly partitions in Aurora PostgreSQL. Aggregate at query time for filtered views and drill-down, and read
1-minute rollups for wide views (D-06: the Q-02 rule triggered in phase 2). Long-term trends go to OpenTelemetry and Grafana.

**Why Kafka.** Isolation, not throughput; 150 TPS does not need Kafka.
- The authorization path never talks to the database, so a database problem cannot reach it (R-AUTH-02).
- Kafka holds events while the consumer restarts or the database is slow, and allows replay after an ingest bug.
- New consumers (alerting, fraud signals, reporting) read the same topic without touching the connector (R-ARCH-02).
- It is already deployed (R-OPS-01).

**Why individual events in PostgreSQL.**
- 3 million small rows a day is modest. Measured in phase 2: 257 bytes a row, 773 MB for 24 hours including the three
  indexes, 926 MB with the transaction-list index, plus about 100 MB of rollups. The first estimate of 150 bytes a row was low.
- Any combination of filters and drill-down to a single transaction (R-VIEW-02, R-VIEW-03).
- Exact percentiles, or mergeable histograms where exact ones are too slow (R-DATA-04).
- Row-level security for tenant isolation in the database itself (R-SEC-02).
- De-duplication and any rollup update happen in one database transaction (R-DATA-03).
- Already deployed and known to the team (R-OPS-01).

**Costs.**
- About 1 s of added delay from consumer batching (A-06).
- At-least-once delivery, so duplicates arrive and must be ignored (R-DATA-03).
- A consumer deployment to run and monitor (R-OPS-04).
- It shares Aurora with the product, so the dashboard needs its own schema, pool, timeouts and reader (R-OPS-07).
- Wide 24-hour queries need rollups (D-06) and the database CPU limits how many distinct views can be served (section 7).
- Not the right store at roughly 10x the volume or for long retention (section 4).

**Alternatives.** Section 3: Redis/Valkey time buckets, direct writes from the connector, OpenTelemetry and Grafana
only, rollups only, a column store, DynamoDB.

**Revisit when.** A scaling trigger in section 4 fires, or Kafka were not available (then direct writes, with the
weaker isolation that implies).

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

**Question.** What key spreads events across partitions of `txn-metrics`, given the most active tenants send about 15 TPS each (A-10)?

**Facts.**
- Total peak is 150 TPS. A single Kafka partition handles far more than that, so throughput does not drive the choice.
- Events are independent facts with unique ids. The store ignores duplicates (R-DATA-03). Nothing in this design needs
  global ordering.
- The key does not give strict per-tenant order. One tenant's events come from several connector instances, and Kafka
  orders messages only per producer within a partition.
- What the key does give is locality: all of a tenant's events go to one partition, so one consumer replica handles
  them. For the rollups (D-06), each rollup row then has a single writer, which avoids row-lock contention between
  replicas. A future per-tenant consumer, such as alerting (R-ARCH-02), also benefits.

| Option | Balance | Locality | Verdict |
|---|---|---|---|
| Tenant id | Uneven but mild. 4 tenants at 15 TPS carry about 40% of traffic, and two of them can hash to the same partition, giving that partition 30 TPS or more against about 25 on average. Trivial for Kafka either way | One partition per tenant | **Chosen** |
| No key (producer spreads events) | Even, and the best batching | None | Fallback if skew appears, or if the rollups' single-writer benefit is not needed |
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

**Check in the prototype.** Run 4 tenants at 15 TPS and 46 at 2 TPS (R-LOAD-01) and report lag per partition.

**Revisit when.** One partition's consumer lags while others are idle, or rollup row contention between replicas is
not a problem. Then switch to no key, which gives up locality.

### D-03 The console polls the last 5 minutes every 2 seconds and reloads 24 hours every 60 seconds. No push channel (closes Q-01)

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

**Decision.**
- Poll every 2 s with 10% random jitter so viewers do not synchronize. The interval is measured from the start of each
  request, not from the end of the previous response, so query time does not stretch it (the A-06 budget assumes
  this). If a request is still running when the next one is due, that tick is skipped, never overlapped.
- Pause polling while the tab is hidden.
- The data age shown (R-VIEW-06) is the age of the newest ingested event or health event, not the time of the
  response, so a stalled pipeline shows as growing age. Health events every 5 s keep it meaningful when there is no
  traffic.
- Design only: each API instance can keep a 1 s cache (R-LOAD-03), for viewers who share a view; it does not help distinct views, so the prototype does not build it. The key is the tenant scope, the filters and the relative time
  range, such as "last 24 h" or "last 5 min", never the computed timestamps, which differ on every request. The timestamps are
  computed once when the cache entry is filled, with bucket edges aligned to the minute so charts do not shift.

**Delta polling (third review, approved by Roberto).** Polling the full 24 hours every 2 s does not scale: in the
reviewer's run, 50 tenant viewers got 7.2 of 25 pages a second (p50 6.6 s); with a 5-minute window, 25 of 25 (p50 75 ms).
- On open or a filter change the console loads the full 24 hours. Each poll then fetches only the last 5 minutes,
  aligned to the minute, and replaces those minutes in what it holds, including minutes that now have no events.
- The API returns per minute: counts by outcome class and a sparse latency histogram (bucket, count). The console sums
  and merges the minutes it holds into volume, rates and window p50/p95/p99, and drops minutes older than 24 hours.
  Every view returns histograms, including views that read events, because exact percentiles cannot be merged
  (R-DATA-04; error up to about 8% for whole-window figures, per-minute p99 of small tenants unreliable, D-06).
- A full reload refreshes everything, including the "24 h" breakdowns and events that arrived more than 5 minutes late.
  Each viewer's first reload is at a random point in the first 60 s after the page opens, then every 60 s with 10%
  jitter, so viewers who open together do not reload together. This schedule is untested until phase 5: the measured
  runs below reloaded first at 60 s ±10% after opening. It runs in the background: polls continue while it runs. Each request carries a
  sequence number taken when it starts, and a minute is replaced only by a response that started later than the one
  that last wrote it, so a reload never overwrites minutes a newer poll already updated.
- Each breakdown shows "last 5 min" (from each poll, within 5 s) and "24 h" (from each reload, within about 70 s),
  and the page shows when the breakdowns were last reloaded (R-VIEW-01).
- The transaction list is replaced the same way: the poll's rows for the last 5 minutes, older rows from earlier responses.
- Verified (`npm run deltacheck`): after 20 s of polls, a background reload and 150 late events while inserting 150 rows
  a second, the state held by the console equals a fresh full load in every minute, total, percentile, coverage
  minute and list row, for two rollup views and two event views.

**Measured after the third review (4 CPUs, 150 inserts a second, no cache, `docs/measurements.md` section 13).**

| Load | Polls p50 / p95 | Skipped | Reloads p50 / max | Targets (R-LOAD-04) |
|---|---|---|---|---|
| 10 mixed views | 31 / 60 ms | 0% | 0.3 / 1.5 s | Met |
| 50 tenant viewers | 30 ms / 1.5 s | 1.74% | 1.7 / 2.7 s | **Missed** (p95 under 1 s, under 1% skipped) |

In the 50-tenant run every viewer opened in the first 2 s, so all 50 reloads fell within about 12 s of each other; polls
were fast outside that burst and slow inside it (p50 30 ms against p95 1.5 s). That is our reading of the per-viewer
figures, not a separate measurement. Spreading reloads further, or the snapshot and CPU steps in section 4, are the
options. After this round Roberto chose to spread the reloads (first reload at a random point in the first 60 s, above);
it is untested until phase 5, and the miss stays recorded as measured. In the same run the 50 first loads, all within
2 s, took up to 8.0 s (p50 4.0 s), including the wait for one of the 20 pooled connections; whether any single query
passed the 5 s statement timeout was not recorded for first loads (only the page total).

**Measured in phase 2 (24-hour polls, rollups, 4 CPUs, 10 views).** A 1 s per-process cache answers a request from a page that finished less than 1 s
ago, or shares a page still running. With 30 viewers on 10 views it served 74% of requests from the cache, and the page time
went from p50 5.5 s to 0.4 s with the same database load (about 3.3 pages a second). With one viewer per view it served 28%, only
because pages took over 1 s, and it removed little load. It helps when viewers share a view and does not when every viewer
has a distinct one; capacity then comes from cheaper pages or more CPU (section 7).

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
  PostgreSQL must check it.
- The ingest role does not own the tables. It calls two functions that run with the owner's rights (`SECURITY DEFINER`,
  pinned `search_path`, executable by the ingest role only), in `db/schema/003_partitions.sql`. They accept only the five
  partitioned tables (`txn_event`, `instance_health` and the three rollups), refuse to drop anything newer than 24 hours
  and to create more than 48 partitions in one call, and read partition hours in UTC explicitly. The first version read
  partition names in the session time zone; run in Kolkata it dropped 11 partitions inside the 24-hour window.
- Creating or dropping a partition takes an `ACCESS EXCLUSIVE` lock on the parent, which waits behind running page
  queries and blocks every query that arrives after it. The functions set `lock_timeout` to 1 s and give up; the next run
  retries. Measured: upkeep gave up after 1.0 s and a page query arriving meanwhile waited 0.8 s.
- Verified with `npm run partcheck` (25 checks).

**Events outside the partitions.** The ingest service decides by event time against its own clock, not by whether a
partition happens to exist:
- Older than 24 hours, or more than 5 minutes in the future (a connector clock that is wrong): counted as rejected and
  dropped. These events are outside the view anyway.
- Inside the valid window but with no partition: the consumer stops without committing its Kafka offsets and raises an
  alert. Kafka keeps the events, and nothing is lost. The consumer does not create partitions itself, because DDL in
  the insert path takes locks on the parent table and races between replicas.

**Failure.** If maintenance stops, current events reach the "no partition" case once the 6 premade hours run out. The
consumer stops committing as above, Kafka keeps the events, and authorization is unaffected (R-AUTH-02). An alert fires
when fewer than 3 future partitions exist, well before that point. The same job maintains the partitions of
`instance_health` and of the three rollups (section 2a). The 6 hours made ahead also absorb lock timeouts: upkeep can fail
for many runs in a row before partitions run out.

**Why not pg_partman by default.** The principle is to reuse maintained libraries, and pg_partman is the obvious
candidate. Its cost here is the change to a shared production cluster, not the library itself. For one table with
hourly partitions, the hand-written job is small enough that the cluster change is the larger risk.

**Revisit when.** The platform already runs pg_partman and pg_cron on this cluster (then use them, the cluster cost is
already paid), or more partitioned tables are added (the hand-written job stops being small).

### D-05 Capture shares the connector's event loop, so its cost is bounded and measured

**Facts.** Node.js runs JavaScript on one thread. Work done "in the background", such as serializing events, still
runs on the thread that handles authorizations, between requests. A JavaScript-only Kafka client also encodes and
handles network replies on that thread, and keeps its own queue, which is a second buffer outside the 10,000-event
limit. "Nothing can slow the authorization path" is therefore too strong without these measures.

**Decision.**
- Inside message processing, capture only copies the allowlisted fields into a preallocated buffer of 10,000 records.
  No JSON, no network, no logging (R-AUTH-01).
- A producer loop runs every 50 ms or every 500 events, serializes one batch, hands it to the client and yields to the
  event loop before the next batch, so a backlog after a Kafka outage is drained in small steps.
- The Kafka client must do its network work on native threads. Confluent's JavaScript client (built on librdkafka) is
  the candidate, to verify in phase 3 for maintenance and Node.js support. Its queue is bounded too, so memory has two
  known limits (R-AUTH-03).
- Health events use a reserved slot, so a full buffer never hides the drop count (R-OPS-11).
- Event-loop delay is measured with Node's `monitorEventLoopDelay`, capture on and off, at 150 and 750 TPS (R-LOAD-02).

**Alternative.** Move serialization and the Kafka client into a worker thread. This isolates them from the event loop
completely, at the cost of copying every record across threads and more code. Not chosen first.

**Revisit when.** Event-loop delay or p99 authorization latency with capture on misses the R-AUTH-01 criterion. Then
move the producer to a worker thread.

### D-06 Views filtered only by tenant or vendor read three narrow minute rollups; other views and drill-down read the events (closes Q-02)

**Question.** Q-02 fixed a rule before measuring: if the full page misses 1 s p95 for one viewer or for about 10 distinct
views (R-VIEW-07, A-07), wide views use 1-minute rollups.

**Measured (4 CPUs, 3.0 M events, `docs/measurements.md`).** On events only the unfiltered operator page took p95 3.7 s
(exact percentiles) or 3.1 s (histogram), and 10 views at once took p95 7.2 s. The rule triggered.

**Decision.** Ingest updates three narrow tables in the same statement and transaction as each insert, counting only the rows
actually inserted (R-DATA-11):
- `txn_rollup_1m`: counts per minute, tenant, vendor, message class and outcome class.
- `txn_rollup_lat_1m`: a 62-counter latency histogram per minute, tenant, vendor and message class, for authorization and
  financial requests only, without the outcome-class dimension.
- `txn_rollup_fam_1m` (third review): counts per minute, tenant, vendor, family and outcome class, for authorization and
  financial requests only. It serves the family breakdown. The phase 2 rollup page returned no family breakdown at all,
  so the phase 2 figure of 0.37 s for the operator page left it out. 394 k rows, 55 MB: larger than the counts rollup,
  because it splits authorization and financial requests over five families, where the counts rollup has two message classes.

A view reads the rollups when its filters are only tenant and vendor. A view with any other filter (family, message type,
outcome class, outcome code, minimum latency), and every drill-down, reads `txn_event`. Rollup breakdowns exclude network
messages, as the events query does. Both tables carry row-level security like `txn_event`; events with no
tenant are stored with the reserved tenant `~none` (`db/schema/004_rollup.sql`).

**Why two tables.** The first design was one wide table (count and histogram in every row, with outcome class). Same data,
same index, 4 CPUs, 30 runs:

| | One wide table | Two narrow tables |
|---|---|---|
| Rows, size | 367 k, 137 MB | 367 k and 146 k, 104 MB |
| Operator page, p95 | 0.56 s | **0.37 s** |
| Busy and small tenant page, p95 | 0.19 s and 0.16 s | **0.13 s and 0.11 s** |
| 10 views at once, all pages p95 | 4.9 s | **3.5 s** |
| 10 views at once, pages completed in 60 s | 189 | **232** |

The wide table made the latency query the slowest part of the page, because it summed 62 columns over every outcome class.

**Consequences.**
- Percentiles from the histogram are within about 8% for whole-window figures (accuracy tables in `docs/measurements.md`). Per-minute p99 of a tenant with about 30 to 200 events a minute is not reliable, with either method.
- The first load of a view with any filter other than tenant or vendor reads events and misses 1 s on 4 CPUs: 1.3 s (outcome class, family and latency) to 2.2 s (family=purchase) p95 for the operator. Accepted by Roberto (R-VIEW-07). Its polls take under 50 ms.
- Writing the rollups raised the ingest batch time from about 90 ms to about 140 ms (p50, 150 rows, one transaction) in phase 2, when the database was out of CPU. With three rollups and delta polling the batch took p50 14 ms, p95 47 to 212 ms. We did not isolate why it is lower; the likely cause is that the database is no longer saturated.
- A rollup keeping every design dimension has 367 k rows against 3.0 M events, so it compresses only about 8 times.
- Verification: `npm run rollupcheck` compares every group, count and histogram bucket with the events, and every rollup breakdown with the same breakdown from the events (34 checks).

**Revisit when.** A wide view misses 1 s again with the rollups. The next steps, in order, are more CPU on the reader
(section 4), then a precomputed snapshot of the unfiltered operator page refreshed once a second and shared by every operator.
Not measured.

### D-07 Query shapes and settings the measurements require

Each of these came from a measurement or a failed check in phase 2.
- **Breakdowns (Q3)** are one grouped scan over vendor, family, message class, outcome class (and tenant for operators), rolled up into the five breakdowns in the API. `GROUPING SETS` cannot aggregate in parallel and took 3.8 s for the operator view; the grouped scan takes 0.56 s.
- **Role settings** for the query API: `work_mem` 64 MB (the 4 MB default sorted exact percentiles and per-minute counts on disk), `statement_timeout` 5 s, read only (R-OPS-07). Under 10-view load on events only, pages took 7 to 22 s with the timeout lifted, so with the 5 s timeout some queries would be cancelled. A cancelled query must not blank the page: the console should keep the last result and show its age (R-VIEW-06). To confirm in phase 3.
- **Transaction list.** An index on `(event_time DESC, event_id DESC)`. Without it the operator list scanned all 25 partitions (0.8 s); with it the newest partition is read in order (10 ms). Costs about 150 MB.
- **Percentiles from events** (filtered views) are histograms per minute with the rollup's buckets (`width_bucket`), returned sparse, so polls and reloads can be merged (D-03). Phase 2 used exact `percentile_cont` here; the histogram cost the same (p95 1.08 s against 1.06 s).
- **Row-level security** policies use `(SELECT nullif(current_setting('app.tenant_id', true), ''))`: an InitPlan, evaluated once, and an empty setting counts as not set. After a connection has held a scope, the setting reads `''`, not NULL; a rollup row with tenant `''` matched it in phase 2. Queries still carry an explicit tenant predicate so the planner can use the tenant index.
- **Coverage function** (`minute_coverage(from, to)`, replaces the phase 2 view, which read all 24 hours on every request): reads only the requested window. An instance run (instance, partition, `started_at`) is expected from its `started_at` to its last health event in the window, so a gap longer than the poll window gives the same answer in a poll and in a reload; a silent instance counts as 0 and cannot make a minute look complete. Drops in the first minute are measured against the run's last health event before the window. 13 ms for 5 minutes, 233 ms for 24 hours (operator). Verified against the 24-hour result at four positions, and with a planted 20-minute gap.
- **Partition pruning** works, but a 24-hour window always spans 25 hourly partitions, so it does not shorten the scan. JIT never triggered. Parallel workers: 2 of 2 for operator and busy-tenant queries.

## 2a. Data model

All tables live in a separate schema, `ops_metrics`, with their own roles and connection pools (R-OPS-07).

**`txn_event`**: one row per message processed. Partitioned by range on `event_time`, one partition per hour, kept 24
hours (D-04).

| Column | Type | Notes |
|---|---|---|
| `event_id` | uuid | Set at capture |
| `event_time` | timestamptz | Set once at capture, when processing ends. Partition key |
| `schema_version` | smallint | R-DATA-07 |
| `tenant_id` | text, nullable | NULL for heartbeats and unroutable BINs (R-DATA-06) |
| `vendor_id` | text | The source system. `unknown` if not known |
| `instance_id` | text | Connector instance |
| `mti` | char(4) | ISO 8583 message type, for example `0100`, `0200`, `0420`, `0800` |
| `message_class` | text | Derived from the request's MTI: `authorization` (0100), `financial` (0200), `advice` (0120, 0220), `reversal` (0400, 0420), `network` (0800) (R-DATA-10) |
| `family` | text, nullable | Purchase, withdrawal, deposit, transfer, payment |
| `outcome_code` | text | Vendor's response code as received |
| `outcome_class` | text | `approved`, `declined`, `system_error`, `format_error`, `timeout`, `unmapped` (R-DATA-05, R-DATA-08) |
| `amount_minor`, `currency` | bigint, char(3), nullable | Amount in minor units |
| `latency_ms` | integer, nullable | End-to-end processing time. For a timeout, the time until the timeout fired |
| `ingested_at` | timestamptz | Set by ingest. Used to measure event-to-screen delay |

Primary key `(event_id, event_time)` (R-DATA-03). Indexes on `(tenant_id, event_time)`, `(vendor_id, event_time)` and
`(event_time DESC, event_id DESC)` for the transaction list (D-07). Others only if a measurement shows a need. Row-level security: a tenant policy matching `tenant_id` to the transaction-scoped setting, an explicit platform
policy, and `FORCE ROW LEVEL SECURITY` (R-SEC-02).

**`instance_health`**: one row per health event: `instance_id`, `started_at`, `sent_at`, `kafka_partition`,
`captured_total`, `dropped_total`. Primary key `(instance_id, kafka_partition, sent_at)`. Partitioned by hour like
`txn_event`. Each instance sends one health event every 5 s to every partition, by explicit partition number rather
than by key, so a stuck partition is noticed: 6 small events every 5 s per instance (R-OPS-11). Drops for a period are
the difference of `dropped_total` between two health events with the same `started_at`. Access: platform policy only.
Tenant users read it only through a view that returns the data age and the coverage of each minute, never instance,
partition or drop details (R-VIEW-10).

**Minute coverage (R-VIEW-09).** For each minute, per instance and partition:
- **Complete**: at least 10 of the 12 expected health events arrived (for the current minute, at least 10 of 12 of
  those due so far, rounded down), and no drops were counted in it.
- **Partial**: events or health events exist but the minute is not complete, or drops were counted in it. This covers
  the minutes of a Kafka outage whose buffered events arrived after recovery, since only the newest health event
  survives an outage.
- **No data**: neither events nor health events exist.

Zero is shown only in complete minutes. A tenant's coverage is judged on the partition its tenant id hashes to, so a
stuck partition shows partial only to the tenants on it. The prototype has one instance and judges coverage on all of
its health events. An instance run is expected from its `started_at` (carried in every health event) to its last
health event, so a poll of 5 minutes and a reload of 24 hours agree (D-07).

**`vendor_link`**: one row per vendor: `vendor_id`, `last_heartbeat_at`, `heartbeat_interval_s`. Updated by ingest
for each heartbeat, only forward in time (`last_heartbeat_at = GREATEST(last_heartbeat_at, new time)`), so a replayed
or late heartbeat never moves it back. The API derives the status (R-VIEW-08): disconnected when heartbeats stop for 3
intervals while health events for the vendor's partition keep arriving; unknown when those health events are missing,
since the pipeline then cannot tell. Heartbeats are keyed by vendor id, so the vendor's partition is known. Access: a
tenant user can read only the row for the vendor `source_registry` lists for its tenant (R-VIEW-10).

**`source_registry`**: the expected `(tenant_id, vendor_id)` pairs with display names, seeded from configuration. It
makes silent sources appear as zero lines (R-VIEW-05) and tells the API which vendor a tenant uses (R-VIEW-10).
Access: a tenant user sees only its own rows; platform operators see all.

**`drilldown_audit`** (design only): user, scope, filters and time, written through the writer once per drill-down
opened (R-SEC-04).

**`txn_rollup_1m`**, **`txn_rollup_lat_1m`** and **`txn_rollup_fam_1m`** (D-06): counts per minute, tenant, vendor, message class and outcome class;
a latency histogram per minute, tenant, vendor and message class (authorization and financial only); and counts per minute,
tenant, vendor, family and outcome class (authorization and financial only), for the family breakdown. Only tenant and
vendor filters use the rollups; any other filter, and drill-down, read `txn_event`. All three are updated in
the same transaction as the inserts, from the rows actually inserted (`INSERT ... ON CONFLICT DO NOTHING RETURNING`), so
replays never double count. Events with no tenant use the reserved tenant `~none`.

**Outcome mapping.** Each vendor's response codes map to an outcome class through a configuration file in the
contract package (R-DATA-08). An unknown code maps to `unmapped`, which platform operators see, so a new vendor code
is noticed rather than hidden.

**Latency histogram.** 60 buckets spaced logarithmically from 1 ms to 30 s, each about 19% wider than the one before,
so a percentile read from the histogram is within about 10% of the exact value. Histograms add up across minutes,
tenants and vendors, which percentiles do not (R-DATA-04).

**Rates (R-VIEW-04).** Over authorization and financial requests only (R-DATA-10):
- Approval rate = approved / (approved + declined). It measures business outcomes and excludes failures.
- Failure rate = (system error + format error + timeout) / all authorization and financial requests.
- `unmapped` is in neither numerator and is shown separately.

The two rates use different denominators, so they do not add up to 100%. The page states both definitions next to
the figures.

**Page queries.** A first load or reload covers 24 hours; a poll covers the last 5 minutes (D-03). Each runs about 6
queries, all scoped by row-level security:
1. Counts per minute by outcome class, for the selected filters (rollup, or events for filtered views).
2. Latency histogram per minute: from `txn_rollup_lat_1m`, or from events with the same buckets for filtered views. The
   console merges the minutes and reads p50, p95 and p99.
3. Breakdowns by vendor, outcome class and message class, and by tenant for platform operators (D-07), excluding network
   messages. 3f. The family breakdown from `txn_rollup_fam_1m` (rollup views; filtered views take it from query 3).
4. The transaction list for drill-down: 100 rows at a time, paged by `(event_time, event_id)`.
5. Status: data age, minute coverage for the window and vendor status, plus drop counts and instance health for platform
   operators.

The full response for the operator view is about 570 KB of JSON (95 KB with gzip) and a poll about 30 KB (5 KB).

## 3. Alternatives considered (whole approach)

The chosen approach: events go through Kafka into hourly partitions in Aurora PostgreSQL, three narrow minute rollups serve
wide views (D-06), and the console queries through a tenant-scoped API.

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
| Wide 24-hour platform views are slow even with the rollups | First-load p95 over 1 s for one viewer (R-VIEW-07), or poll p95 over 1 s or over 1% of polls skipped under load (R-LOAD-04, section 7) | Give the dashboard its own Aurora reader with more CPU (about 1 page a second per CPU was measured); then a precomputed snapshot of the unfiltered operator page, refreshed once a second and shared (D-06) | Capture, contract, UI |
| Dashboard reads affect the product | Product query latency or reader CPU rises when the dashboard is in use | Give the dashboard its own Aurora reader through a custom endpoint | Everything except the API connection string |
| Viewers multiply queries | Dashboard queries above about 100 a second (A-08), or several API instances repeating the same view | Move the cache from each API instance to the existing Redis/Valkey, so all instances share it. Do not lengthen the window, which would break the delay budget (A-06). It helps only for shared views (D-03) | Store, ingest |
| Capture drops in normal operation | Dropped count above zero without a Kafka outage | Tune producer batching, then the buffer size (R-AUTH-03) | Everything downstream |
| Volume or retention outgrows PostgreSQL | Roughly 10x the volume (about 1,500 TPS, 25-30 million rows a day) or retention beyond about 7 days | Replace the store behind ingest and the query API with a column store | Contract, capture, Kafka topic, UI (R-ARCH-01) |

## 5. Still to decide

| ID | Question | Depends on |
|---|---|---|
| - | Event-to-screen delay at p95 (A-06) and the full pipeline under 750 TPS. Not measured in phase 2: there was no pipeline | Phase 5 |
| - | Kafka client library for Node.js: confirm Confluent's JavaScript client (D-05) and the state of KafkaJS | **Closed in phase 3:** Confluent's `@confluentinc/kafka-javascript`; KafkaJS rejected. Sources in `tasks.md` |
| - | Confirm that TimescaleDB is not offered on Aurora before the summary repeats the claim in section 3 | **Closed in phase 3:** not offered on any Aurora PostgreSQL version, including 17.12. Sources in `tasks.md` |

## 6. Prototype slice

Approved by Roberto after the design review. The slice follows one event from a simulated authorization to the
screen, then breaks things on purpose: simulator, capture, Kafka, ingest, PostgreSQL, query API and one page, with a
tenant / operator switch. Each requirement's mark is in the Slice column of `requirements.md`: 34 prototype, 5 part,
11 design only.

Notes:
- One simulated connector instance. Minute coverage (complete, partial, no data) is judged on all of its health events;
  per-partition health events are design only (R-VIEW-09, R-OPS-11).
- The 1 s cache (R-LOAD-03) is design only. The phase 2 slice rule moved it in; after the third round Roberto moved it back, because it does not help distinct views, the case that missed (D-03).
- Delta polling with background reloads (D-03) is built, with the merge rule of `bench/src/client.ts`.
- The three rollups (D-06) and the transaction-list index (D-07) are built: the Q-02 rule triggered. The schema is in `db/schema`.
- Incident button: vendor slowdown only. The vendor-silent button, extra charts and the system-error spike are future work. The disconnected and unknown vendor statuses (R-VIEW-08) are checked by an automated test that stops a vendor's heartbeats, not by a button.
- The quiet-flag baseline and the audit entry are design only, no code. The cache key is built with the cache.

Tests that must run, with results in the README:
1. Kafka stopped: authorizations unaffected, drops counted, the outage shows "no data", minutes whose buffered events
   arrived later show "partial", never zero, and vendors show unknown rather than disconnected.
2. Tenant A cannot read tenant B: 403 through the API, zero rows in a query without scope.
3. Replayed events change no count.
4. First-load and poll time at 3 M rows for one viewer (R-VIEW-07), the 10-view and 50-tenant load figures (R-LOAD-04), and event-to-screen delay. The phase 2 harness in `bench/` produces the first two.
5. An event with a card number is rejected or stripped.
6. 750 TPS burst: authorization latency and event-loop delay unaffected, recovery without manual action.

If time runs out, cut in this order: the vendor-slowdown button, then the "24 h" breakdown figures (the "last 5 min" figures stay). The six tests are never cut. The task list is `tasks.md`.

## 7. Measured in phase 2, and what it means for capacity

Method and all numbers: `docs/measurements.md` (third-review round in section 13). 3.0 M events, three rollups, transaction-list
index, one container with 4 CPUs (a laptop; the Aurora instance class is unknown), API role with row-level security.

| One viewer, p95 | First load (24 h) | Poll (5 min) | Targets (R-VIEW-07) |
|---|---|---|---|
| Operator, no filter | 0.56 s | 35 ms | Met |
| Operator, vendor v1 | 0.52 s | 36 ms | Met |
| Busy tenant | 0.19 s | 27 ms | Met |
| Small tenant | 0.17 s | 26 ms | Met |
| Operator, outcome=declined / timeout | 1.28 s / 1.31 s | 36 / 34 ms | Known exception; poll met |
| Operator, family=withdrawal, latency>=300 ms | 1.34 s | 46 ms | Known exception; poll met |
| Operator, family=purchase | 2.18 s | 37 ms | Known exception; poll met |
| Busy tenant, outcome=declined | 0.20 s | 26 ms | Known exception (met in practice); poll met |

The operator first load rose from 0.37 s (phase 2) to 0.56 s because it now includes the family breakdown (query 3f) and
24-hour coverage from the function (0.52 s in the page, its slowest query).

**Capacity (R-LOAD-04).** Polls every 2 s, a full reload every 60 s, 150 inserts a second, no cache, 60 s:
- 10 mixed views (5 polls a second demanded): 5.0 a second done, p95 60 ms, none skipped. Met. In phase 2, polling
  24 hours, the same views got 3.9 pages a second at p95 3.5 s.
- 50 tenant viewers (25 polls a second demanded): 24.5 a second done, p50 30 ms, p95 1.5 s, 1.74% skipped. **Missed.**
  Reloads p50 1.7 s, max 2.7 s, none at the 5 s timeout. First loads, all 50 within 2 s, p50 4.0 s and max 8.0 s,
  including the wait for a pooled connection; whether any single query passed the 5 s timeout was not recorded for
  first loads.
This is a known limit on 4 CPUs. Spreading the first reload over the first 60 s (D-03) is the chosen response, untested
until phase 5.

**Limits of the test.** The Aurora instance class, storage and reader lag are not tested; the data fits in memory; one
Node process stands in for the browsers; there is no pipeline, so event-to-screen delay is not measured; the data is
synthetic; runs are 30 pages and 60 s. In the 50-tenant run all viewers opened within 2 s, so their reloads coincide,
which is harsher than viewers opening at different times.

## 8. Integration with the existing platform

The brief names the platform's technology, not its code. Lines marked **(assumption)** are ours, to confirm.

| Part | In the prototype | In production | What changes in the platform's code |
|---|---|---|---|
| Connector | Simulator, one instance | The existing connector service, a Node.js process **(assumption)** | Add the capture module: start it at boot, call `record()` once when processing of a message ends, add the on/off flag, flush on shutdown |
| Kafka | One local broker, no authentication | Existing MSK: new topic `txn-metrics`, 6 partitions, short retention, 3 copies | Topic and access rules; the client's sign-in settings for MSK in `capture/src/kafka-sink.ts` and ingest |
| Aurora | PostgreSQL 17 container | Existing Aurora PostgreSQL: own `ops_metrics` schema and roles, queries on a reader | Run `db/schema` as a migration; deploy ingest as its own service, 2 or more replicas |
| Query API | Small Node service | Routes inside an existing backend service **(assumption, A-15)** | Mount `/page` and `/transactions` with their own connection pool and database role |
| Login and roles | Role switcher and an `x-ops-session` header | The console's login **(assumption, A-03)** | Replace `parseSession` so the tenant comes from the signed-in session, never from the request |
| Console page | Its own Next.js app | A route in the existing console | Move the page and its components; drop the role switcher and the incident button |

```ts
const { sink } = createKafkaSink(brokers, 'txn-metrics');
const capture = new Capture({ instanceId, sink });
capture.start();

// When processing of a message ends, whatever the result, including no response sent.
capture.record({
  tenantId,     // the platform's routing decision; not an ISO 8583 field; null if unroutable
  vendorId,     // the vendor connection the message arrived on
  mti,          // message type indicator of the request
  family,       // from DE3, processing code: its first two digits, the transaction type
  outcomeCode,  // DE39, response code sent; 'NR' when no response was sent
  amountMinor,  // DE4, transaction amount, in minor units
  currency,     // DE49, currency code, as the three-letter code
  latencyMs,    // measured by the connector
});
```

Capture adds the event id and time. **Never pass the card number (DE2) or BIN**, track data (DE35, DE45), PIN data
(DE52), chip data (DE55) or the raw message. Capture copies only the fields above; its card-number check is a backstop.
Field numbers are those of ISO 8583:1987 ([reference](https://en.wikipedia.org/wiki/ISO_8583), checked 2026-12-29).
Later versions use longer response codes, and networks differ in their codes, so each vendor needs its own mapping in
`contract/src/outcome-codes.json`.

**To build before production**
- Real login; tenant and vendor lists from configuration (they are hard-coded in the console and seed).
- Rejected events shown on the page: today they are only counted in the connector's log.
- Per-tenant capture flags that change without a restart, flush on shutdown, health events to every partition.
- Drill-down audit entry, encryption in transit, managed secrets, alerts and metrics export, CI/CD and infrastructure as code.
- Amounts for currencies without two decimals (the page divides by 100).

**Rollout.** Schema and topic; then ingest; then the API and the page, hidden; then capture, switched off. Turn it on for
one connector instance (per tenant once those flags exist), compare authorization latency, and widen.
**Switching off:** turn capture off; authorizations do not depend on any other part. In the prototype the switch is
`CAPTURE=off` and needs a restart. **The page takes 24 hours to fill:** there is no backfill of earlier traffic.

**To confirm with the platform team**
- Connector runtime and load on its event loop; ISO 8583 version, response codes and processing codes for each vendor.
- How the tenant is decided, what is unroutable, and the vendors' heartbeat interval (A-14).
- Aurora instance size and spare capacity; MSK cluster limits and sign-in.
- Console sign-in and roles; compliance scope (A-02, A-09); who operates the new services.
