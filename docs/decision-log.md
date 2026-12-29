# Decision log

Source for the AI-use summary. Records what was actually used and decided, including changes of plan.
Design decisions are in `.kiro/specs/payments-ops-dashboard/design.md` (D-xx). Times are US Central.

## AI models used

| Date and time | Phase | Tool | Model | Note |
|---|---|---|---|---|
| 2026-12-29 11:27 | 1 Design | Kiro CLI | Auto (Kiro picks the model per request) | Requirements, and design decisions D-01 to D-03 |
| 2026-12-29 14:16 | 1 Design | Kiro CLI | Claude Opus 5.5 | Switched so the remaining design work uses one known, stronger model. Starts at Q-05 |
| 2026-12-29 14:47 | 1 Design (review) | Kiro CLI | Claude Opus 5.5 | Critical review of requirements and D-01 to D-03, which were written on Auto. Auto may have used the same model, so this is not a guaranteed independent review |

## How models are chosen

- Stronger model for design and specification, where a mistake carries into everything after it.
- Mid-cost model for the build and tests, where output is checked by running it.
- Review by a different model from the one that wrote the work.
- Chosen on judgment and credit cost, not on a benchmark for this project.

## Design decisions

Times are approximate where the exact minute was not recorded. "Proposed by" is who suggested it; "Decided by" is who approved it.

| Time | ID | Decision | Proposed by | Decided by | Model |
|---|---|---|---|---|---|
| 11:41 | - | Phase 1 started. Requirements written before design, each with an ID, so decisions trace to requirements | Roberto | Roberto | Auto |
| ~12:00 | - | Requirements rewritten in EARS syntax (stated preference) | Roberto | Roberto | Auto |
| ~12:30 | A-06, A-07 | Keep the 5 s delay and 1 s query targets, recorded as assumptions to measure | Kiro | Roberto | Auto |
| ~13:00 | A-09 | Financial-system compliance controls recorded as an assumption; the brief names no regime | Roberto | Roberto | Auto |
| ~13:00 | R-OPS-01 | DynamoDB and other new data stores left out; listed as alternatives | Roberto | Roberto | Auto |
| ~13:15 | R-DATA-09 | Several vendors per tenant stated as a design extension; prototype keeps one vendor per tenant as the brief says | Roberto | Roberto | Auto |
| ~13:30 | D-01 | Custom page in the console for 24 h; Grafana for long-term trends | Kiro | Roberto | Auto |
| ~13:30 | D-02 | Kafka key is the tenant id, 6 partitions | Kiro | Roberto | Auto |
| ~14:10 | D-02 | Kept 6 partitions after a cost check (partition count is not a cost driver on MSK) | Roberto asked | Roberto | Auto |
| ~14:10 | D-03 | Poll every 3 s, no server-sent events; pros and cons of both recorded | Kiro | Roberto | Auto |
| ~14:30 | D-04 | Ingest service manages hourly partitions; pg_partman only if the cluster already runs it | Kiro | Roberto | Claude Opus 5.5 |
| ~14:40 | design.md 3-4 | Alternatives table and scaling triggers added | Kiro | Roberto | Claude Opus 5.5 |
| 14:47 | - | Architecture diagram in Mermaid inside design.md, reused in the summary | Kiro | Roberto | Claude Opus 5.5 |
| 14:47 | - | Critical review of requirements and D-01 to D-03 before the design commit. No edits until Roberto agrees | Roberto | Roberto | Claude Opus 5.5 |
| 15:07 | review | Review findings accepted and applied: happy path corrected (vendors send requests, the platform decides); poll 2 s with a 1 s cache per API instance to fit the 5 s budget; query load recounted at about 5 queries per refresh; unique key (event id, event time); D-02 reasoning changed from ordering to locality; capture does no serialization on the auth path, p99 within 1 ms; quiet vs disconnected flags (R-VIEW-08, A-14); message-type rules (R-DATA-10); flush on shutdown (R-OPS-10); row-level security tests; hybrid options added to D-01 and D-03, plus WebSockets and long polling | Kiro (review) | Roberto | Claude Opus 5.5 |
| 15:07 | R-DATA-02 | No BIN captured, not even for unroutable events; existing authorized tools are used instead | Kiro asked | Roberto | Claude Opus 5.5 |
| 15:07 | R-DATA-01 | "Source system" in the brief is the EFT vendor; the vendor field carries it | Kiro asked | Roberto | Claude Opus 5.5 |
| 15:07 | - | Phase 1 ended. Design commit made | - | Roberto | Claude Opus 5.5 |
| 15:15 | R-VIEW-01, A-06 | Keep 5 s at p95 and state about 6 s worst case. Budget recomputed by simulation with 1 s queries (matching A-07); a 3 s poll would miss p95 (about 5.3 s), confirming the 2 s poll | Kiro | Roberto | Claude Opus 5.5 |
