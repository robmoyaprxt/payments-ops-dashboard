# Design review, end of phase 1

Reviewer: Claude Code (Claude Opus 5.6), 2026-12-29. Reviewed: `requirements.md` draft 3 and `design.md` draft 2 at
commit bbc795b, against the brief. Findings are proposals. Roberto accepts or rejects each one.

## Must fix before the spec

| # | Finding | Where | Suggested fix |
|---|---|---|---|
| 1 | **A pipeline failure looks like a traffic drop.** The dropped-event count lives in connector memory and is sent only to OpenTelemetry, so the console has no way to show it. Empty buckets are shown as zero, so a Kafka outage appears as banks going silent. The "as of" time on a response does not show whether ingestion is alive | R-VIEW-05, R-VIEW-06, D-03, diagram | Each connector instance sends a small health event (instance, captured, dropped) every few seconds through the same topic. Data age is the age of the newest health event. Buckets not covered by health events show "no data", not zero. Drops are reported once Kafka recovers |
| 2 | **The worst failures are never captured.** Capture runs only "when an authorization response has been sent". A timeout, a crash in processing or a vendor disconnect sends no response, so it leaves no event. Read literally, reversals, advices and heartbeats are not covered either | R-AUTH-03, design section 1 | Capture when any message finishes, whatever the result, including "no response sent". Add a timeout / no-response outcome class |
| 3 | **D-04 contradicts itself, and one reading loses data silently.** Events outside the created partitions are "counted and dropped", but if maintenance stops, "inserts fail" and Kafka keeps the events. Once premade partitions run out, current events are also outside the range | D-04 | Decide by event time against the clock. Older than 24 h or far in the future: count and drop. Inside the valid window with no partition: create it, or stop and do not commit |
| 4 | **The central decision has no decision record.** Kafka plus individual events in PostgreSQL is the main argument, but D-01 to D-04 cover smaller choices. There is also no event table, index, outcome-class mapping or aggregate model. The brief says how to model and aggregate the data "is part of your design" | design.md | Add a decision on Kafka and PostgreSQL with costs, and a data model section |
| 5 | **Filters miss attributes the brief names.** Family, outcome code, amount and latency are captured but cannot be filtered. There is no breakdown by tenant for platform operators, or by family | R-VIEW-02, R-VIEW-04 | Add family, outcome code and minimum latency filters, and breakdowns by tenant (platform only) and family. Amount can be deferred, stated as a scope decision |
| 6 | **The two audiences are treated as an access rule, not as two views.** The page "always shows" each vendor's connection status, but heartbeats have no tenant and are platform-only | Design section 1, R-DATA-06, R-VIEW-08 | State what each audience sees. Suggestion: a tenant sees only its own vendor's up/down status; operators see all vendors, tenant ranking, unroutable traffic and drop counts |

## Must settle with the phase 2 measurement

| # | Finding | Suggested fix |
|---|---|---|
| 7 | **One fast query does not prove the main claim.** A page needs about 5 queries every 2 s, and each distinct view repeats them. Exact percentiles over 3 M rows need a sort that PostgreSQL does not run as a parallel aggregate, so the unfiltered platform view may well miss 1 s. This is a prediction, not a measurement | Measure the full 5-query page, alone and with about 10 distinct views at once. Fix the rule first: if the wide view misses 1 s, wide views use 1-minute rollups with latency histograms and drill-down reads events |

## Should fix

