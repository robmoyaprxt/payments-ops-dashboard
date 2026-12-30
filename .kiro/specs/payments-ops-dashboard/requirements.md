# Requirements: payments operations dashboard

Status: draft 7 (EARS syntax, after three independent reviews and the phase 2 measurements in `docs/measurements.md`, including the third-review round, section 13). Every requirement has
an ID. `design.md` decisions, `tasks.md` items and the proofs cite these IDs. Changing a requirement means searching
for its ID and revisiting each place that cites it.

Source tags: **Brief** (stated in the assignment), **Principle** (an architecture rule we adopted),
**Assumption** (our choice, to be confirmed with the platform owner).

Slice marks: **Prototype** (built and tested in the thin slice), **Part** (partly built; the cell says which part),
**Design only** (covered in `design.md`, not built). The slice itself is described in `design.md` section 6.

## 1. Context

A multi-tenant ISO 8583 debit authorization platform needs a near real-time operations view of the last 24 hours,
a few seconds behind live, with filtering and drill-down. Two audiences: each tenant's operations team, and the
platform operators.

Sizing: about 50 tenants, 5 EFT vendors, 100-150 TPS at peak, 2-3 million transactions a day.

## EARS patterns used

Each requirement is one sentence in one of these forms. The system names are the five parts of the design
(R-ARCH-01): capture module, ingest service, query API, console.

| Pattern | Form |
|---|---|
| Ubiquitous | The `<system>` SHALL `<response>` |
| Event-driven | WHEN `<event>`, the `<system>` SHALL `<response>` |
| State-driven | WHILE `<state>`, the `<system>` SHALL `<response>` |
| Unwanted behavior | IF `<condition>`, THEN the `<system>` SHALL `<response>` |
| Optional feature | WHERE `<feature is present>`, the `<system>` SHALL `<response>` |

## 2. Requirements

### Authorization safety

| ID | Requirement | Acceptance check | Source | Slice |
|---|---|---|---|---|
| R-AUTH-01 | The capture module SHALL limit its work inside a message's processing to copying the allowlisted fields into the buffer, SHALL serialize events in batches outside any request, and SHALL use a Kafka client whose network work runs off the JavaScript event loop. | p99 authorization latency with capture on is within 1 ms of a baseline run with capture off. Event-loop delay (p99) is measured in the burst test. Reference: decisions typically under 500 ms | Brief | Prototype |
| R-AUTH-02 | IF Kafka, the database or the consumer is unavailable, THEN the connector SHALL continue to process authorizations with unchanged results. | Stop each dependency in turn: authorizations continue, latency unchanged | Brief | Prototype |
| R-AUTH-03 | WHEN processing of any message ends, whatever its result and including when no response was sent, the capture module SHALL hand the event to a bounded in-memory buffer, and IF the buffer is full, THEN the capture module SHALL drop the new event and increment a dropped-events counter. | A simulated timeout and a processing error each produce an event. Buffer limit 10,000 events per instance: about 66 s of Kafka outage in the worst case where all 150 TPS go through one instance, longer when traffic is spread. The Kafka client's own queue is bounded too, and both limits are stated | Principle | Prototype |
| R-AUTH-04 | WHILE the capture flag is off for a tenant, the capture module SHALL emit no events for that tenant. | Flag changes take effect without a redeploy | Principle | Design only. The prototype has one global on/off switch for the baseline test |

### Data and correctness

