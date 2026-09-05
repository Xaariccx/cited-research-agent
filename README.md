# research-agent

A command-line research agent. A lead agent (Opus 5) decomposes a question, fans
out to parallel web-search subagents (Sonnet 5) that research one facet each,
then synthesizes their findings into a single cited report in `reports/`.

The lead never sees raw search results — only each subagent's compressed
findings. That compression is what keeps the lead's context small while research
breadth scales with subagent count.

## Status

**Complete and working.** All six phases done; the end-to-end run passes every
verification gate. See `PLAN-v2.md` for the build log, what five live runs
measured, and four known open issues left for later.

```bash
node index.js "How is solid-state battery manufacturing scaling in 2026?"
node index.js --budget 3.50 "..."
```

A typical run: 4 facets, ~250 sources retrieved, ~11 minutes, **~$3.80**, and a
standalone HTML report carrying ~38 unique source URLs and ~46 verified
quotations.

Three independent checks run on every result, none of which touch the Anthropic
API:

- **Citation provenance** (`src/sources.js`) — the server's own tool-result
  blocks record which URLs were actually retrieved, so a cited URL outside that
  set is provably fabricated.
- **Quote fidelity** (`src/quotes.js`) — fetches each cited page over plain HTTP
  and confirms the quote is really there, distinguishing `not_found` (a real
  failure) from `unreachable` (paywall or bot filter; inconclusive).
- **The quote gate** (`src/tools/report.js`) — `write_report` refuses a draft
  whose quotes do not appear verbatim in the findings, and hands the offending
  passages back for correction. Pure string containment in memory.

## Setup

```bash
npm install
cp .env.example .env    # then add ANTHROPIC_API_KEY, or use an `ant auth login` profile
npm run check           # verify auth + a live call
npm test                # all offline suites; no network, no spend
npm run smoke "your research question"
```

### Env overrides

Handy for experiments and failure-path testing; all optional.

| variable | default | effect |
|---|---|---|
| `RA_BUDGET_USD` | 5.00 | hard spend ceiling for the run |
| `RA_MAX_SUBAGENTS` | 4 | fan-out width (**not** concurrency — see below) |
| `RA_FANOUT_CONCURRENCY` | 3 | how many subagents run at once |
| `RA_MAX_SEARCHES` | 8 | web searches per subagent |
| `RA_MAX_FETCHES` | 5 | page fetches per subagent |
| `RA_SUBAGENT_COST_USD` | 0.85 | per-facet estimate used for admission control |
| `RA_SUBAGENT_TIMEOUT_MS` | 600000 | per-subagent ceiling |
| `RA_SKIP_QUOTE_CHECK` | — | set to `1` to skip quote verification |
| `RA_SKIP_NUDGE` | — | set to `1` to skip the surrender nudge |

Width and concurrency are deliberately different numbers. Server-side web search
is throttled per account, so concurrent web-tool subagents starve each other
rather than sharing capacity — four at once produced three hung requests and one
success. Running narrower trades wall time for work that completes.

Two caps are load-bearing and should not be lowered to save money:
`RA_MAX_SEARCHES` and `RA_SUBAGENT_COST_USD`. Cutting the first from 8 to 4
re-created a measured thrash failure; letting the second drift low silently drops
a facet from the fan-out. Both are documented at their definitions in
`src/config.js`.

## Measured: the quote gate

`write_report` checks every quoted passage against the subagent findings before
writing. Verifying the produced reports against their live sources, before and
after:

| run | quotes | verified | contradicted | unreadable |
|---|---|---|---|---|
| before the gate | 22 | 12 (55%) | 6 | 4 |
| before the gate | 44 | 26 (59%) | 6 | 12 |
| **with the gate** | **60** | **49 (82%)** | **0** | 11 |

"Contradicted" means the page was fetched successfully and did not contain the
quote. "Unreadable" means a consent wall, bot block or JS-rendered page — the
checker declines to judge those rather than reporting a fabrication.

Zero contradicted quotes across 60, up from six per report. The lead was
degrading quotes during synthesis; the gate caught it at the point where it
could still be corrected.

## Verified environment

Recorded because several APIs used here are beta and version-sensitive.

| | |
|---|---|
| Node | v24.15.0 (requires >=22) |
| `@anthropic-ai/sdk` | 0.123.0 |
| Lead model | `claude-opus-5`, effort `xhigh` |
| Subagent model | `claude-sonnet-5`, effort `medium` |
| Budget ceiling | $5.00 per run (`BUDGET_CEILING_USD`) |
| Fan-out | 4 subagents × 8 searches / 5 fetches, 3 at a time |

### Measured: a full run (run 5)

| | |
|---|---|
| Facets dispatched / completed | 4 / 4 |
| Sources retrieved | 272 across four subagents |
| Wall time | 683s |
| Cost | $3.82 of the $5.00 ceiling |
| Prompt tokens | 3.33M, of which 3.02M cache reads (91%) |
| Report | 38 unique source URLs, 46 quotations |

### Measured cost (Phase 1)

One subagent, live web research: **~$0.22** at 5 fetches, **~$0.28** typical,
**~$0.43** at 10 fetches. Fetches dominate — each pulls a full page into a
context the server re-reads on every internal iteration.

Counterintuitively, capping *too low* is also expensive: a run capped at one
search cost **$0.38** because the model retried the blocked search five times.
Low caps buy thrash, not savings.

## Layout

```
src/config.js   every tunable: models, effort, caps, pricing, budget
src/client.js   Anthropic client singleton
src/env.js      .env loading + the empty-key trap
src/usage.js    per-model token/cost accumulator
src/budget.js   hard spend ceiling
src/paths.js    ESM-safe repo root
src/prompts.js  subagent system prompt
src/subagent.js one subagent: research a question, return sourced findings
src/sources.js  which URLs were actually retrieved (citation provenance)
src/quotes.js   does the quote really appear on the page (quote fidelity)
src/limits.js   concurrency cap, jittered stagger, 429 narrowing
src/lead.js     the lead agent: decompose, delegate, synthesize
src/tools/      run_subagents (fan-out) and write_report
scripts/        verification harnesses and offline test suites
```
