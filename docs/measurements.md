# Phase 2 measurements

Question: can PostgreSQL serve the full dashboard page over 24 hours of data within 1 s at p95? (R-VIEW-07, A-07, Q-02.)
Run 2026-12-29, 16:27 to 17:43 US Central, by Kiro (Claude Sonnet 5.5). Scripts: `bench/` (the phase 2 experiment variants and the `accuracy`, `plans` and `serial` commands were removed in phase 4; they are in git history up to commit 24007b1). Schema: `db/schema/`.
Raw results: `bench/results/` (JSON and logs) and `bench/results/plans/` (query plans).
Table names: sections 1 to 11 call the first, wide rollup `txn_rollup_1m`. It is now `txn_rollup_wide_1m` (a comparison only), and `txn_rollup_1m` is the narrow counts table of the adopted design (section 12).
Status: reviewed and decided by Roberto (4 decisions, section 11), applied in `requirements.md` draft 6 and `design.md` draft 5.
A third review (Claude Code, Claude Opus 5.6) led to a last measurement round on 2026-12-29, 18:30 to 18:46, by Kiro (Claude Opus 5.5):
section 13, applied in `requirements.md` draft 7 and `design.md` draft 6. Sections 1 to 12 describe the earlier design (24-hour polls);
section 13 supersedes their figures where the two differ.

## 1. Answer in short

| Case (4 CPUs) | Result | Target |
|---|---|---|
| Tenant views, events only | p95 0.09 s (small tenant), 0.40 s (busy tenant) | Met |
| Operator, no filter, events only | p95 **3.7 s** (exact percentiles), 3.1 s (histogram) | **Missed** |
| Operator, no filter, **rollup** | p95 **1.008 s** (max 1.04 s) | At the limit, missed by 8 ms |
| Operator, no filter, rollup + `event_time` index | p95 **0.50 s** (wide rollup), **0.37 s** (split rollup, adopted) | Met |
| Operator, filtered by family and latency | p95 **1.06 to 1.26 s** in every configuration | **Missed**, by 6 to 26% |
| 10 different views polling every 2 s, with 150 inserts/s | ALL pages p95 **4.9 to 7.2 s** | **Missed** |
| Same 10 views on 8 CPUs, rollup + index | ALL pages p95 **2.3 s**, p50 0.9 s | **Missed** |

The Q-02 rule (written before measuring) triggered: the full page missed 1 s p95 for the unfiltered operator view alone,
and for 10 views at once. `txn_rollup_1m` was built exactly as designed, and its totals match the events. The rollup and
an index on `event_time` bring every single-view case under 1 s except the operator view filtered on family and
latency, which the rule sends to the events. The 10-view case misses in every configuration, because the database runs
out of CPU: it completed 3 to 3.5 pages a second against 5 a second demanded.

## 2. Setup

| Item | Value |
|---|---|
| Machine | MacBook, Intel Core i9-9980HK (8 cores, 16 threads, 2.4 GHz base), 64 GB. Docker VM: 16 CPUs, 8.3 GB |
| Database | Stock `postgres:17` image, PostgreSQL **17.12**. Aurora PostgreSQL 17.12 was released 2026-12-23 (AWS release notes) |
| Container limits | **4 CPUs, 6 GB**. An 8-CPU sensitivity run is reported separately |
| Settings changed | `shared_buffers` 1536 MB, `effective_cache_size` 4500 MB, `max_wal_size` 4 GB (faster load), `track_io_timing` on, `pg_stat_statements` loaded |
| Settings left at the default | `max_parallel_workers_per_gather` 2, `max_worker_processes` 8, `max_parallel_workers` 8 (16 in the 8-CPU run), `random_page_cost` 4, `jit` on, server `work_mem` 4 MB |
| Role settings (`ops_api`) | `work_mem` **64 MB** (changed, see section 6), `statement_timeout` 5 s (lifted to 60 s during measurement so slow queries show their real time), `default_transaction_read_only` on |
| Client | Node 26.5 with `pg`, on the same laptop but outside the container limit |
| Role | Every measurement runs as `ops_api`: not a superuser, no `BYPASSRLS`, row-level security active and forced |

Data (`db/seed/seed.sql` (moved from `bench/sql/` in phase 4), rerunnable, synthetic, no card data): about 3.0 M events over the last 24 hours, 50 tenants (4
busy at weight 15, 46 small at weight 2, 152 in total), one vendor per tenant, a day/night curve, 7,200 heartbeats, 0.15%
unroutable events (no tenant), and 207,312 health events (2 instances, 6 Kafka partitions, every 5 s, with one 4-minute
gap and 2 minutes of drops planted). Mix: 70% financial, 22% authorization, 4% advices, 4% reversals. Outcomes: 90.3%
approved, 8.8% declined, 0.66% system error, 0.15% format error, 0.12% timeout, 0.02% unmapped. Latency p50 87 ms, p95 242
ms, p99 393 ms. A busy tenant has 295 k events, a small tenant 39 k.

