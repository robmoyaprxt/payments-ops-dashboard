# Phase 2 measurements

Question: can PostgreSQL serve the full dashboard page over 24 hours of data within 1 s at p95? (R-VIEW-07, A-07, Q-02.)
Run 2026-12-29, 16:27 to 17:43 US Central, by Kiro (Claude Sonnet 5.5). Scripts: `bench/`. Schema: `db/schema/`.
Raw results: `bench/results/` (JSON and logs) and `bench/results/plans/` (query plans).
Table names: sections 1 to 11 call the first, wide rollup `txn_rollup_1m`. It is now `txn_rollup_wide_1m` (a comparison only), and `txn_rollup_1m` is the narrow counts table of the adopted design (section 12).
Status: reviewed and decided by Roberto (4 decisions, section 11). The decisions are applied in `requirements.md` draft 6 and `design.md` draft 5.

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

Data (`bench/sql/seed.sql`, rerunnable, synthetic, no card data): about 3.0 M events over the last 24 hours, 50 tenants (4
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