| # | Finding | Suggested fix |
|---|---|---|
| 8 | **Node.js runs "background" work on the same thread as authorizations.** Serialization and a JavaScript Kafka client share the event loop with the authorization path, so "nothing can slow it" is too strong. A Kafka client also has its own queue, a second buffer outside the 10,000 limit | Say this openly, bound both buffers, and make it a criterion for choosing the client. Measure event-loop delay in the burst test |
| 9 | **The load test does not reach 150 TPS.** One tenant at 15 and 49 at 2 is 113 TPS. The brief says "the most active clients", plural. Four at 15 and 46 at 2 is 152, which matches its 100-150 range | Correct R-LOAD-01, A-10 and D-02 |
| 10 | **The quiet flag clears itself.** The threshold uses the average gap over the last hour, which includes the silence. At 2 TPS the flag appears after 31 s and disappears after about an hour, while the source is still silent | Use a baseline from before the silence started |
| 11 | **The audit entry has nowhere to go.** The API reads only from the Aurora reader, which cannot write. A list that refreshes every 2 s would also write an entry each time | Write audit entries through the writer, once per drill-down opened, not per refresh |
| 12 | **The tenant isolation rule and its test disagree.** The API "ignores" a tenant in the request, so tenant A would get its own data, but the test expects nothing | Choose one. Suggestion: reject with 403 and record it |
| 13 | **The poll timer needs a definition.** If it restarts after each response, the real interval is 2 s plus query time, and p95 becomes about 5.3 s | Measure the interval from the start of the request |
| 14 | **The cache can miss every time.** A rolling "last 24 hours" with exact timestamps in the key is never the same twice | Key on the relative range, not on computed timestamps |
| 15 | **The consumer's host is not named.** "Existing service" could mean the connector, which would put ingest load beside authorization | State that it must not run in the connector process |

## Checked and holds

- Delay budget: simulated again independently. 2 s poll: p95 4.5 s, worst about 5.4 s. 3 s poll: p95 5.35 s.
- Unique key on (event id, event time), and `SET LOCAL` with forced row-level security.
- D-01 is fair to Grafana, and D-02 is honest that throughput does not justify the partition count.
- No external SaaS and no new data system.

Not checked: the AWS pricing, pg_partman version and TimescaleDB claims were not looked up again in this review.

## Decisions by Roberto after this review (2026-12-29)

- **Finding 6, accepted:** a tenant sees only its own vendor's up/down status. Platform operators see all vendors, tenant
  ranking, unroutable traffic and drop counts.
- **EARS syntax:** the preference was mentioned in an earlier interview, not in the brief. Change the note "(stated
  preference)" in decision-log.md to say that.

## Proposed thin slice (for Roberto to approve)

The slice follows one event from a simulated authorization to the screen, then breaks things on purpose:
simulator -> capture -> Kafka -> ingest -> PostgreSQL -> query API -> one page, with a tenant / operator switch.

The 45 requirements, marked for the prototype. 11 of them are not cited in design.md today: R-AUTH-04, R-DATA-05,
R-DATA-07, R-DATA-08, R-SEC-03, R-SEC-04, R-SEC-06, R-OPS-02, R-OPS-09, R-LOAD-02, R-ARCH-03.

| Mark | Requirements |
|---|---|
| **Prototype (30)** | R-AUTH-01, 02, 03; R-DATA-01 to 06, 08, 10; R-VIEW-01 to 07; R-SEC-01, 02, 03, 05, 06; R-OPS-01, 02, 03, 08; R-LOAD-01, 02; R-ARCH-01 |
| **Part prototype (4)** | R-DATA-07: version field only. R-VIEW-08: "disconnected" flag only, "quiet" is design only. R-OPS-06: health event, data age and drop count, no OpenTelemetry export. R-OPS-07: separate schema, statement timeout and partition drop, no reader |
| **Design only (11)** | R-AUTH-04 (per-tenant flag; the prototype has one global on/off switch for the baseline test), R-DATA-09, R-SEC-04, R-OPS-04, R-OPS-05, R-OPS-09, R-OPS-10, R-LOAD-03, R-ARCH-02, R-ARCH-03, R-ARCH-04 |

Notes
- R-LOAD-03 (cache) moves into the prototype only if the phase 2 test with about 10 views misses the target.
- Rollups are built only if phase 2 shows they are needed (finding 7).
- Incident buttons: vendor slowdown and vendor silent. The system-error spike is left out.
- Findings 10, 11 and 14 then need a design correction only, no code.
- If time runs out, cut in this order: extra charts, incident buttons. Never the tests below.

Tests that must run, with results in the README
1. Kafka stopped: authorizations unaffected, drops counted, the gap shows "no data" and not zero
2. Tenant A cannot read tenant B, through the API or in a query without scope
3. Replayed events change no count
4. Full-page query time at 3 M rows, and event-to-screen delay
5. An event with a card number is rejected or stripped
6. 750 TPS burst: authorization latency unaffected, recovery without manual action