Method: the page is the five queries of `design.md` section 2a, sent in parallel on separate connections, each in its own
read-only transaction with the scope set by `set_config(..., true)` (a `SET LOCAL`). Q5 is a handful of small statements on one
connection. 10 warm-up runs, then 30 timed runs per view, one page at a time. With 30 runs, p95 is the 29th value, so it is
almost the maximum. The window is the last 24 hours, edges aligned to the minute. Each result file records the seed age
(1 to 13 minutes) and the number of events in the window (2.98 M to 3.01 M).

## 3. Correctness and security checks (`npm run checks`, `npm run rollupcheck`)

All pass: 22 of 22, and 12 of 12 for the rollup, on the final database.
- The API role is not a superuser and has no `BYPASSRLS`. It cannot write.
- A query with no scope returns zero rows, on every table, including on a pooled connection that held a tenant scope before.
- Platform scope sees all 3.0 M events. Tenant t10 sees exactly its 39,318 events, none of t01's, and none of the events with no tenant.
- A tenant cannot read `instance_health` directly, but reads minute coverage through the view. It sees only its own vendor link and registry row.
- The page's per-minute counts equal a direct count of the events, for all four views.
- The coverage view finds the planted 4-minute gap and the 2 minutes with drops.
- The rollup has the same groups, counts and latency histograms as the events, bucket by bucket (367 k groups, 3.0 M events).

## 4. The full page, 4 CPUs, one viewer at a time (p50 / p95 / max, ms, 30 runs)

| View | Events, exact percentiles | Events, histogram | Rollup | Rollup + `event_time` index |
|---|---|---|---|---|
| Operator, no filter | 3461 / **3682** / 3703 | 2970 / 3115 / 3187 | 940 / **1008** / 1044 | 472 / **502** / 551 |
| Busy tenant t01 | 332 / 397 / 398 | 394 / 445 / 452 | 122 / 169 / 173 | 120 / 164 / 165 |
| Small tenant t10 | 84 / 90 / 91 | 106 / 125 / 139 | 120 / 168 / 188 | 120 / 169 / 171 |
| Operator, family=withdrawal, latency>=300 ms | 976 / **1064** / 1123 | 1005 / **1084** / 1089 | 998 / **1078** / 1084 (reads events) | 997 / **1256** / 1461 (reads events) |

Notes:
- The rollup applies only to views whose filters are rollup dimensions (tenant, vendor). The filtered view reads events by the Q-02 rule, so its columns differ only by noise: 1.06 to 1.26 s.
- Per query for the unfiltered operator view with events only (parallel): Q1 2.6 s, Q2 3.5 s, Q3 2.4 s, Q4 2.1 s, Q5 1.1 s. Alone they take 0.73, 1.3, 0.56, 0.43 and 0.20 s. Five scans of 3 M rows share 4 CPUs, so the page time is close to the sum.
- With the rollup the slowest query is the latency one (Q2, about 0.95 s in the page, 0.25 s alone). It sums 62 histogram columns over 367 k rows.
- Q4, the transaction list, takes 0.8 s for the operator view without an index on `event_time` and 10 ms with one. The list needs the newest 100 rows, but every partition is scanned and sorted.
- Event-to-screen delay was not measured. There is no pipeline yet (phase 5).

## 5. Ten different views at once (`npm run soak`)

Ten views (3 operator, 3 busy tenants, 4 small tenants), each polling every 2 s for 60 s after a 10 s warm-up, with the interval
measured from the start of each request and a tick skipped while a page is still running (D-03). The writer inserts 150 rows a second
in one transaction a second. API pool of 20 connections unless stated. Page times in ms. The demand is 10 pages / 2 s = 5 pages a second.

| Configuration | Pages done | Skipped ticks | ALL p50 | ALL p95 | ALL max | Unfiltered operator view p50 |
|---|---|---|---|---|---|---|
| Events only, 4 CPUs | 155 | 144 | 2091 | **7166** | 19761 | 14417 |
| Rollup, 4 CPUs | 187 | 112 | 1914 | **5211** | 11386 | 7543 |
| Events only, 4 CPUs, + index | 155 | 139 | 2070 | **6546** | 22612 | 16273 |
| Rollup, 4 CPUs, + index | 191 | 104 | 1880 | **4871** | 6107 | 3768 |
| Rollup, 4 CPUs, pool of 60 | 210 | 88 | 1563 | **5133** | 7258 | 5108 |
| Rollup, **8 CPUs**, + index | 278 | 23 | 904 | **2264** | 4325 | 1612 |

- A pool of 60 instead of 20 changes nothing (p95 5.1 s against 5.2 s): the limit is CPU, not connections.
- On 4 CPUs the database finishes 3 to 3.5 pages a second whatever the variant, against 5 demanded. Skipped ticks show the shortfall. 8 CPUs get to 4.6 a second.
- Small tenants, which take 0.1 s alone, take 1.5 to 2.7 s here (p50 to p95), because the three operator pages saturate the CPUs.
- Writer: a batch of 150 rows takes p50 78 to 94 ms, p95 174 to 247 ms, with events only. With the rollup updated in the same statement it is p50 151 to 181 ms, p95 275 to 372 ms (4 CPUs). No errors. No visible penalty from the extra index.
- The role's 5 s `statement_timeout` would cancel many of these pages: the measured pages reach 7 to 22 s. In the first, untuned run, every unfiltered operator page hit it.

