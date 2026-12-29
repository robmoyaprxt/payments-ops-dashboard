# Requirements: payments operations dashboard

Status: draft 3 (EARS syntax, after critical review). Every requirement has an ID. `design.md` decisions, `tasks.md` items and the proofs cite these IDs.
Changing a requirement means searching for its ID and revisiting each place that cites it.

Source tags: **Brief** (stated in the assignment), **Principle** (an architecture rule we adopted),
**Assumption** (our choice, to be confirmed with the platform owner).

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

| ID | Requirement | Acceptance check | Source |
|---|---|---|---|
| R-AUTH-01 | The capture module SHALL limit its synchronous work on the authorization path to copying the allowlisted fields into the buffer, and SHALL leave serialization and sending to the background producer. | p99 authorization latency with capture on is within 1 ms of a baseline run with capture off. Reference: decisions typically under 500 ms | Brief |
| R-AUTH-02 | IF Kafka, the database or the consumer is unavailable, THEN the connector SHALL continue to process authorizations with unchanged results. | Stop each dependency in turn: authorizations continue, latency unchanged | Brief |
| R-AUTH-03 | WHEN an authorization response has been sent, the capture module SHALL hand the event to a bounded in-memory buffer, and IF the buffer is full, THEN the capture module SHALL drop the new event and increment a dropped-events counter. | Buffer limit 10,000 events per instance: about 66 s of Kafka outage in the worst case where all 150 TPS go through one instance, longer when traffic is spread. Dropped count is visible | Principle |
| R-AUTH-04 | WHILE the capture flag is off for a tenant, the capture module SHALL emit no events for that tenant. | Flag changes take effect without a redeploy | Principle |

### Data and correctness

| ID | Requirement | Acceptance check | Source |
|---|---|---|---|
| R-DATA-01 | The capture module SHALL include in each event only these allowlisted fields: event id, time, tenant, vendor (the source system the message arrived from), message type, family, outcome code and class, amount, currency, latency, instance and schema version, and SHALL exclude every other field. | A new field in the source message does not appear in the event | Principle |
| R-DATA-02 | The capture module SHALL NOT capture card number (full or partial), track data, PIN data, CVV, cardholder name, account number or the raw message, and IF an event contains a card number, THEN the capture module SHALL reject or strip it. | Test event with a card number is rejected or stripped. The BIN is not captured either: events for unroutable BINs carry vendor, time and outcome only (see A-02, A-09) | Principle |
| R-DATA-03 | WHEN the ingest service receives an event whose event id already exists, the ingest service SHALL ignore it and leave all counts unchanged. | Replaying a batch changes no count. The unique key is (event id, event time), because PostgreSQL requires the partition column in a unique key on a partitioned table. The event time is set once at capture and never recomputed | Principle |
| R-DATA-04 | The query API SHALL compute percentiles from exact events or from mergeable histograms and SHALL NOT average percentiles. | p50/p95/p99 match a direct computation on the raw rows | Principle |
| R-DATA-05 | The query API SHALL report business declines (such as insufficient funds) and system or format failures as separate outcome classes. | Separate classes in every view and never one combined rate | Principle |
| R-DATA-06 | WHEN an event has no tenant (heartbeats, unroutable BINs), the query API SHALL return it to platform operators only. | Absent from every tenant query | Principle |
| R-DATA-07 | The event contract SHALL carry a schema version and SHALL change only by adding optional fields, and a breaking change SHALL use a new version. | Old and new producers and consumers run together during a deploy | Principle |
| R-DATA-08 | WHEN the capture module receives a vendor outcome code, it SHALL map it to a common outcome class using configuration. | Adding a vendor changes no downstream code | Principle |
| R-DATA-09 | The event model, storage and queries SHALL treat tenant and vendor as independent dimensions, so a tenant can use more than one vendor. | Design only. The prototype keeps one vendor per tenant, as the brief states, and no schema constraint or query ties a tenant to a vendor (see A-11) | Principle |
| R-DATA-10 | The query API SHALL compute volume, approval rate and latency from authorization and financial requests only, SHALL report reversals and advices as separate counts, and SHALL exclude network-management messages (heartbeats) from transaction figures. | A reversal does not raise volume or approval rate. Heartbeats appear only in vendor connection status (R-VIEW-08) | Brief |

### Freshness and views

