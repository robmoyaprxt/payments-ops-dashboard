# Tasks: payments operations dashboard, thin slice

Status: draft 2 (phase 3), approved by Roberto. Builds the slice approved in `design.md` section 6 and nothing else.
Requirement IDs are from `requirements.md` draft 7; decisions (D-xx) from `design.md` draft 6.

Order: live traffic on the screen first (tasks 1 to 6), then breakdowns, filters and drill-down (7 to 9), then the
incident buttons and extra charts (10 and 11), then the six tests of design section 6 (12 to 15).

**Cut order if time runs out:** task 11 (extra charts) first, then task 10 (incident buttons). Tasks 12 to 15 are the
six tests and are never cut. No other task is a cut candidate: each carries a requirement the tests depend on.

**Reuse from phase 2:**
- `db/schema/` as the schema, unchanged.
- The page queries and the API response builder (`bench/src/queries.ts`) and the per-request scope (`bench/src/db.ts`)
  move into the query API. The rollup upsert (`bench/src/background.ts`) moves into ingest. The merge logic
  (`bench/src/client.ts`, `ViewState`) moves into the console.
- `bench/` then imports these modules, so the harness and the product run the same SQL and the same merge rule.

## Settled in phase 3 (the two open items in design section 5)

**Kafka client for Node.js: Confluent's JavaScript client, `@confluentinc/kafka-javascript`** (D-05).
- **Maintenance:** maintained by Confluent. Version 1.11.1 was published on npm on 2026-12-03 and bundles librdkafka 2.16.0. It offers a promisified API that is compatible with KafkaJS ([npm registry](https://registry.npmjs.org/@confluentinc/kafka-javascript/latest), [releases](https://github.com/confluentinc/confluent-kafka-javascript/releases), [overview](https://docs.confluent.io/kafka-clients/javascript/current/overview.html)).
- **Meets D-05:** the client wraps librdkafka, so network work runs on native threads, off the event loop.
- **Node support:** prebuilt binaries for Node 22, 23, 24 and 26 on Linux x64/arm64 (glibc and musl), macOS arm64 and Windows x64. macOS on Intel is best effort only ([README, Requirements](https://github.com/confluentinc/confluent-kafka-javascript)). This laptop is Intel, so the Node services run in Linux containers (task 1).
- **Consumer note:** the callback consumer's `consume()` uses libuv worker threads, 4 by default, so ingest uses the promisified consumer or batched `consume(n)` ([overview](https://docs.confluent.io/kafka-clients/javascript/current/overview.html)).
- **Why not KafkaJS:**
  - The last release is 2.2.4, published 2023-02-27 ([npm registry](https://registry.npmjs.org/kafkajs/latest)).
  - In August 2023 its maintainers asked for new maintainers ([issue #1603](https://github.com/tulios/kafkajs/issues/1603)).
  - It encodes and handles network replies in JavaScript, on the event loop D-05 protects.
- **MSK (design only):** IAM authentication works through SASL/OAUTHBEARER with AWS's JavaScript token signer ([AWS MSK guide](https://docs.aws.amazon.com/msk/latest/developerguide/configure-clients-for-iam-access-control.html), [signer](https://github.com/aws/aws-msk-iam-sasl-signer-js)). The prototype uses a local broker without authentication.

**TimescaleDB on Aurora: not offered.**
- AWS's list of extensions supported on Aurora PostgreSQL has no TimescaleDB entry for any major version, including 17.12 ([AWS, Extensions supported for Aurora PostgreSQL](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraPostgreSQLReleaseNotes/AuroraPostgreSQL.Extensions.html), checked 2026-12-29).
- An AWS community comparison of the RDS and Aurora allowlists says the same ([AWS Builder Center](https://builder.aws.com/content/3NEwLiIZFPyaiPJ3U3vd7iSqMDu/just-use-postgres-on-rds-what-the-extension-allowlist-takes-away)).
- The claim in design section 3 stands.
- The same list shows pg_partman 5.5.0 on Aurora PostgreSQL 17.12, the release with the security fixes D-04 mentions. This does not change D-04, whose reason is the cluster change, not the version.

## Tasks

- [ ] 1. Repository layout and local stack
  - Five folders, one job each: `contract/`, `capture/`, `ingest/`, `api/`, `console/`, plus `simulator/` (the stand-in connector). Dependencies only in the allowed direction.
  - Docker Compose with:
    - PostgreSQL 17, with the bench settings and `db/schema` applied.
    - Kafka in KRaft mode, with topic `txn-metrics`: 6 partitions and short retention.
    - The Node services on Linux images (the Kafka client's prebuilt binaries).
  - One start command.
  - _Requirements: R-ARCH-01, R-OPS-01, R-OPS-02, R-OPS-08, R-SEC-05_
  - Done when:
    - The start command brings everything up, applies the schema and creates the topic with 6 partitions.
    - A test message goes through the Confluent client in a container and back.
    - No configuration names an external destination.
  - Depends on: nothing.

- [ ] 2. Event contract
  - Event and health-event types with a schema version.
  - The allowlist of fields.
  - Message class from the MTI.
  - Per-vendor outcome-code mapping from a configuration file, where an unknown code becomes `unmapped`.
  - A card-number guard that rejects or strips the event.
  - _Requirements: R-DATA-01, R-DATA-02, R-DATA-05, R-DATA-07 (version field), R-DATA-08, R-DATA-10, R-SEC-06_
  - Done when unit tests show:
    - A new source field is not copied.
    - A card number is rejected or stripped.
    - An unknown code maps to `unmapped`.
    - Each MTI maps to its message class.
  - Depends on: 1.

- [ ] 3. Simulator and capture module
  - **Simulator:** one connector instance, 4 tenants at 15 TPS and 46 at 2 TPS (about 152 TPS), one vendor per tenant, the phase 2 mix of messages, outcomes and latencies, heartbeats every 60 s, and timeouts with no response.
  - **Capture buffer:** capture copies the allowlisted fields into a preallocated buffer of 10,000 events and counts drops.
  - **Producer loop:** every 50 ms or every 500 events, the loop serializes one batch, sends it with the key from D-02, and yields to the event loop.
  - **Health events:** one every 5 s, in a reserved slot.
  - **Switch:** a global capture on/off switch for the baseline.
  - _Requirements: R-AUTH-01, R-AUTH-02, R-AUTH-03, R-AUTH-04 (global switch only), R-OPS-06 (part), R-OPS-11 (part), D-02, D-05_
  - Done when:
    - About 152 events a second and a health event every 5 s arrive on the topic.
    - Keys follow D-02.
    - The drop counter stays at 0.
    - Event-loop delay is logged with capture on and off.
  - Depends on: 2.

- [ ] 4. Ingest consumer
  - **Batching:** batches of about 1 s, using the promisified consumer.
  - **Inserts:** `INSERT ... ON CONFLICT DO NOTHING RETURNING`, with the three rollups updated in the same statement.
  - **Heartbeats and health events:** heartbeats move `vendor_link` forward only (`GREATEST`); health events go into `instance_health`.
  - **Event-time rule (D-04):** events that are too old, or more than 5 minutes in the future, are counted and dropped. If an event falls in the window but has no partition, the consumer stops without committing and alerts.
  - **Commits:** offsets are committed only after the database commit.
  - **Partition upkeep:** every 10 minutes, under an advisory lock, through the `db/schema/003` functions.
  - _Requirements: R-DATA-03, R-DATA-11, R-OPS-03, R-OPS-07, R-OPS-08, R-VIEW-08 (heartbeats), D-04, D-06_
  - Done when:
    - Live events reach `txn_event` and the rollups, and `npm run rollupcheck` passes on live data.
    - Restarting ingest during traffic leaves the counts correct.
    - An upkeep run is logged.
  - Depends on: 3.

- [ ] 5. Query API
  - **Process:** a small Node HTTP service, standing in for the existing backend service that hosts the query API (A-15).
  - **Session:** a stub session stands in for login (A-03), carrying the role (a tenant id, or platform).
  - **Tenant rule:** the tenant comes from the session. A request naming another tenant gets 403 and is logged.
  - **Endpoint:** `GET /page?mode=full|poll` with the filters, running the moved page queries in read-only transactions with `SET LOCAL` scope and the 5 s statement timeout.
  - **Derived status:**
    - data age;
    - vendor connected, disconnected or unknown;
    - each minute's coverage state (complete, partial or no data), from `minute_coverage` and the events present;
    - zero lines for silent registry pairs.
  - _Requirements: A-15, R-SEC-01, R-SEC-02, R-SEC-03, R-DATA-04, R-DATA-06, R-VIEW-05, R-VIEW-06, R-VIEW-08 (part), R-VIEW-09, R-VIEW-10, R-OPS-07_
  - Done when:
    - A tenant gets its own page in both modes, and naming another tenant returns 403 with a log line.
    - The platform scope sees every tenant and the events with no tenant.
    - `npm run checks` passes against the moved queries.
  - Depends on: 4.

- [ ] 6. Console page with live traffic (milestone: live traffic on the screen)
  - **Page:** a Next.js page with a role switcher.
  - **Polling (D-03):**
    - a full load on open;
    - a poll of the last 5 minutes every 2 s ±10%, timed from the start of each request, skipping a tick while busy and pausing while the tab is hidden;
    - background reloads, the first at a random point in the first 60 s and then every 60 s ±10%;
    - responses merged with `ViewState`.
  - **Shown:** volume per minute by outcome class, approval rate and failure rate with both definitions, p50/p95/p99, data age, minute coverage (zero only in complete minutes) and vendor status.
  - _Requirements: R-VIEW-01, R-VIEW-04 (figures), R-VIEW-06, R-VIEW-09, R-VIEW-10, R-DATA-05, R-DATA-10_
  - Done when:
    - With the simulator running, a new event appears in the charts and totals within 5 s.
    - The tenant view shows only its own tenant, its own vendor's status and no drop counts.
    - The operator view shows everything.
  - Depends on: 5.

- [ ] 7. Breakdowns
  - Breakdowns by vendor, outcome class and family, and by tenant for operators only.
  - Each shows "last 5 min" and "24 h", plus the time of the last reload.
  - Reversals and advices appear as separate counts.
  - Operators also see unroutable traffic, drop counts and instance health.
  - _Requirements: R-VIEW-01 (breakdowns), R-VIEW-04, R-VIEW-10, R-DATA-06, R-DATA-10_
  - Done when:
    - The "24 h" figures equal the breakdowns from the events, as checked by `rollupcheck`.
    - The tenant view has no tenant breakdown, no unroutable traffic and no drop counts.
  - Depends on: 6.

- [ ] 8. Filters
  - Filters on tenant (platform only), vendor, message type, family, outcome class, outcome code, minimum latency and time range within the 24 hours.
  - The filters are kept in the URL.
  - A filter change triggers a full load.
  - Tenant and vendor filters read the rollups; any other filter reads events (D-06).
  - _Requirements: R-VIEW-02, R-VIEW-07, D-06_
  - Done when:
    - Each filter, and one combination of all of them, gives counts equal to a direct SQL count (the bench `checks` page-count test extended to every filter).
    - A filter change shows the full load, then polls resume.
  - Depends on: 7.

- [ ] 9. Drill-down
  - Clicking a chart segment or a breakdown row opens the transaction list with those filters.
  - The list shows 100 rows at a time, paged by `(event_time, event_id)`.
  - Transactions are identified by internal id only.
  - _Requirements: R-VIEW-03, R-SEC-06_
  - Done when:
    - From the operator page, 2 clicks reach the matching rows.
    - The second page has no duplicates and no gaps.
    - No column carries card or customer identity.
  - Depends on: 8.

- [ ] 10. Incident buttons: vendor slowdown and vendor silent (**cut second**)
  - Simulator controls, operator only. Slowdown raises one vendor's latency; silent stops one vendor's traffic and heartbeats.
  - _Requirements: R-VIEW-05, R-VIEW-08 (disconnected)_
  - Done when:
    - Slowdown raises that vendor's p95 on the page within about 5 s.
    - Silent shows that vendor's tenants at zero in complete minutes and the vendor as disconnected after 3 heartbeat intervals (about 3 minutes).
  - Depends on: 6 (and 3).

- [ ] 11. Extra charts (**cut first**)
  - Charts for the breakdowns (the tables from task 7 stay) and per-vendor latency lines.
  - _Requirements: none beyond R-VIEW-04, which tasks 6 and 7 already meet_
  - Done when: the charts match the tables they draw.
  - Depends on: 7.

- [ ] 12. Test 1: Kafka stopped (never cut)
  - Stop Kafka for 2 minutes during traffic, then restart it.
  - _Requirements: R-AUTH-02, R-AUTH-03, R-OPS-03, R-OPS-11, R-VIEW-08, R-VIEW-09_
  - Done when, with the results written in the README:
    - p99 authorization latency stays within the R-AUTH-01 margin of a run with Kafka up.
    - Drops are counted.
    - The outage shows "no data".
    - Minutes whose buffered events arrived after recovery show "partial", never zero.
    - Vendors show unknown, not disconnected.
  - Depends on: 6.

- [ ] 13. Tests 2, 3 and 5: isolation, replay, card data (never cut)
  - Test 2: tenant A asking for tenant B through the API gets 403 and a log line, and a query without scope returns zero rows.
  - Test 3: replaying a consumed batch (offsets reset) changes no count in events or rollups.
  - Test 5: an event with a card number is rejected or stripped before Kafka.
  - _Requirements: R-SEC-01, R-SEC-02, R-DATA-03, R-DATA-11, R-DATA-02_
  - Done when: all three pass, with the results written in the README.
  - Depends on: 5 (test 2), 4 (test 3), 3 (test 5).

- [ ] 14. Test 4: page time, load and event-to-screen delay (never cut)
  - **One viewer and the 10 mixed views:** run `npm run page:rollup` and `npm run soak:rollup` on 3 M rows. These are the R-VIEW-07 and R-LOAD-04 targets as set; no target changes.
  - **50-tenant run:** run `npm run soak:tenants` with the reload schedule of D-03 (first reload at a random point in the first 60 s). This is the schedule untested since phase 2. Also record each query's time for first loads, which phase 2 did not.
  - **Event-to-screen delay:** marked events from the simulator, seen through API polls, against A-06 (p95 at most 5 s).
  - _Requirements: R-VIEW-01, R-VIEW-07, R-LOAD-01, R-LOAD-04, A-06_
  - Done when the README reports each figure next to its target, met or missed, with the phase 2 figures alongside.
  - Depends on: 6 (and 4 for the delay).

- [ ] 15. Test 6: 750 TPS burst (never cut)
  - Run the simulator at 5 times the peak for 60 s, then return to normal.
  - _Requirements: R-LOAD-02, R-AUTH-01, R-AUTH-03_
  - Done when, with the results written in the README:
    - p99 authorization latency and event-loop delay (`monitorEventLoopDelay`) are within the R-AUTH-01 criterion of the capture-off baseline.
    - Drops, if any, are counted.
    - Lag returns to normal without manual action.
  - Depends on: 3, 4.

## Not in these tasks (design only, per the Slice column)

These have no code in the prototype:
- per-tenant capture flags;
- several vendors per tenant;
- the 1 s cache;
- the drill-down audit entry;
- the quiet flag;
- flush on shutdown;
- per-partition health events;
- OpenTelemetry export;
- the staged rollout;
- the separate consumer deployment with replicas;
- the reader instance.