### Does the 1 s cache (R-LOAD-03) change this? (rollup, 4 CPUs, pool of 60)

The test cache is per process: it answers a request from a page that finished less than 1 s ago, or shares a page still running.

| Viewers | Cache | Requests | Pages run on the database | From cache | ALL p50 | ALL p95 |
|---|---|---|---|---|---|---|
| 10 (one per view) | none | 210 | 210 (3.5/s) | 0 | 1563 | 5133 |
| 10 (one per view) | 1 s | 250 | 181 (3.0/s) | 69 (28%) | 623 | 3109 |
| 30 (three per view) | none | 217 | 217 (3.6/s) | 0 | 5520 | 12446 |
| 30 (three per view) | 1 s | 775 | 198 (3.3/s) | 577 (74%) | 422 | 3002 |

With one viewer per view and polling every 2 s, a 1 s cache can only hit when a page took more than about 1 s to finish, so it removes
little load. When viewers share a view, it serves 30 viewers with the work of 10: the database stays at its 3.3 to 3.6 pages a second limit
and the viewers see p50 0.4 s instead of 5.5 s. The cache does not fix the distinct-view case; it needs cheaper pages or more CPU.

## 6. What changed during the measurements, and what went wrong

Results before and after are kept in `bench/results/before-tuning/` and `bench/results/superseded/`. Nothing was removed from the data and the target never changed.

| Finding | Effect | Fix |
|---|---|---|
| First run: the unfiltered operator page hit the 5 s `statement_timeout` in all 50 runs | No timings; the harness discarded failures | Harness records timings of failed pages; timeout lifted for measurement only |
| Q3 (breakdowns) used `GROUPING SETS`, which PostgreSQL cannot aggregate in parallel | 3.8 s alone for the operator view | One grouped scan, rolled up in the API: 0.56 s |
| Server and role `work_mem` of 4 MB: exact percentiles and per-minute counts sorted on disk (20 MB per worker) | Q1 and Q2 slower | `ops_api` `work_mem` 64 MB (in `000_roles.sql`) |
| Q5 coverage view: first version dropped a silent instance from the result, so its minute looked complete | **Wrong result** (check failed) | Expected instances come from each instance's first and last health event |
| Second version of the coverage view joined without a minute key (27 M comparisons) | Q5 2.3 s | Third version aggregates by minute first: 0.2 s |
| Q3 selected `tenant_id` without grouping on it (my bug) | Tenant views failed | Fixed |
| **Security: rollup rows for events with no tenant used `''` as tenant. After a connection has held a scope, `current_setting('app.tenant_id', true)` returns `''`, not NULL, so a request with no scope read 10,373 rollup rows** | A query without scope returned data | Policies use `nullif(..., '')`; the rollup uses the reserved value `~none`. Checks now test every table on a reused connection. `txn_event` was never affected: a NULL tenant never equals `''` |
| 10-view harness started the 2 s timer after each response, not at the start of the request (D-03) | Load too low in the first 10-view result | Corrected and rerun; the first result is in `superseded/` |
| The planner expects about 150 rows for the filtered operator view and 13,700 match | Full parallel scans instead of an index | Not fixed. Statistics on family and latency are independent; a combined filter is underestimated |

## 7. Plans (`bench/results/plans/`)

- Partition pruning works: a 24-hour window scans 25 of the 32 hourly partitions. The rest are pruned. A 24 h window always spans 25, so pruning does not shorten the scan.
- Parallel workers: 2 of 2 launched for the operator and busy-tenant queries, none for small-tenant queries.
- JIT: not used, except 236 ms in the first, untuned Q3.
- The operator transaction list scans all 25 partitions without the `event_time` index; with it, an ordered scan of the newest partition (10 ms).
- `v_minute_coverage` reads all 32 `instance_health` partitions, because the view cannot push the minute filter below its window function. About 207 k rows, 0.2 s. It is the same data as the 24-hour window.
- Tenant queries use the `(tenant_id, event_time)` index, with explicit `tenant_id` predicate plus row-level security as the second check. The policy's `(SELECT current_setting(...))` is evaluated once as an InitPlan, not per row.

## 8. Sizes (events table: 3.0 M rows)

| Object | Size | Note |
|---|---|---|
| `txn_event` heap | 385 MB | about 128 bytes a row |
| `txn_event` indexes (primary key, tenant, vendor) | 388 MB | 773 MB in total, **257 bytes a row**. D-00 estimated 150 |
| Experimental `event_time` index | +153 MB | 926 MB in total |
| `txn_rollup_1m` | 137 MB (367 k rows) | 62-column histogram per row |
| `instance_health` | 30 MB | |
| Split rollups (adopted, section 12) | 52 MB + 52 MB (367 k and 146 k rows) | The wide table, 137 MB, is kept only as the comparison |

