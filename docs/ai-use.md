# How AI was used

Source: the [decision log](decision-log.md), kept during the work.

## Tools and models

| Tool and model | Used for |
| --- | --- |
| Kiro CLI, Auto and Claude Opus 5.5 | Requirements, design, the last measurement round, the task plan |
| Kiro CLI, Claude Sonnet 5.5 | Load measurements, the build (tasks 1 to 8) and the fixes after it |
| Claude Code, Claude Opus 5.6 | Three independent reviews: two of the design, one of the measurements |
| Claude Code, Claude Sonnet 5.6 | The six tests, three fixes and the final documents |

Kiro reached its monthly limit during phase 5, and Claude Code finished the work from the same spec files. Stronger
models were used where a mistake carries forward, mid-cost models where output is checked by running it. This was
judgment and credit cost, not a benchmark.

## How it helped

- **Research:** comparing alternatives, and checking current facts: Kafka client maintenance, Aurora extension support,
  partition tooling, MSK pricing and ISO 8583 field numbers.
- **Building:** requirements and design drafts, the load harness, the code, the tests and these documents.

## Key decisions I made

- Spec before code, with numbered requirements that decisions trace to.
- No new data system, and no card number or BIN captured, not even for unroutable traffic.
- A thin end-to-end slice, with six tests that are never cut.
- Targets set before measuring, and misses recorded instead of retargeted.
- Poll the last 5 minutes and reload every 60 s, with each breakdown showing "last 5 min" and "24 h".
- Minute coverage as complete, partial or no data. I rejected a 15-minute lookback that would have made polls and
  reloads disagree.
- After the tests: fix the card gap in numeric fields and the 50-tenant miss.

## How results were checked

A different model and tool reviewed the design and measurements. Every task had a "done when" check run before the
next. Correctness, rollup and partition checks compare the database with itself and with the API; headless browser
checks exercise the page; the six tests are scripted and their raw results are kept in `bench/results/`.

## What the AI got wrong, and how it was caught

| Mistake | Caught by |
| --- | --- |
| The first design showed a pipeline failure as a traffic drop | Independent review |
| A request with no tenant scope read 10,373 rollup rows | Isolation checks |
| Partition upkeep read times in the session's time zone and dropped 11 partitions that should be kept | A test in another time zone, after review |
| A timing left out the family breakdown, so it looked faster than it was | Independent review |
| A write test ran against the benchmark database, which I had said not to touch | The AI, during the run; a guard was added |
| A task was committed with a failed browser check nobody had read | The AI, reading the output; fixed in its own commit |
| A card number sent as a number passed capture | Test 5 |
| A test hung for about 30 minutes, and the app was stopped without telling me | I asked what was happening |

## Time

About **6 h 42 min** of my hands-on time up to the end of the tests (about 6 hours for setup, design and measurement,
estimated; then 14, 13, 7 and 8 minutes), plus **[minutes for the three fixes]** and **[minutes for the documents]**.
This excludes AI tools running on their own. It is above the 3-hour target.
