# Payments operations dashboard (thin slice)

A near real-time view of the last 24 hours of debit authorizations on a multi-tenant ISO 8583 platform, a few seconds
behind live, for each bank (tenant) and for the platform operators. It follows one event from a simulated
authorization through capture, Kafka, ingest, PostgreSQL and a query API to one web page. All data is synthetic.

![The operator view](docs/img/dashboard.png)

## What you need

- Docker with Docker Compose, running. PostgreSQL is limited to 4 CPUs and 3 GB.
- `bash` and `openssl` (both ship with macOS).
- Free local ports: 3100, 4100, 55433, 59092.
- Only for the tests and checks: Node.js 26 or later.

Built and run on an Intel Mac. Other systems were not tried.

## Run and stop

```bash
./start.sh            # builds, starts, and loads 24 hours of history if it is missing or over an hour old
./start.sh --reseed   # always reload the history
docker compose down   # stop; add -v to also delete the data
```

Then open http://localhost:3100. The first start downloads images and takes several minutes. `start.sh` creates `.env`
with random passwords.

## Two-minute demo

1. You start as **Platform operator**. Look at the key figures, the volume and latency charts, and the five vendor
   connections.
2. In **Simulated incident**, keep **Vendor 3** and click **Slow down Vendor 3 (5×)**. A red banner appears.
3. Find the vendor: in **Breakdowns → Vendors**, click **p95** to sort. Vendor 3 rises to the top. It takes a little
   while, because p95 is taken over the last 5 minutes.
4. Click the Vendor 3 row. The page filters to it, and **Transactions** lists its individual requests. Set **Min
   latency** to see only the slow ones.
5. In **View as**, choose tenant **t03**, a bank served by Vendor 3. It sees only its own traffic and its own vendor.
6. Switch back to the operator and click **Stop the incident**.

## What it demonstrates

- Capture cannot block an authorization: it copies allowlisted fields into a bounded buffer and drops, with a count,
  when the buffer is full.
- Each bank sees only its own data: the tenant comes from the session, and PostgreSQL row-level security enforces it
  again.
- A pipeline failure shows as "no data" or "partial", never as a drop in traffic.
- Replayed events change no count.
- An event carrying a card number is stripped or rejected at capture (the cases tested).

## Test results

Measured 2026-12-29 on one laptop, 3.0 M events. Details and method: [measurements](docs/measurements.md), section 14.

| Test | Result | Targets |
| --- | --- | --- |
| 1. Kafka stopped for 2 minutes | Added authorization p99 1.51 ms with Kafka down, 1.54 ms with it up. 9,373 events dropped and counted; all 51,717 accepted events stored | Met |
| 2. Tenant isolation | Another tenant's data: 403 and a log line. Without a scope: no rows on 7 tables | Met |
| 3. Replay | 94,312 messages read again, no row changed | Met |
| 4. Page times and load | First load p95 0.47 to 0.77 s; poll p95 28 to 44 ms; event to screen p95 2.7 s; 50 tenants polling p95 49 ms, 0% skipped | Met after a fix |
| 5. Card number in an event | Stripped or rejected before Kafka, in extra, text and numeric fields | Met after a fix |
| 6. 750 TPS for 60 s | Added p99 1.24 ms against 1.18 ms with capture off; no drops; lag recovered by itself | Met |

"After a fix": the first run missed the 50-tenant load targets and let a card number through in a numeric field.

## Simulated or incomplete

- The connector is a simulator with one instance. There is no real ISO 8583 parsing.
- Login is a role switcher, not authentication.
- One local Kafka broker and one PostgreSQL container stand in for MSK and Aurora. No encryption in transit.
- Not built: drill-down audit, alerts, metrics export to OpenTelemetry, per-tenant capture flags, "quiet source" flag,
  CI/CD.
- What production needs: [design](.kiro/specs/payments-ops-dashboard/design.md), section 8.

## Known limits

- 50 tenants opening within 2 s: 3 first loads had a query at 5 s or more. The API's 5 s timeout would fail those,
  and the page would retry.
- An event that capture rejects is counted in the connector's log only. The page does not show it, so that minute can
  look complete while missing the event.
- The operator's first load filtered by family, outcome or latency takes p95 1.5 to 2.7 s (accepted exception).
- A tenant's first load is slower than in the first measurement, though under 1 s.
- Per-minute p99 is not reliable for a tenant with little traffic.
- Not measured on Aurora or MSK.

## Tests and checks

With the stack running:

```bash
npm install
(cd bench && npm install)
npm test                      # unit tests; the database write test is skipped without a scratch database
npm run app:checks            # isolation and correctness checks against the database
npm run app:rollupcheck       # rollups against the events
```

`npm install` may warn that an install script of the Kafka client was not run. The tests and checks do not need it.

The write test needs a scratch database ([how to create it](bench/README.md)), then `SCRATCH_DB=ops_scratch npm test`.

## Documents

- [Executive summary](docs/executive-summary.pdf)
- [Requirements](.kiro/specs/payments-ops-dashboard/requirements.md),
  [design](.kiro/specs/payments-ops-dashboard/design.md),
  [tasks](.kiro/specs/payments-ops-dashboard/tasks.md)
- [Measurements](docs/measurements.md), [decision log](docs/decision-log.md), [design review](docs/design-review.md)
- [How AI was used](docs/ai-use.md)