The rollup has 367 k rows against 3.0 M events: 8 times fewer rows, but each row is wide. At this volume a rollup keeping every design dimension does not compress much, as the plan expected for "all dimensions".

## 9. Percentile accuracy (`npm run accuracy`)

Exact `percentile_cont` against the histogram (60 log buckets, 1 ms to 30 s, bucket middle as the value).

| View | Whole window p50 / p95 / p99 error | Per minute, minutes with 200 or more events |
|---|---|---|
| Operator, no filter | 8.1% / 7.4% / 4.3% | p95 of errors 8.1% / 8.6% / 9.1%, max 8.6% / 9.9% / 19.4% |
| Busy tenant t01 | 3.8% / 4.3% / 7.9% | 636 minutes: p95 of errors 8.0% / 8.9% / 19.8%, max 8.4% / 16.2% / 83% |
| Small tenant t10 | 5.5% / 2.5% / 6.9% | no minute has 200 events |
| Operator, family and latency filter | 2.0% / 2.3% / 1.7% | no minute has 200 events |

The "within about 10%" claim in the design holds for the whole-window figures and the operator's per-minute p50 and p95. It does not hold for per-minute p99 of
tenant views with about 30 to 200 events a minute: the tail then has a few points, and the exact value is an interpolation between them. The rollup's
window percentiles match the histogram variant exactly (same buckets).

## 10. Limits of this test compared with Aurora

- **Hardware unknown.** The Aurora instance class is not known. 4 CPUs is an assumption; 8 CPUs shows the scaling (the unfiltered operator page 0.50 s to 0.36 s, the 10-view p95 4.9 s to 2.3 s). The CPU limit is a quota on a laptop VM, not four dedicated cores, and the Node client uses CPU outside it.
- **Everything is cached.** The 0.9 GB store fits in memory, so there was no storage wait. Aurora storage reads that miss the buffer cache cost more. A reader instance's cache starts cold after a failover.
- **Aurora differences not tested:** reader replica lag (the budget in A-06 allows 0.5 s), Aurora's parallel-query settings, and the parameter group defaults of the real cluster.
- **One client machine.** The 10-view test is 10 polling clients in one Node process, not 10 browsers. Network time and JSON size (up to 0.5 MB for the operator page) are not measured.
- **No pipeline.** Events are inserted directly. Event-to-screen delay, Kafka lag and the consumer's real batch pattern are untested.
- **Synthetic mix.** The distributions are plausible, not taken from real traffic. The per-minute counts follow 3 M events a day, so the busiest minute holds about 3,600 events, not the 9,000 that 150 TPS would give.
- **Short runs.** 30 runs and 60 s of load. p95 over 30 runs is nearly the maximum.

## 11. Decisions by Roberto after these results (2026-12-29)

1. **R-VIEW-07 reworded.** One viewer, 1 s p95. Concurrent views are reported as a capacity figure (pages a second per CPU), not as a latency target (R-LOAD-04).
2. **`event_time` index approved.** Added to `db/schema/001_tables.sql` (D-07).
3. **Narrower histogram experiment approved, run, and adopted** (section 12, D-06).
4. **The operator view filtered on family or minimum latency is an accepted known miss** on 4 CPUs.

The slice rule also moved the 1 s cache (R-LOAD-03) into the prototype, because the 10-view test missed. It helps viewers who share a view; it does not fix distinct views.

## 12. Split rollup against the wide rollup (approved experiment, run after the decisions)

Same seed, same `event_time` index, 4 CPUs, 30 runs per view, run 17:51 to 18:10. The wide table is the first design (count and 62-counter histogram per
row, with outcome class), kept as `txn_rollup_wide_1m` (`bench/sql/rollup_wide_ddl.sql`). The split design is `txn_rollup_1m` (counts) and
`txn_rollup_lat_1m` (histogram for authorization and financial requests, no outcome class), in `db/schema/004_rollup.sql`. All checks pass: 24 of 24, split rollup 16 of 16, wide rollup 12 of 12.

| Full page, p50 / p95 / max (ms) | Wide | Split |
|---|---|---|
| Operator, no filter | 500 / 564 / 570 | 334 / **367** / 404 |
| Busy tenant t01 | 121 / 191 / 201 | 103 / **131** / 191 |
| Small tenant t10 | 124 / 163 / 171 | 101 / **105** / 134 |
| Operator, family and latency filter (events) | 1014 / 1120 / 1120 | 960 / 1047 / 1099 |

| Ten views at once, 4 CPUs, pool of 20 | Wide | Split |
|---|---|---|
| Pages completed in 60 s (demand 300) | 189 | **232** |
| Skipped ticks | 111 | **70** |
| ALL pages p50 / p95 / max | 2028 / 4913 / 6626 | 1494 / **3515** / 5927 |
| Unfiltered operator view p50 | 3967 | 2749 |
| Writer batch (150 rows, rollup upkeep) p50 / p95 | 144 / 263 | 138 / 268 |
| Size (tables with indexes) | 137 MB | 52 MB + 52 MB |

