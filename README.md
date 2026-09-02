# research-agent

A command-line research agent. A lead agent decomposes a question, fans out to
parallel web-search subagents, and synthesizes their findings into a single cited
Markdown report in `reports/`.

The lead never sees raw search results — only each subagent's compressed
findings. That compression is what keeps the lead's context small while research
breadth scales with subagent count.

## Status

Phase 0 complete (scaffold, config, usage accounting, budget ceiling,
connectivity verified). Phases 1–5 are in `PLAN-v2.md`.

## Setup

```bash
npm install
cp .env.example .env    # then add ANTHROPIC_API_KEY, or use an `ant auth login` profile
node scripts/check-connectivity.js
```

## Verified environment

Recorded because several APIs used here are beta and version-sensitive.

| | |
|---|---|
| Node | v24.15.0 (requires >=22) |
| `@anthropic-ai/sdk` | 0.123.0 |
| Lead model | `claude-opus-5`, effort `xhigh` |
| Subagent model | `claude-sonnet-5`, effort `medium` |
| Budget ceiling | $2.00 per run (`BUDGET_CEILING_USD`) |

## Layout

```
src/config.js   every tunable: models, effort, caps, pricing, budget
src/client.js   Anthropic client singleton
src/env.js      .env loading + the empty-key trap
src/usage.js    per-model token/cost accumulator
src/budget.js   hard spend ceiling
src/paths.js    ESM-safe repo root
scripts/        standalone verification harnesses
```