| ID | Requirement | Acceptance check | Source | Slice |
|---|---|---|---|---|
| R-DATA-01 | The capture module SHALL include in each event only these allowlisted fields: event id, time, tenant, vendor (the source system the message arrived from), message type, family, outcome code and class, amount, currency, latency, instance and schema version, and SHALL exclude every other field. | A new field in the source message does not appear in the event | Principle | Prototype |
| R-DATA-02 | The capture module SHALL NOT capture card number (full or partial), track data, PIN data, CVV, cardholder name, account number or the raw message, and IF an event contains a card number, THEN the capture module SHALL reject or strip it. | Test event with a card number is rejected or stripped. The BIN is not captured either: events for unroutable BINs carry vendor, time and outcome only (see A-02, A-09) | Principle | Prototype |
| R-DATA-03 | WHEN the ingest service receives an event whose event id already exists, the ingest service SHALL ignore it and leave all counts unchanged. | Replaying a batch changes no count. The unique key is (event id, event time), because PostgreSQL requires the partition column in a unique key on a partitioned table. The event time is set once at capture and never recomputed | Principle | Prototype |
| R-DATA-04 | The query API SHALL compute percentiles from exact events or from mergeable histograms and SHALL NOT average percentiles. | p50/p95/p99 match a direct computation on the raw rows, or are within the stated histogram resolution | Principle | Prototype |
| R-DATA-05 | The query API SHALL report business declines (such as insufficient funds), system or format failures, and timeouts with no response as separate outcome classes. | Separate classes in every view and never one combined rate | Principle | Prototype |
| R-DATA-06 | WHEN an event has no tenant (heartbeats, unroutable BINs), the query API SHALL return it to platform operators only. | Absent from every tenant query | Principle | Prototype |
| R-DATA-07 | The event contract SHALL carry a schema version and SHALL change only by adding optional fields, and a breaking change SHALL use a new version. | Old and new producers and consumers run together during a deploy | Principle | Part: version field only |
| R-DATA-08 | WHEN the capture module receives a vendor outcome code, it SHALL map it to a common outcome class using configuration. | Adding a vendor changes no downstream code | Principle | Prototype |
| R-DATA-09 | The event model, storage and queries SHALL treat tenant and vendor as independent dimensions, so a tenant can use more than one vendor. | No schema constraint or query ties a tenant to a vendor. The prototype keeps one vendor per tenant, as the brief states (see A-11) | Principle | Design only |
| R-DATA-10 | The query API SHALL compute volume, approval rate and latency from authorization and financial requests only, SHALL report reversals and advices as separate counts, and SHALL exclude network-management messages (heartbeats) from transaction figures. | A reversal does not raise volume or approval rate. Heartbeats appear only in vendor connection status (R-VIEW-08) | Brief | Prototype |
| R-DATA-11 | WHEN the ingest service inserts a batch of events, it SHALL update the three minute rollups in the same database transaction, counting only the rows actually inserted. | Replaying a batch changes no rollup count. Rollup counts, family counts and latency histograms equal the events, group by group and bucket by bucket (`npm run rollupcheck`). Rollups are built because the Q-02 rule triggered in phase 2 (D-06) | Principle | Prototype |

### Freshness and views