The latency query is no longer the slowest part: for the operator page Q3 (breakdowns, 334 ms) now is. The split design takes about 1 page a second per CPU on this
hardware (232 pages in 60 s on 4 CPUs). The 10-view case still misses 1 s p95 (3.5 s).

## 13. Third review round: delta polling, family rollup, coverage window, partition upkeep

Run 2026-12-29, 18:30 to 18:46 US Central, by Kiro (Claude Opus 5.5), after Roberto approved the third review's seven points
with his corrections. Same machine, container (4 CPUs, 6 GB), settings and seed method as sections 2 to 12; reseeded at 18:34
(3.0 M events). Targets were fixed before measuring. This was the last measurement round: misses are recorded, not retried.
Raw results: `bench/results/` (`page3-*`, `soak3-*`, `deltacheck-*`, `partcheck-*`, `checks-*`, `rollupcheck-*` from 00-36Z on)
and the console logs in `bench/results/r3/`.

### What changed before measuring

| Change | Where |
|---|---|
| Delta polling: a first load of 24 hours; polls of the last 5 minutes replace those minutes; a background reload of 24 hours every 60 s with 10% jitter. Each request takes a sequence number when it starts; a minute is replaced only by a later request | `bench/src/client.ts`, `queries.ts` (`mode`) |
| Every view returns per-minute latency histograms, including views that read events (sparse bucket and count) | `queries.ts` Q2 |
| Family rollup `txn_rollup_fam_1m` (authorization and financial only), kept by the writer in the same statement; family breakdown from it (query 3f) | `db/schema/004_rollup.sql`, `background.ts` |
| Rollup breakdowns exclude network messages | `queries.ts` Q3 |
| Outcome-class filter added; every filter other than tenant and vendor reads events | `queries.ts`, `views.ts` |
| Coverage: `minute_coverage(from, to)` replaces the view `v_minute_coverage`; instance runs are expected from `started_at` | `db/schema/002_rls_and_views.sql` |
| Partition upkeep: owner-rights functions, ingest role only, five-table allowlist, 24-hour drop guard, 48-partition create limit, UTC parsing, 1 s lock timeout | `db/schema/003_partitions.sql` |
| Harness: the health ticker used `now() - 30 h` as `started_at` on every tick (a new instance run each time); it now uses the seed's start time | `background.ts` |
| Benchmark reset drops partitions directly as the administrator, because the drop function now refuses it | `db/seed/seed.sql`, `db/seed/backfill_rollup.sql`, `bench/sql/backfill_rollup_wide.sql` |

### Correctness checks: all pass