| ID | Requirement | Acceptance check | Source |
|---|---|---|---|
| R-VIEW-01 | WHILE the console is open, it SHALL show the rolling last 24 hours with each event visible within 5 s of its event time. | Event-to-screen delay at most 5 s at p95, and about 6 s in the worst case (see A-06) | Brief, Assumption |
| R-VIEW-02 | WHEN a user applies filters on tenant (platform scope only), vendor, message type, outcome class or time range, the query API SHALL return only results that match all of them. | Any combination returns correct results | Brief |
| R-VIEW-03 | WHEN a user selects a chart segment or breakdown row, the console SHALL show the list of matching individual transactions. | Reachable in no more than 2 steps | Brief |
| R-VIEW-04 | The console SHALL display volume, approval rate, failure rate and p50/p95/p99 latency, with breakdowns by vendor and by outcome. | Each figure present | Brief |
| R-VIEW-05 | IF a vendor or tenant has sent no events in a time bucket, THEN the console SHALL show zero for that bucket and SHALL NOT omit the vendor or tenant. | Expected tenant and vendor pairs come from a configuration registry, not from observed traffic (see A-11) | Principle |
| R-VIEW-06 | The console SHALL display the data age and the dropped-event count at all times. | Always visible on screen | Principle |
| R-VIEW-07 | WHEN a filtered query over 24 hours of data (3 M rows, the upper bound of daily volume) is run, the query API SHALL respond within 1 s. | p95 under 1 s (see A-07, to be measured) | Assumption |
| R-VIEW-08 | IF a vendor's heartbeats stop for 3 expected intervals, THEN the console SHALL flag the vendor as disconnected, and IF a vendor or tenant sends no traffic for longer than its quiet threshold while heartbeats continue, THEN the console SHALL flag it as quiet. | The two flags are distinct: disconnected means the link is down, quiet may be normal at night. Thresholds per A-14. Tested with the vendor-silent incident | Principle |

### Access and security

| ID | Requirement | Acceptance check | Source |
|---|---|---|---|
| R-SEC-01 | WHEN a tenant user requests data, the query API SHALL take the tenant from the session, SHALL ignore any tenant in the request, and SHALL return only that tenant's data. | Tenant A asking directly for tenant B's data gets nothing | Brief |
| R-SEC-02 | IF a database query has no tenant scope, THEN the database SHALL return no rows (row-level security). | Tests: a query without scope returns zero rows. Platform operators read all rows only through an explicit platform policy. The tenant setting is scoped to the transaction (`SET LOCAL`), so a pooled connection never carries one request's tenant into another. The table uses `FORCE ROW LEVEL SECURITY`, so the table owner is not exempt | Principle |
| R-SEC-03 | WHEN a platform operator requests data, the query API SHALL allow all tenants and events with no tenant. | Role-based | Brief |
| R-SEC-04 | The system SHALL encrypt data in transit and at rest, and WHEN a user opens a drill-down, the query API SHALL record an audit entry. | Audit entry exists for each drill-down (see A-09) | Principle |
| R-SEC-05 | The system SHALL NOT send transaction data to an external SaaS. | No external destination in configuration | Brief |
| R-SEC-06 | The console SHALL identify a transaction by internal transaction id and SHALL NOT show card or customer identity fields. | No such fields in any view | Principle |

### Operations and platform fit