| ID | Requirement | Acceptance check | Source | Slice |
|---|---|---|---|---|
| R-VIEW-01 | WHILE the console is open, it SHALL show the rolling last 24 hours, SHALL show each event in the charts, totals, transaction list and status within 5 s of its event time, SHALL show each breakdown with two figures, "last 5 min" (within 5 s) and "24 h" (within about 70 s), and SHALL show an event that arrives more than 5 minutes after its event time within about 70 s of its arrival. | Event-to-screen delay for charts, totals, list, status and the "last 5 min" breakdown at most 5 s at p95, and about 6 s in the worst case (see A-06). The "24 h" breakdown figures and late events wait for the next full reload, every 60 s with 10% jitter plus its load time; the page shows when the breakdowns were last reloaded (D-03) | Brief, Assumption | Prototype |
| R-VIEW-02 | WHEN a user applies filters on tenant (platform scope only), vendor, message type, family, outcome class, outcome code, minimum latency or time range, the query API SHALL return only results that match all of them. | Any combination returns correct results. A filter on amount is left out as a scope decision | Brief | Prototype |
| R-VIEW-03 | WHEN a user selects a chart segment or breakdown row, the console SHALL show the list of matching individual transactions. | Reachable in no more than 2 steps | Brief | Prototype |
| R-VIEW-04 | The console SHALL display volume, approval rate, failure rate and p50/p95/p99 latency, with breakdowns by vendor, outcome class and family, and by tenant for platform operators, where approval rate is approved / (approved + declined), failure rate is (system error + format error + timeout) / all authorization and financial requests, and unmapped outcomes are shown separately. | Each figure present, with both definitions stated on the page, since the two rates use different denominators and do not add up to 100%. The tenant breakdown never appears for a tenant user | Brief | Prototype |
| R-VIEW-05 | IF a vendor or tenant has sent no events in a time bucket that health events cover, THEN the console SHALL show zero for that bucket and SHALL NOT omit the vendor or tenant. | Expected tenant and vendor pairs come from a configuration registry, not from observed traffic (see A-11). Buckets not covered follow R-VIEW-09 | Principle | Prototype |
| R-VIEW-06 | The console SHALL display at all times the data age, computed from the newest ingested event or health event, and SHALL display the dropped-event count to platform operators only. | Ingest stopped: data age grows even while traffic continues. Drop count and instance details are never shown to tenant users | Principle | Prototype |
| R-VIEW-07 | WHEN one user opens a page or changes its filters, the query API SHALL return the full page (24 hours, about 6 queries, 3 M rows) within 1 s, and WHEN the console polls, the query API SHALL return the last 5 minutes within 250 ms. | Targets fixed before the third-review measurement, p95, one viewer, 4 CPUs, rollups and `event_time` index. First load: views filtered only by tenant or vendor, measured 0.17 to 0.56 s (met). Poll: every view, measured 26 to 46 ms (met). **Known exception, accepted by Roberto:** a first load with any filter other than tenant or vendor reads events (Q-02 rule) and takes 0.20 s (busy tenant, outcome class) to 2.2 s (operator, family=purchase) p95 on 4 CPUs; its polls meet 250 ms. Concurrent views are covered by R-LOAD-04 | Assumption | Prototype |
| R-VIEW-08 | IF a vendor's heartbeats stop for 3 expected intervals while health events for its Kafka partition keep arriving, THEN the console SHALL flag the vendor as disconnected, IF those health events are missing, THEN it SHALL show the vendor as unknown, and IF a vendor or tenant sends no traffic for longer than its quiet threshold while heartbeats continue, THEN it SHALL flag it as quiet. | Disconnected means the link is down; unknown means the pipeline cannot tell; quiet may be normal at night. Kafka stopped: vendors show unknown, not disconnected. The query API derives the status; heartbeat rows are never returned to tenant users. Thresholds per A-14. Tested by an automated test that stops a vendor's heartbeats while health events continue, and one where the health events are missing too; the vendor-silent button is future work | Principle | Part: disconnected and unknown (unknown judged on all health events in the prototype); quiet is design only |
| R-VIEW-09 | The console SHALL mark each minute as complete, partial or no data, and SHALL show zero only in complete minutes: complete when at least 10 of its 12 expected health events arrived (for the current minute, of those due so far) and no drops were counted in it; partial when events or health events exist but the minute is not complete, or drops were counted; no data when neither events nor health events exist. | Kafka stopped: the outage shows no data, and minutes whose buffered events arrived after recovery show partial, never zero. Design: judged per connector instance and per Kafka partition, so a stuck partition shows partial to the tenants on it. Prototype: one simulated instance, judged on all its health events | Principle | Prototype |
| R-VIEW-10 | WHEN a tenant user opens the console, it SHALL show that tenant's traffic, its own vendor's status, the data age and the minute coverage only, and WHEN a platform operator opens it, it SHALL also show all vendors, a tenant ranking, unroutable traffic, drop counts and instance health. | Role switch in the prototype shows both views. A tenant view contains no other tenant, no unroutable traffic, no drop count and no instance details. Database access: `instance_health` platform only, read by tenants only through a view returning data age and coverage; `vendor_link` readable by a tenant only for the vendor `source_registry` lists for it; `source_registry` shows a tenant only its own rows | Brief | Prototype |

### Access and security

| ID | Requirement | Acceptance check | Source | Slice |
|---|---|---|---|---|
| R-SEC-01 | WHEN a tenant user requests data, the query API SHALL take the tenant from the session, and IF the request names a different tenant, THEN the query API SHALL reject it with 403 and log the attempt. | Tenant A asking for tenant B's data gets 403, and the attempt is logged. A request naming its own tenant, or none, is answered normally | Brief | Prototype |
| R-SEC-02 | IF a database query has no tenant scope, THEN the database SHALL return no rows (row-level security). | Tests: a query without scope returns zero rows. Platform operators read all rows only through an explicit platform policy. The tenant setting is scoped to the transaction (`SET LOCAL`), so a pooled connection never carries one request's tenant into another. The table uses `FORCE ROW LEVEL SECURITY`, so the table owner is not exempt | Principle | Prototype |
| R-SEC-03 | WHEN a platform operator requests data, the query API SHALL allow all tenants and events with no tenant. | Role-based | Brief | Prototype |
| R-SEC-04 | The system SHALL encrypt data in transit and at rest, and WHEN a user opens a drill-down, the query API SHALL write one audit entry through the database writer. | One audit entry per drill-down opened, not one per refresh (see A-09) | Principle | Design only |
| R-SEC-05 | The system SHALL NOT send transaction data to an external SaaS. | No external destination in configuration | Brief | Prototype |
| R-SEC-06 | The console SHALL identify a transaction by internal transaction id and SHALL NOT show card or customer identity fields. | No such fields in any view | Principle | Prototype |