| Check | Result |
|---|---|
| `npm run checks` (row-level security, access, coverage, page counts for 9 views) | 30 of 30 |
| `npm run rollupcheck` (three rollups against the events; rollup breakdowns equal the events' breakdowns; no network rows; row-level security on each rollup) | 34 of 34 |
| `npm run deltacheck` | 29 of 29 |
| `npm run partcheck` | 25 of 25 |

`deltacheck`:
- **Order of responses:** a reload that started before a poll and finished after it kept the poll's 5 minutes. In the live part, all four views had 5 of 5 minutes kept from newer polls while their reload ran.
- **Delta equals full:** after 20 s of polls at 150 inserts a second, a background reload and 150 late events (10 minutes old), the state equals a fresh full load. Every one of 1,440 minutes, the totals, the window p50/p95/p99, the coverage and the 100 list rows matched, for the operator, small tenant t10, operator family=purchase and busy tenant t01 outcome=declined.
- **Late events:** polls did not show them (2,536 approved in the late minutes). After the reload the state held 2,686, equal to the database.
- **Coverage, 5 minutes against 24 hours:** equal on the shared minutes at 4 window positions, including a window that starts on a drop minute (its drops counted) and one that starts inside the seeded 4-minute gap.
- **Planted 20-minute gap** (one instance, one partition, rolled back afterwards): the poll shows `0 0 0 12 12` for its 5 minutes, the same as the reload, and the reload shows all 20 gap minutes at 0. Coverage took 13 ms for 5 minutes and 233 ms for 24 hours (operator, all partitions).

`partcheck`:
- **Ownership:** the ingest role creates and drops partitions on all five tables but cannot drop a partition directly, because it does not own it.
- **Allowlist and permissions:** `vendor_link` and another partitioned table owned by `ops_owner` are refused. The API role cannot run upkeep.
- **Guards:** drop refuses a cutoff of now, 23 h ago and 23 h 59 min ago, and accepts exactly 24 h ago. Create refuses 49 hours in one call.
- **Session time zone:** in UTC, America/Chicago and Asia/Kolkata the drop removed exactly the partitions whose UTC hour had ended by the cutoff, and new partitions had UTC bounds that match their names. The first version, run the same way: correct in UTC. In Chicago it kept 1 partition it should have dropped. In Kolkata it **dropped 11 partitions inside the 24-hour window**.
- **Lock timeout:** while a page query held `txn_event`, create and drop each gave up after 1.0 s. A page query that arrived meanwhile waited 0.8 s.

### One viewer at a time (30 runs after 5 warm-up, p50 / p95 / max, ms)

Targets: first load p95 under 1 s for views filtered only by tenant or vendor; poll p95 under 250 ms for every view.

| View | Reads | First load (24 h) | Poll (5 min) | Full response, JSON / gzip | Verdict |
|---|---|---|---|---|---|
| Operator, no filter | rollups | 514 / **564** / 577 | 34 / **35** / 36 | 572 / 95 KB | Met, met |
| Operator, vendor v1 | rollups | 426 / **523** / 541 | 34 / **36** / 37 | 459 / 66 KB | Met, met |
| Busy tenant t01 | rollups | 158 / **187** / 188 | 25 / **27** / 27 | 410 / 56 KB | Met, met |
| Small tenant t10 | rollups | 122 / **170** / 170 | 24 / **26** / 26 | 304 / 33 KB | Met, met |
| Operator, family=withdrawal, latency>=300 ms | events | 1243 / 1342 / 1428 | 32 / **46** / 51 | 245 / 23 KB | Exception, met |
| Operator, family=purchase | events | 2056 / **2180** / 2506 | 34 / **37** / 39 | 551 / 90 KB | Exception, met |
| Operator, outcome=declined | events | 1198 / 1283 / 1284 | 33 / **36** / 36 | 371 / 52 KB | Exception, met |
| Operator, outcome=timeout | events | 1237 / 1314 / 1346 | 32 / **34** / 35 | 177 / 14 KB | Exception, met |
| Busy tenant t01, outcome=declined | events | 180 / 201 / 203 | 23 / **26** / 26 | 263 / 29 KB | Exception, met |

- **Operator first load slower than in phase 2:** 0.56 s p95 against 0.37 s in section 12. Part of the difference is that it now includes the family breakdown (3f, 0.21 s p95 in the page) and the 24-hour coverage function (Q5, 0.52 s p95 in the page, its slowest query). The section 12 figure omitted the family breakdown: that rollup page returned `family = NULL`.
- **family=purchase (2.2 s):** this filter matches 70% of events, so the scan is nearly the full table. The reviewer measured 2.1 s.
- **Poll response:** about 30 KB JSON (5 KB gzip) for the operator view.

### Under load (60 s after 10 s warm-up, 150 inserts a second, API pool 20, no cache)

Targets: polls p95 under 1 s and under 1% of polls skipped; reload times reported, none may reach the 5 s statement timeout.
Every viewer opens at a random moment in the first 2 s (full load), polls every 2 s ±10% from the start of each request (a tick is
skipped while the previous poll runs), and reloads every 60 s ±10% from the open, in the background.

| | 10 mixed views (phase 2 set) | 50 tenant viewers |
|---|---|---|
| Polls done / demanded a second | 5.0 / 5.0 | 24.5 / 25.0 |
| Polls p50 / p95 / max | 31 / **60** / 383 ms | 30 / **1500** / 2318 ms |
| Polls skipped | **0 (0.00%)** | **26 (1.74%)** |
| Poll targets | **Met** | **Missed** (both) |
| Reloads in the measured minute: n, p50 / p95 / max | 10, 322 / 1486 / 1486 ms | 50, 1654 / 2452 / 2739 ms |
| Reloads with a query at 5 s or more; errors | 0; 0 | 0; 0 |
| First loads (warm-up, all within 2 s): p50 / max | 2086 / 3345 ms | 4048 / 7964 ms (up to 8 s) |
| First loads with a query at 5 s or more | Not recorded (page total only) | Not recorded (page total only) |
| Full response p50 (max), JSON / gzip | 303 (572) / 33 (95) KB | 303 (410) / 33 (56) KB |
| Writer batch p50 / p95, errors | 14 / 47 ms, 0 | 14 / 212 ms, 0 |

- **10 mixed views:** in phase 2, polling 24 hours, the same 10 views got 3.9 pages a second with all pages at p95 3.5 s (section 12).
- **Why 50 tenants missed (our reading, not measured separately):** the median poll is 30 ms but p95 is 1.5 s for nearly every viewer. All 50 viewers opened within 2 s, so all 50 reloads fell between about 54 and 68 s after opening. Each reload takes 1.7 s at p50, so the reloads saturate the 4 CPUs for that stretch and the polls inside it wait.
  - **Untested remedies:** spread the reloads further (a longer period or more jitter), or the steps in design section 4 (more CPU on the reader, a shared snapshot).
  - **Why no rerun:** this was the last round, so neither was tried, and the targets were not changed.
- **First loads:** when the 50 viewers opened within 2 s, first loads took up to 8.0 s (p50 4.0 s). The time includes waiting for one of the 20 pooled connections (50 pages of 6 queries). The harness recorded only the page total for first loads, so whether any single query passed the 5 s statement timeout is not known. The run lifted the timeout to 60 s for measurement, and no first load failed.
- **After this round (no new measurement):** Roberto chose to schedule each viewer's first reload at a random point in its first 60 s, then every 60 s with 10% jitter (D-03). It is untested until phase 5, and the 50-tenant miss above stays as measured.
- **Writer batch:** p50 14 ms against about 140 ms in phase 2, although it now updates three rollups. We did not isolate the cause. The likely reason is that the database was out of CPU during the phase 2 runs and is not here. Its p95 rose to 212 ms during the 50-tenant reload burst.
- **Cache (R-LOAD-03):** by the agreed rule the cache would have stayed in the prototype, because the 50-tenant run missed. Roberto overrode the rule and moved it to design only, because it does not help distinct views.

### Sizes

| Object | Rows | Size |
|---|---|---|
| `txn_rollup_1m` | 367 k | 52 MB |
| `txn_rollup_lat_1m` | 146 k | 52 MB |
| `txn_rollup_fam_1m` (new) | 394 k | 55 MB |

The family rollup is larger than the counts rollup: it covers authorization and financial requests only, but splits them over
five families, where the counts rollup splits them over two message classes. The three rollups total about 160 MB against 926 MB for the events with their indexes.

### Histogram accuracy, now used by every view

From section 9 and this round's `rollupcheck`:
- **Whole window:** within about 8%. Operator 8.1% / 7.4% / 4.5% for p50 / p95 / p99; the other views 2 to 8%.
- **Per-minute p99:** not reliable for tenants with about 30 to 200 events a minute (errors up to 83% in one minute).
- **Filtered views:** these now use histograms too, so their percentiles carry the same error.

### Known limits after this round

- 50 tenant viewers on 4 CPUs miss both poll targets (p95 1.5 s, 1.74% skipped), with reloads that coincide. The spread first reload chosen afterwards is untested until phase 5.
- First loads for 50 viewers opening within 2 s take up to 8 s; per-query times against the 5 s timeout were not recorded.
- A first load with any filter other than tenant or vendor takes 1.3 to 2.2 s for the operator (accepted exception).
- Breakdowns' "24 h" figures and late events wait up to about 70 s for the next reload (R-VIEW-01, by design).
- Everything in section 10 still applies: unknown Aurora instance class, data in memory, one client process, no pipeline.

## 14. Phase 5: the six tests on the built pipeline

Run 2026-12-29, 21:05 to 22:06 US Central, by Claude Code (Claude Sonnet 5.6). Targets unchanged. One run per test.
Product database (PostgreSQL 17, 4 CPUs, 3 GB, `shared_buffers` 768 MB), 3.0 M seeded events, on the same laptop as phase 2.
Phase 2 used the benchmark database (4 CPUs, 6 GB, 1,536 MB), so the two are not a like-for-like comparison.

| Test | Target | First run (phase 2 in brackets) | First | After the fixes | After |
| --- | --- | --- | --- | --- | --- |
| 1. Kafka stopped 2 min | Added authorization p99 within 1 ms of the run with Kafka up | 1.51 ms down, 1.54 ms up | Met | not rerun |  |
| 1. Kafka stopped 2 min | Drops counted; outage "no data", then "partial", never zero; vendors unknown | 9,373 dropped and counted; all 51,717 accepted events stored; as targeted | Met | not rerun |  |
| 2. Tenant isolation | 403 and a log line; no rows without a scope | As targeted; 0 rows on 7 tables | Met | not rerun |  |
| 3. Replay | No count changes | 94,312 messages read again, no row changed | Met | not rerun |  |
| 4. First load, tenant or vendor filters | p95 under 1 s | 0.47 to 0.77 s (0.17 to 0.56 s) | Met | not rerun |  |
| 4. Poll, one viewer | p95 under 250 ms | 28 to 44 ms (26 to 46 ms) | Met | not rerun |  |
| 4. 10 views polling | Poll p95 under 1 s, under 1% skipped | 66 ms, 0% (60 ms, 0%) | Met | 34 ms, 0% | Met |
| 4. 50 tenants polling | Poll p95 under 1 s, under 1% skipped | 2.18 s, 15.5% (1.5 s, 1.74%) | **Missed** | 49 ms, 0% | Met |
| 4. 50 tenants, reloads | No query at 5 s or more | 8 of 49, slowest reload 15.7 s (0, 2.7 s) | **Missed** | 0 of 48, slowest 0.8 s | Met |
| 4. Event to screen (A-06) | p95 at most 5 s | p50 1.6 s, p95 2.7 s, max 3.0 s, 100 events (not measured) | Met | not rerun |  |
| 5. Card number in an extra or text field | Stripped or rejected before Kafka | Extra fields stripped; 5 text fields rejected | Met | Same: stripped, 5 rejected | Met |
| 5. Card number in a numeric field | Stripped or rejected before Kafka | Reached Kafka from `amountMinor` and `latencyMs` | **Missed** | Both rejected; nothing on the topic | Met |
| 6. 750 TPS for 60 s | Added p99 and loop-delay p99 within 1 ms of capture off | 1.24 against 1.18 ms; 1.22 against 1.18 ms; 0 drops | Met | not rerun |  |
| 6. 750 TPS for 60 s | Lag returns to normal without action | Lag 112 messages 2 s after (173 before) | Met | not rerun |  |

### Known limits after the first run

| Limit | Likely cause | Confirmed? |
|---|---|---|
| A card number sent as a number (`amountMinor`, `latencyMs`) is not detected. From `amountMinor` it is stored and listed as an amount; from `latencyMs` the database refuses the event | The card guard in `capture/src/capture.ts` checks the text fields only | Confirmed (code and test) |
| 50 tenants opening within 2 s: polls and reloads miss. First loads p50 13.3 s, max 23 s; 47 of 50 had a query at 5 s or more | The database is out of CPU: the first loads outlast the 10 s warm-up and run into the measured minute | Not confirmed (CPU was not recorded) |
| 10 views opening within 2 s: first loads p50 5.0 s, max 5.7 s (2.1 s, 3.3 s); 5 of 10 had a query at 5 s or more. The API's 5 s timeout would fail these, and the page would retry | Same, with the coverage query (`q5`) the slowest | `q5` slowest: confirmed. CPU: not confirmed |
| One tenant's first load is slower than in phase 2 (p95 0.47 to 0.77 s against 0.17 to 0.19 s), still under 1 s | The coverage query takes 0.27 s alone and is the slowest query of the load. It now reads all partitions for a tenant (phase 4), and the container is smaller | Slowest query: confirmed. Why it grew: not confirmed |
| Operator first load filtered by family, outcome or latency: p95 1.5 to 2.7 s (accepted exception, R-VIEW-07) | Reads events, not rollups (Q-02 rule) | Confirmed in phase 2 |

### How it was run

- **Test 4:** `npm run page`, `soak` and `soak:tenants` in `bench/` (`tasks.md` still uses the older `:rollup` names), simulator
  and console stopped, the harness's statement timeout lifted to 60 s. The harness now schedules the first reload as the
  console does (D-03) and records each query's time in first loads.
- **Tests 1, 3, 5, 6 and event to screen:** `scripts/phase5.ts`, raw results in `bench/results/phase5-*`. Test hooks were added
  to the simulator's control port (rate and capture switches, percentiles of a whole run, marked events). The query API does
  not pass them on.
- **Authorization latency** is the time a simulated decision takes beyond its own random latency. The total p99 (391 ms up,
  388 ms down) is set by that random draw and cannot resolve 1 ms.
- **Faults in the test scripts:** the replay script crashed on an SQL error before it reset any offsets, so it ran after the
  fix. The card script hung, because health events kept its topic reader open, and was run again. Its console line
  "arrived without them: NO" counted the event of both runs; neither holds the number.

### After the three fixes

Rerun 2026-12-29, 22:25 to 22:32 US Central, once each, on a freshly reseeded product database: the card test, the
10-view run and the 50-tenant run. Targets unchanged. Fixes: limits on `amountMinor` and `latencyMs` in capture and at
ingest; requests for the same window share one minute-coverage query, kept 2 s; test hooks off unless `TEST_HOOKS=1`.

| Under load | First run | After the fixes |
|---|---|---|
| 10 views: polls p95 | 66 ms | 34 ms |
| 10 views: first loads p50 / max; with a query at 5 s or more | 5.0 / 5.7 s; 5 of 10 | 1.3 / 2.8 s; 0 of 10 |
| 50 tenants: polls p95; skipped | 2.18 s; 15.5% | 49 ms; 0% |
| 50 tenants: reloads p50 / max | 1.6 / 15.7 s | 0.25 / 0.83 s |
| 50 tenants: first loads p50 / max; with a query at 5 s or more | 13.3 / 23.1 s; 47 of 50 | 3.3 / 5.1 s; 3 of 50 |

| Database CPU (limit 4 cores), after the fixes | Mean, max | Seconds at 95% of the limit or more |
|---|---|---|
| 10 views, first 10 s | 1.4, 4.0 | 1 |
| 10 views, measured 60 s | 0.46, 4.0 | 1 |
| 50 tenants, first 10 s | 3.3, 4.2 | 5 |
| 50 tenants, measured 60 s | 1.3, 2.5 | 0 |

Recorded with `node scripts/db-cpu.ts soak` and `soak:tenants` (the database container's cgroup counters, once a second;
raw samples in `bench/results/dbcpu-*`). CPU was not recorded in the first run.

**Known limits that remain**

| Limit | Likely cause | Confirmed? |
|---|---|---|
| 50 tenants opening within 2 s: 3 first loads had a query at 5 s or more (max 5.1 s). The API's 5 s timeout would fail those, and the page would retry | The database is at its CPU limit while they open | CPU at the limit for 5 s: confirmed. That it is why those three were slow: not confirmed |
| An event rejected by capture (card number, or a number outside its limits) is counted in the connector's log only. The page does not show it, so that minute can look complete while missing the event | The rejected count is not part of the health event | Confirmed (code) |
| A tenant's first load is slower than in phase 2, and the filtered operator view misses 1 s (accepted exception) | As above; not measured again | As above |

- **The card numbers are no longer a known limit.**
- **The 50-tenant and 10-view improvement** fits the shared coverage query being the cause of the first misses, but that is
  not proven: one run each, and no CPU figures for the first run. The first runs also followed the single-viewer page test,
  and these did not.