| ID | Requirement | Acceptance check | Source |
|---|---|---|---|
| R-OPS-01 | The solution SHALL use the already-deployed Aurora PostgreSQL, Redis/Valkey, Kafka (MSK) and OpenTelemetry to Grafana, and SHALL NOT add a new data system. | No other data system in the design or the prototype | Brief |
| R-OPS-02 | The solution SHALL be implemented as modules inside existing services, in TypeScript/Node.js with Next.js/React for the UI. | No new service | Brief |
| R-OPS-03 | WHEN an instance restarts, it SHALL resume using only Kafka offsets, and the loss of events held in memory SHALL be accepted and documented (A-05). | Restart during traffic: counts stay correct, loss limited to the buffer | Brief |
| R-OPS-04 | The consumer SHALL run as two or more replicas across zones, and IF it lags or stops, THEN authorization SHALL be unaffected. | Stop the consumer: authorization unaffected | Principle |
| R-OPS-05 | WHERE long-term trends are needed, the system SHALL send low-cardinality metrics to OpenTelemetry for Grafana. | Design only in the prototype | Brief |
| R-OPS-06 | The pipeline SHALL report events captured, events dropped, consumer lag, event-to-screen delay and query time, and SHALL write structured logs with ids and no payloads. | No log line per transaction on the auth path | Principle |
| R-OPS-07 | The query API SHALL use a separate schema and connection pool, statement timeouts and a reader, and the store SHALL expire data by dropping partitions rather than deleting rows. | Configuration present and checked | Principle |
| R-OPS-08 | The store SHALL keep 24 hours of events and the Kafka topic SHALL use a short retention. | Older partitions are gone | Assumption |
| R-OPS-09 | The release SHALL follow this order: additive migration, consumer, API and UI, then capture behind the flag, and capture SHALL first be enabled for one tenant. | Documented rollout | Principle |
| R-OPS-10 | WHEN an instance receives a termination signal, the capture module SHALL stop accepting new events and SHALL flush its buffer to Kafka within the shutdown grace period. | Deploys and scale-downs lose no events. Only crashes lose buffered events (A-05) | Principle |

### Load

| ID | Requirement | Acceptance check | Source |
|---|---|---|---|
| R-LOAD-01 | WHILE traffic is 150 TPS sustained, the system SHALL drop no events and show no growing lag. | 0 dropped, lag stable, with one tenant at 15 TPS and the rest at about 2 TPS (see A-10) | Brief |
| R-LOAD-02 | WHEN traffic bursts to 5x peak, the system SHALL keep authorization unaffected, count dropped events, and recover without manual action. | Test at 750 TPS | Principle |
| R-LOAD-03 | WHILE many viewers poll, each query API instance SHALL answer repeated identical requests from an in-process cache valid for 1 s, keyed by tenant scope and filters. | Database queries are bounded by API instances times distinct views, not by viewer count (see A-08) | Principle |

### Architecture shape

| ID | Requirement | Acceptance check | Source |
|---|---|---|---|
| R-ARCH-01 | The solution SHALL consist of five parts with one job each (contract, capture, ingest, query API, console), and capture and ingest SHALL communicate only through the Kafka event contract. | Separate folders, dependencies only in the allowed direction | Principle |
| R-ARCH-02 | WHERE a new consumer is added (alerting, fraud, reporting), it SHALL use its own consumer group and SHALL NOT require any change to the connector. | Design only | Principle |
| R-ARCH-03 | WHERE a partner needs data, the partner SHALL read through the query API with the same tenant scoping and SHALL NOT read the database or the topic. | Design only | Principle |
| R-ARCH-04 | The design document SHALL state, for each scaling step, the trigger that calls for it: more traffic adds partitions and consumers, slow wide queries add rollups and then a dedicated reader, and roughly 10x volume or long retention replaces the store. | Triggers listed in design.md | Principle |

## 3. Assumptions to confirm