### Operations and platform fit

| ID | Requirement | Acceptance check | Source | Slice |
|---|---|---|---|---|
| R-OPS-01 | The solution SHALL use the already-deployed Aurora PostgreSQL, Redis/Valkey, Kafka (MSK) and OpenTelemetry to Grafana, and SHALL NOT add a new data system. | No other data system in the design or the prototype | Brief | Prototype |
| R-OPS-02 | The solution SHALL be implemented as modules inside existing services, in TypeScript/Node.js with Next.js/React for the UI. | No new service. A separate deployment of an existing codebase (R-OPS-04) is not a new service | Brief | Prototype |
| R-OPS-03 | WHEN an instance restarts, it SHALL resume using only Kafka offsets, and the loss of events held in memory SHALL be accepted and documented (A-05). | Restart during traffic: counts stay correct, loss limited to the buffer | Brief | Prototype |
| R-OPS-04 | The consumer SHALL run as its own deployment of an existing backend codebase, never in the connector process, with two or more replicas across zones, and IF it lags or stops, THEN authorization SHALL be unaffected. | Stop the consumer: authorization unaffected | Principle | Design only |
| R-OPS-05 | WHERE long-term trends are needed, the system SHALL send low-cardinality metrics to OpenTelemetry for Grafana. | Metric names and labels listed in design.md | Brief | Design only |
| R-OPS-06 | The pipeline SHALL report events captured, events dropped, consumer lag, event-to-screen delay and query time, and SHALL write structured logs with ids and no payloads. | No log line per transaction on the auth path | Principle | Part: health events, data age and drop count; no OpenTelemetry export |
| R-OPS-07 | The query API SHALL use a separate schema and connection pool, statement timeouts and a reader, and the store SHALL expire data by dropping partitions rather than deleting rows. | Configuration present and checked. Partition upkeep (D-04) runs as the ingest role without owning the tables, only on the five partitioned tables, gives up after a 1 s lock wait, never drops a partition newer than 24 hours, and gives the same result in any session time zone (`npm run partcheck`, 25 checks) | Principle | Part: separate schema, statement timeout and partition upkeep; no reader |
| R-OPS-08 | The store SHALL keep 24 hours of events and the Kafka topic SHALL use a short retention. | Older partitions are gone | Assumption | Prototype |
| R-OPS-09 | The release SHALL follow this order: additive migration, consumer, API and UI, then capture behind the flag, and capture SHALL first be enabled for one tenant. | Documented rollout | Principle | Design only |
| R-OPS-10 | WHEN an instance receives a termination signal, the capture module SHALL stop accepting new events and SHALL flush its buffer to Kafka within the shutdown grace period. | Deploys and scale-downs lose no events. Only crashes lose buffered events (A-05) | Principle | Design only |
| R-OPS-11 | WHILE it runs, the capture module SHALL send a health event every 5 s to every partition of the topic, carrying instance id, instance start time, partition and cumulative captured and dropped counts, and SHALL keep the newest health event even when the event buffer is full. | Drops during a Kafka outage are reported once Kafka recovers. A restart is recognized by a new start time, not mistaken for a recovery. A stuck partition is noticed because its health events stop | Principle | Part: health events every 5 s; sending to every partition is design only |

### Load

