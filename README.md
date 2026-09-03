# research-agent

A command-line research agent. A lead agent decomposes a question, fans out to
parallel web-search subagents, and synthesizes their findings into a single cited
Markdown report in `reports/`.

The lead never sees raw search results — only each subagent's compressed
findings. That compression is what keeps the lead's context small while research
breadth scales with subagent count.

## Status

Phases 0–4 complete; Phase 5 is the end-to-end run. See `PLAN-v2.md`.

```bash
node index.js "How is solid-state battery manufacturing scaling in 2026?"
node index.js --budget 3.50 "..."
```

A lead agent (Opus 5) decomposes the question, fans out to parallel subagents
(Sonnet 5) that research one facet each with web search, then synthesizes their
findings into a cited Markdown report in `reports/`.

A single subagent researches a question with web search and returns compressed,
sourced findings. Two independent checks run on every result:

- **Citation provenance** (`src/sources.js`) — the server's own tool-result
  blocks record which URLs were actually retrieved, so a cited URL outside that
  set is provably fabricated.
- **Quote fidelity** (`src/quotes.js`) — fetches each cited page over plain HTTP
  and confirms the quote is really there, distinguishing `not_found` (a real
  failure) from `unreachable` (paywall or bot filter; inconclusive).

Both cost nothing beyond time: neither touches the Anthropic API.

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
| `RA_BUDGET_USD` | 2.00 | hard spend ceiling for the run |
| `RA_MAX_SUBAGENTS` | 4 | fan-out width, doubles as concurrency cap |
| `RA_MAX_SEARCHES` | 8 | web searches per subagent |
| `RA_MAX_FETCHES` | 6 | page fetches per subagent |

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
| Budget ceiling | $2.00 per run (`BUDGET_CEILING_USD`) |
| Fan-out | 4 subagents x 6 fetches |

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