| ID | Assumption | Affects |
|---|---|---|
| A-01 | The brief gives about 2 TPS average per client bank, 100-150 TPS typical peak and 2-3 M a day. These do not agree: 50 tenants at 2 TPS around the clock would be about 8.6 M a day. We read 2 TPS as busy-period traffic | R-LOAD-01, sizing |
| A-02 | The dashboard can stay outside card-data (PCI DSS) scope because no card data is captured. The platform's compliance team must confirm | R-DATA-02, R-SEC-04 |
| A-03 | The existing console already provides login and roles, so the prototype uses a role switcher | R-SEC-01, R-SEC-03 |
| A-04 | Infrastructure as code uses whatever tool the platform already has | R-OPS-09 |
| A-05 | Losing events held in memory during a crash is acceptable for an operations view. It is not acceptable for a ledger | R-OPS-03 |
| A-06 | The 5 s event-to-screen target comes from a delay budget, not from a stated need. The brief says only "a few seconds". Parts: producer 0.1 s, insert 0.2 s and query up to 1 s (A-07) are fixed; consumer batch wait (0-1 s), poll wait (0-2 s) and cache age (0-1 s) are random and independent. Simulated with a 2 s poll: median about 3.3 s, p95 about 4.5 s, worst case about 5.3 s, rounded to 6 s for reader lag and network. With a 3 s poll, p95 would be about 5.3 s and miss the target. Measured in phase 5. Depends on polling (D-03) | R-VIEW-01, Q-01 |
| A-07 | The 1 s p95 query target is chosen for interactive feel and to fit inside the 2 s poll interval and the A-06 budget. It is a guess until measured. The result decides whether rollups are needed (Q-02), so the target is fixed before the load test. Hardware in the prototype (local container) differs from Aurora | R-VIEW-07, Q-02 |
| A-08 | Planning figure of about 100 viewers polling every 2 s. One page refresh needs about 5 queries (volume, approval rate, percentiles, breakdowns, transaction list), so up to about 250 queries a second without a cache. The 1 s cache in each API instance caps each distinct view at 5 queries a second per instance. Platform operators often share views; tenant users rarely do, so the real figure depends on the mix and is measured. Not stated in the brief | R-LOAD-03 |
| A-09 | The platform is subject to the controls normal for financial systems and card processing (PCI DSS and similar): access control by role, encryption, audit logging, limited retention. The brief does not name any compliance regime, so this is our assumption. The design applies these controls to the data it does hold | R-SEC-01 to R-SEC-04, R-OPS-08 |
| A-10 | The busiest client receives about 15 TPS, roughly 10% of peak traffic (brief). One tenant can therefore dominate a Kafka partition if tenant id is the key | R-LOAD-01, Q-03 |
| A-11 | The brief gives each tenant one of 5 EFT vendors, so a vendor problem appears as a group of tenants. The prototype and simulator keep one vendor per tenant. The design allows several vendors per tenant later (R-DATA-09), stated as an extension and not built | R-VIEW-05, R-DATA-09 |
| A-12 | The existing MSK cluster is a typical multi-zone setup: brokers in 3 zones, topics replicated across them, TLS in transit, and authentication per the platform standard. Topic creation, partition count and retention are set through the platform's normal change process. The brief says only that Kafka (MSK) is deployed | D-02, R-OPS-04, R-OPS-08 |
| A-13 | The existing Grafana is self-hosted by the platform team with default settings, in particular a minimum dashboard refresh interval of 5 s (Grafana documentation, `[dashboards] min_refresh_interval`, default 5 s). It receives only low-cardinality metrics through OpenTelemetry. Users sign in through whatever the platform uses, which the design does not depend on because the console does not embed Grafana. A hosted Grafana would change nothing in the design, since no transaction data goes there | D-01, R-OPS-05, R-SEC-05 |
| A-14 | Vendors send network-management heartbeats about every 60 s, so "disconnected" fires after about 3 minutes of silence. The quiet threshold is 10 times a vendor's or tenant's average gap between events over the last hour, with a 30 s minimum, so a busy vendor is flagged quickly and a small tenant at night is not. Heartbeat interval to confirm with the platform | R-VIEW-08 |

Validation: A-06, A-07 and A-08 are targets, not facts. The README reports the measured values next to each one
and says whether the target held. If a target changes, search for its requirement ID and the Q-xx it feeds.

## 4. Out of scope for the prototype

Real ISO 8583 parsing, real login, alerting, Kubernetes and cloud hosting, OpenTelemetry export, infrastructure as
code, staged rollout and scans. These are covered in the design only (R-OPS-05, R-ARCH-02, R-ARCH-03).

## 4a. Decisions already made

| Decision | Reason |
|---|---|
| Aurora PostgreSQL stores the events. DynamoDB and other new data stores are left out | R-OPS-01. Filters on any combination, exact percentiles and row-level security fit PostgreSQL. Listed under alternatives in design.md |
| The BIN is not captured, not even for unroutable events | R-DATA-02 excludes full and partial card numbers. Operators investigate an unroutable BIN with the platform's existing authorized tools |
| "Source system" in the brief is the EFT vendor that sent the message | The brief calls the EFT vendor systems "the sources of the ISO 8583 traffic". The vendor field carries it (R-DATA-01) |

## 5. Open questions

| ID | Question | Decided in |
|---|---|---|
| Q-01 | Polling or server-sent events for refresh | Decided: D-03 |
| Q-02 | Rollup grain (leaning 1 minute), and whether rollups are needed at all. Measure first | design.md, after load test |
| Q-03 | Kafka partition key | Decided: D-02 |
| Q-04 | Why not embed the existing Grafana | Decided: D-01 |
| Q-05 | Partition management: pg_partman or hand-written | Decided: D-04 |