| ID | Requirement | Acceptance check | Source | Slice |
|---|---|---|---|---|
| R-LOAD-01 | WHILE traffic is 150 TPS sustained, the system SHALL drop no events and show no growing lag. | 0 dropped, lag stable, with 4 tenants at 15 TPS and 46 at 2 TPS, about 152 TPS (see A-10) | Brief | Prototype |
| R-LOAD-02 | WHEN traffic bursts to 5x peak, the system SHALL keep authorization unaffected, count dropped events, and recover without manual action. | Test at 750 TPS, with event-loop delay measured (R-AUTH-01) | Principle | Prototype |
| R-LOAD-03 | WHILE many viewers poll, each query API instance SHALL answer repeated identical requests from an in-process cache valid for 1 s, keyed by tenant scope, filters and the relative time range. | Database queries are bounded by API instances times distinct views, not by viewer count (see A-08). Measured in phase 2 with 24-hour polls: 30 viewers on 10 views, 74% from the cache, p50 5.5 s to 0.4 s. It does not reduce load when every viewer has a distinct view. Moved back to design only by Roberto after the third review, overriding the slice rule, because it does not help distinct views, the case that missed (R-LOAD-04) | Principle | Design only |
| R-LOAD-04 | WHILE 10 distinct views, or 50 tenant viewers, poll every 2 s with a full reload every 60 s and 150 inserts a second, the query API SHALL return polls within 1 s at p95 and SHALL skip under 1% of polls, and the design SHALL state the measured capacity and reload times. | Targets fixed before measuring (third review), 4 CPUs, no cache, 60 s runs. 10 mixed views: polls p95 60 ms, 0% skipped (met). 50 tenants: polls p95 1.5 s, 1.74% skipped (**missed**, recorded as a known limit). Reloads p50 0.3 s and 1.7 s, max 2.7 s, none at the 5 s timeout. Stated in design.md section 7 | Principle | Prototype (reported measurement) |

### Architecture shape

| ID | Requirement | Acceptance check | Source | Slice |
|---|---|---|---|---|
| R-ARCH-01 | The solution SHALL consist of five parts with one job each (contract, capture, ingest, query API, console), and capture and ingest SHALL communicate only through the Kafka event contract. | Separate folders, dependencies only in the allowed direction | Principle | Prototype |
| R-ARCH-02 | WHERE a new consumer is added (alerting, fraud, reporting), it SHALL use its own consumer group and SHALL NOT require any change to the connector. | Described in design.md | Principle | Design only |
| R-ARCH-03 | WHERE a partner needs data, the partner SHALL read through the query API with the same tenant scoping and SHALL NOT read the database or the topic. | Described in design.md | Principle | Design only |
| R-ARCH-04 | The design document SHALL state, for each scaling step, the trigger that calls for it: more traffic adds partitions and consumers, slow wide queries add rollups and then a dedicated reader, and roughly 10x volume or long retention replaces the store. | Triggers listed in design.md | Principle | Design only |

Slice count: 34 prototype, 5 part, 11 design only (50 requirements). Changes after phase 2: R-LOAD-03 moved to the prototype (slice rule), R-DATA-11 and R-LOAD-04 added. After the third review: R-VIEW-01, R-VIEW-07 and R-LOAD-04 reworded, R-DATA-11 covers three rollups, R-OPS-07 covers partition upkeep, and R-LOAD-03 moved back to design only (Roberto's decision).

## 3. Assumptions to confirm

| ID | Assumption | Affects |
|---|---|---|
| A-01 | The brief gives about 2 TPS average per client bank, 100-150 TPS typical peak and 2-3 M a day. These do not agree: 50 tenants at 2 TPS around the clock would be about 8.6 M a day. We read 2 TPS as busy-period traffic | R-LOAD-01, sizing |
| A-02 | The dashboard can stay outside card-data (PCI DSS) scope because no card data is captured. The platform's compliance team must confirm | R-DATA-02, R-SEC-04 |
| A-03 | The existing console already provides login and roles, so the prototype uses a role switcher | R-SEC-01, R-SEC-03 |
| A-04 | Infrastructure as code uses whatever tool the platform already has | R-OPS-09 |
| A-05 | Losing events held in memory during a crash is acceptable for an operations view. It is not acceptable for a ledger. A crash during processing leaves no event at all for that message | R-OPS-03, R-AUTH-03 |
| A-06 | The 5 s event-to-screen target comes from a delay budget, not from a stated need. The brief says only "a few seconds". Parts: producer 0.1 s, insert 0.2 s and query up to 1 s (A-07) are fixed; consumer batch wait (0-1 s), poll wait (0-2 s) and cache age (0-1 s, only where the R-LOAD-03 cache is built; it is design only, so the prototype has no cache wait) are random and independent. Simulated with a 2 s poll: median about 3.3 s, p95 about 4.5 s, worst case about 5.3 s, rounded to 6 s for reader lag and network. With a 3 s poll, p95 would be about 5.3 s and miss the target. Confirmed by an independent simulation in the design review. Measured in phase 5. Depends on polling (D-03). With delta polling a poll takes about 30 ms for one viewer, so the 1 s query allowance is kept as the load limit (R-LOAD-04), not as the usual case. Under the 50-tenant load poll p95 was 1.5 s, which exceeds the allowance | R-VIEW-01, Q-01 |
| A-07 | The 1 s p95 target applies to the first load of a page (24 hours, about 6 queries) for one viewer; polls, which fetch the last 5 minutes, have a 250 ms target. Chosen for interactive feel and to fit the 2 s poll interval and the A-06 budget. Measured on a laptop container with 4 CPUs (the Aurora instance class is not known): first loads hold for views filtered only by tenant or vendor (rollups and the `event_time` index); first loads with other filters read events and take up to 2.2 s; every poll holds. Under load, polls hold for 10 mixed views and miss for 50 tenant viewers (R-LOAD-04). See `docs/measurements.md` | R-VIEW-07, R-LOAD-04, D-06 |
| A-08 | Planning figure of about 100 viewers polling every 2 s. Phase 2, with 24-hour polls on 4 CPUs: the database completed about 3.5 pages a second, so 10 distinct views (5 a second) saturated it. After the third review the console polls only the last 5 minutes and reloads 24 hours every 60 s: 10 distinct views were served with poll p95 60 ms; 50 tenant viewers (25 polls and about 0.8 reloads a second) were not (poll p95 1.5 s). A 1 s in-process cache helps only when viewers share a view (74% from the cache for 30 viewers on 10 views in phase 2). Platform operators often share views; tenant users rarely do. Not stated in the brief | R-LOAD-03, R-LOAD-04 |
| A-09 | The platform is subject to the controls normal for financial systems and card processing (PCI DSS and similar): access control by role, encryption, audit logging, limited retention. The brief does not name any compliance regime, so this is our assumption. The design applies these controls to the data it does hold | R-SEC-01 to R-SEC-04, R-OPS-08 |
| A-10 | The brief says "the most active clients" receive about 15 TPS. We model 4 such tenants and 46 at 2 TPS, about 152 TPS, which matches the brief's 100-150 TPS range. The 4 busy tenants carry about 40% of traffic, and two of them can hash to the same Kafka partition | R-LOAD-01, D-02 |
| A-11 | The brief gives each tenant one of 5 EFT vendors, so a vendor problem appears as a group of tenants. The prototype and simulator keep one vendor per tenant. The design allows several vendors per tenant later (R-DATA-09), stated as an extension and not built | R-VIEW-05, R-DATA-09 |
| A-12 | The existing MSK cluster is a typical multi-zone setup: brokers in 3 zones, topics replicated across them, TLS in transit, and authentication per the platform standard. Topic creation, partition count and retention are set through the platform's normal change process. The brief says only that Kafka (MSK) is deployed | D-02, R-OPS-04, R-OPS-08 |
| A-13 | The existing Grafana is self-hosted by the platform team with default settings, in particular a minimum dashboard refresh interval of 5 s (Grafana documentation, `[dashboards] min_refresh_interval`, default 5 s). It receives only low-cardinality metrics through OpenTelemetry. Users sign in through whatever the platform uses, which the design does not depend on because the console does not embed Grafana. A hosted Grafana would change nothing in the design, since no transaction data goes there | D-01, R-OPS-05, R-SEC-05 |
| A-14 | Vendors send network-management heartbeats about every 60 s, so "disconnected" fires after about 3 minutes of silence. The quiet threshold is 10 times the source's average gap between events in the hour before its last event, with a 30 s minimum. The baseline is fixed when the silence starts, so the silence does not raise its own threshold and clear the flag. Heartbeat interval to confirm with the platform | R-VIEW-08 |
| A-15 | The query API runs as a module inside an existing backend service of the platform, which is not part of what we build. The prototype stands in for that service with a small Node HTTP service that hosts only the query API | R-ARCH-01, R-OPS-02 |

Validation: A-06, A-07 and A-08 are targets, not facts. The README reports the measured values next to each one
and says whether the target held. If a target changes, search for its requirement ID and the Q-xx it feeds.

## 4. Out of scope for the prototype

The Slice column marks each requirement. Also left out of the prototype: real ISO 8583 parsing, real login,
alerting, Kubernetes and cloud hosting, OpenTelemetry export, infrastructure as code, staged rollout, scans, the
amount filter, the "quiet" flag, the vendor-silent button, extra charts and the system-error-spike incident. Not measured in phase 2: event-to-screen delay (no pipeline yet). Known limit: 50 tenant viewers miss the poll targets on 4 CPUs (R-LOAD-04).

## 4a. Decisions already made

| Decision | Reason |
|---|---|
| Aurora PostgreSQL stores the events. DynamoDB and other new data stores are left out | R-OPS-01. Filters on any combination, exact percentiles and row-level security fit PostgreSQL. Listed under alternatives in design.md |
| The BIN is not captured, not even for unroutable events | R-DATA-02 excludes full and partial card numbers. Operators investigate an unroutable BIN with the platform's existing authorized tools |
| "Source system" in the brief is the EFT vendor that sent the message | The brief calls the EFT vendor systems "the sources of the ISO 8583 traffic". The vendor field carries it (R-DATA-01) |
| A tenant sees only its own vendor's up or down status. Platform operators see all vendors, tenant ranking, unroutable traffic and drop counts | Design review finding 6, decided by Roberto (R-VIEW-10) |
| R-VIEW-07 applies to one viewer; concurrent views are reported as a capacity figure (R-LOAD-04), not as a latency target | Phase 2: 10 distinct views miss on 4 and on 8 CPUs, with and without rollups and cache. Decided by Roberto |
| An index on `(event_time DESC, event_id DESC)` is added for the transaction list | Phase 2: 0.8 s to 10 ms for the operator list, 150 MB at 3 M rows. Approved by Roberto |
| The latency histogram is a separate, narrower table without the outcome-class dimension | Phase 2 experiment, approved by Roberto: operator page p95 0.56 s to 0.37 s, tables 137 MB to 104 MB (D-06) |
| The first load of a view with any filter other than tenant or vendor may miss 1 s on 4 CPUs | Accepted by Roberto after phase 2, widened after the third review to every such filter (family alone, outcome class, minimum latency): it reads events by the Q-02 rule (R-VIEW-07). Measured up to 2.2 s p95 |
| The console polls the last 5 minutes and reloads the full 24 hours every 60 s with jitter, in the background | Third review, approved by Roberto: polling 24 hours every 2 s for 50 tenants completed 7.2 of 25 pages a second (D-03) |
| Breakdowns show "last 5 min" (each poll) and "24 h" (each reload, about 70 s) | Roberto's decision after the third review (R-VIEW-01) |
| All views use mergeable latency histograms per minute, including views that read events | Needed so polls and reloads merge; error up to about 8% for whole-window figures (R-DATA-04, D-07) |
| A third rollup, counts by minute, tenant, vendor, family and outcome class, authorization and financial only, serves the family breakdown | Third review, approved by Roberto. The phase 2 rollup page returned no family breakdown (D-06) |
| Minute coverage is computed only for the requested window; an instance run is expected from its `started_at` | Third review, approved by Roberto with the `started_at` rule (D-07) |
| Partition upkeep runs as the owner through two guarded functions that the ingest role may execute | Third review, approved by Roberto with a five-table allowlist and a 24-hour drop guard (D-04) |
| The 50-tenant load test missed its poll targets; recorded as a known limit, targets unchanged | Last measurement round, by Roberto's rule (R-LOAD-04) |
| Each viewer's first reload is at a random point in its first 60 s, then every 60 s with 10% jitter. Untested until phase 5 | Roberto's decision after the third round, so viewers who open together do not reload together (D-03) |
| The 1 s cache (R-LOAD-03) is design only | Roberto overrode the slice rule after the third round: it does not help distinct views |

## 5. Open questions

| ID | Question | Decided in |
|---|---|---|
| Q-01 | Polling or server-sent events for refresh | Decided: D-03 |
| Q-02 | Whether rollups are needed | Decided: D-06. The rule triggered in phase 2 |
| Q-03 | Kafka partition key | Decided: D-02 |
| Q-04 | Why not embed the existing Grafana | Decided: D-01 |
| Q-05 | Partition management: pg_partman or hand-written | Decided: D-04 |
