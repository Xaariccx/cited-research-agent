# Multi-Agent Research Agent

## Context

New greenfield project at `research-agent`. A command-line research
agent that answers an open-ended question by **fanning out to parallel subagents**, each
researching one facet with web search, then synthesizing their findings into a single cited
report on disk. (As built, the lead writes Markdown and `src/render.js` converts it to
standalone HTML at write time — `reports/` holds `.html`, not `.md`.)

The point is to *own the orchestration loop* — the architecture Anthropic uses for its own
multi-agent research system: a lead agent that decomposes a question and delegates, and
short-lived subagents that each burn their own context window on one narrow subtask and
return a compressed summary. That compression is the trick: the lead never sees raw search
results, only distilled findings, so the lead's context stays small while research breadth
scales with subagent count.

Settled: custom orchestrator on the Messages API (not the Claude Agent SDK, not Managed
Agents), Node.js + plain JavaScript ESM matching `personal-assistant-agent`, server-side web
search + web fetch, report written to disk. Opus 5 leads; Sonnet 5 does the subagent work.

## Architecture

```
  index.js  "How is solid-state battery manufacturing scaling in 2026?"
      │
      ▼
  LEAD AGENT  (claude-opus-5, effort xhigh, streaming)
   tools: run_subagents, write_report
      │
      ├─ run_subagents([{task}, {task}, {task}])   ← one call, N tasks, semaphore-gated
      │     │
      │     ├─ SUBAGENT 1 ──┐
      │     ├─ SUBAGENT 2 ──┤ claude-sonnet-5, own toolRunner loop
      │     └─ SUBAGENT 3 ──┘ tools: web_search, web_fetch
      │            │           returns: findings + verbatim excerpts + source URLs
      │            ▼
      │     [findings] ──► back into lead's context (not raw results)
      │
      └─ write_report(title, markdown) ──► ./reports/<slug>-<date>.html
```

One `run_subagents` tool taking an array — not one tool per subagent. Parallel tool calls in
a single turn are possible, but a task-list tool makes the fan-out explicit, lets the code
enforce concurrency, and returns everything in one `tool_result`.

## Environment prerequisites

`personal-assistant-agent` pins `@anthropic-ai/sdk@0.55`, which **predates everything this
project needs** — the `_20260209` web tools, `betaTool`, `toolRunner`, `output_config.effort`,
and task budgets. Do not copy that pin across.

- `npm install @anthropic-ai/sdk@latest dotenv` — verify the installed version afterward and
  record it in the README, since several APIs here are beta and version-sensitive.
- Node **22+**. Add `"engines": { "node": ">=22" }` to `package.json` so a stale runtime fails
  loudly instead of at an obscure call site.
- Auth: run `ant auth status` first — if an OAuth profile is active, a bare `new Anthropic()`
  picks it up and no key is needed. Otherwise `ANTHROPIC_API_KEY` in `.env` (gitignored).

## Models

| Role | model | effort | thinking | max_tokens | streaming |
|---|---|---|---|---|---|
| Lead | `claude-opus-5` | `xhigh` | `{type:"adaptive", display:"summarized"}` | 64000 | yes |
| Subagent | `claude-sonnet-5` | `medium` | `{type:"adaptive"}` | 16000 | no |

Subagents do the bulk of the token work, so Sonnet 5 is where the cost saving lives — it
handles bounded search-and-summarize work near Opus quality. Both live in `src/config.js` as
constants; swapping a subagent back to Opus 5 is a one-line change.

Never pass `temperature`, `top_p`, `top_k`, or `budget_tokens` — all rejected on both models.
Thinking is on by default on both; set it explicitly anyway so intent is readable. Note
`max_tokens` caps thinking **plus** response text.

## Files

As built (corrected against the tree on 2026-09-17 — the original plan listed two modules
that were deliberately never built, and predated six that were added during the phases):

```
research-agent/
├── package.json          type: module; engines.node >=22; @anthropic-ai/sdk, dotenv, marked
├── .env.example / .gitignore / README.md
├── index.js              CLI entry: argv question + --budget → runLead()
├── reports/              generated output (gitignored, .gitkeep)
├── scripts/              smoke-subagent, smoke-fanout, check-connectivity,
│                         check-task-budget, verify-quotes, test-all + offline suites
└── src/
    ├── config.js         models, effort, caps, budget ceiling, pricing table
    ├── client.js         Anthropic client singleton + privacy-proxy auto-detect
    ├── env.js            .env loading + the empty-key trap
    ├── paths.js          ESM-safe repo root
    ├── prompts.js        LEAD_SYSTEM, SUBAGENT_SYSTEM
    ├── usage.js          per-model token/cost accumulator
    ├── budget.js         hard spend ceiling
    ├── limits.js         concurrency semaphore + jittered stagger + 429 narrowing
    ├── sources.js        which URLs were actually retrieved (citation provenance)
    ├── quotes.js         does the quote really appear on the page (quote fidelity)
    ├── render.js         Markdown → standalone HTML (inline CSS, no network)
    ├── subagent.js       runSubagent({ task }) → { findings, sources, usage, flags }
    ├── lead.js           runLead(question) — streaming toolRunner
    └── tools/
        ├── research.js   run_subagents (+ affordableFacets, retryStalled)
        └── report.js     write_report (+ the quote gate)
```

**`resume.js` and `warm.js` do not exist and were never built** — see "The `pause_turn` fix —
SUPERSEDED BY MEASUREMENT" and "Prompt-cache pre-warm — DROPPED" below for why each was
dropped on measurement.

---

# Build phases

Each phase ends in something runnable. Do not start a phase until the previous one's
verification passes — the failure modes here are silent, and they compound.

## Phase 0 — Scaffold and connectivity

Create the project, install the SDK, confirm auth resolves.

**Verify:** a throwaway one-turn `client.messages.create` against `claude-sonnet-5` returns
text. Print the installed SDK version. Stop here if auth or version is wrong — everything
downstream assumes both.

## Phase 1 — Subagent in isolation (the critical phase)

Build `src/resume.js`, `src/prompts.js` (SUBAGENT_SYSTEM only), `src/subagent.js`, and
`scripts/smoke-subagent.js`. **No lead agent, no fan-out, no budget code yet.** This is
deliberately the first real phase: `pause_turn` and citation fidelity are the two failures
that are invisible from the outside, and they are far cheaper to find against one subagent
than through a lead that has already spent money delegating.

### The `pause_turn` fix — SUPERSEDED BY MEASUREMENT

**This section's premise was wrong for the installed SDK.** It described
@anthropic-ai/sdk 0.110.0. At 0.123.0 the runner already handles it:

```js
case 'pause_turn':
case 'compaction':
    return 'resume';   // pushes the assistant message, then continues
```

The runner pushes the paused assistant message itself before resuming, so the
planned `resume.js` helper would have pushed it a *second* time and corrupted the
conversation. `src/subagent.js` therefore counts resumes for observability and
never acts on them. There is no `resume.js`.

The runner still earns its place: it is what handles `pause_turn` at all. Note
that with only server-side tools declared there is no client tool to execute, so
the entire research loop runs server-side inside a single API call — both Phase 1
smoke runs reported `iterations: 1`.

### The citation constraint

Nothing in the API prevents a model from citing a plausible-looking URL it recalled rather
than one it actually retrieved, and a fabricated citation is the failure most likely to
survive review unnoticed. Requiring **verbatim excerpts alongside the summary** makes the
claim checkable: a quote either appears at the URL or it does not.

Concrete text for `SUBAGENT_SYSTEM`:

```
## Sourcing rules

Cite only URLs that appeared in a web_search or web_fetch result during THIS session.
Never cite a URL from memory, and never reconstruct one you expect to exist. If you
believe a source exists but it did not appear in your results, say so in prose without
a link.

For every substantive claim, include a verbatim excerpt from the source that supports
it — copied exactly, character for character, from the retrieved text. Do not
paraphrase inside quotation marks, do not repair grammar, and do not stitch together
sentences that were not adjacent. If you cannot quote the supporting text, do not
present the claim as sourced.

Before returning, re-read each quote against the retrieved content and confirm it
matches. Drop any quote you cannot verify, along with the claim resting on it.

Return: a compressed summary of findings, the supporting excerpts (≤2 sentences each),
and the source URLs. Summarize — do not dump full pages. If sources conflict, report
the disagreement rather than choosing a winner.
```

**Verify Phase 1:** `node scripts/smoke-subagent.js "What did Anthropic ship in the last
month?"` →
1. Returns findings **with quotes and URLs**, and does not stop early.
2. Final `stop_reason` is `end_turn`, not `pause_turn`.
3. ~~Open three cited URLs by hand~~ — **now automated.** `src/quotes.js` fetches each cited
   page over plain HTTP (free; never the Anthropic API) and checks the quote is present,
   distinguishing `not_found` (real failure) from `unreachable` (paywall/bot-filter;
   inconclusive). Wired into the smoke harness, so every run checks it.
   Proven against run 2's real quotes (5/5 verified) and against a negative control where a
   fabricated quote on a real page correctly reported BAD.
4. Set `MAX_SEARCHES = 1` and re-run: a `max_uses_exceeded` error should surface as an error
   string, not a crash.

## Phase 2 — Budget, caching, rate limits

Infrastructure the fan-out needs. Still no lead agent.

### Budget ceiling — two layers

**Measured cost (Phase 1, one subagent):** ~$0.22 at 5 web fetches / 75s, and
~$0.43 at 10 fetches / 287s. Fetches dominate. Settled config is 4 subagents x 6
fetches, which keeps a full run inside the $2.00 ceiling with room for the lead.

**Hard client-side ceiling (`src/budget.js`)** — the one that actually stops spending. A
module-level accumulator records `usage` after every API call, prices it per model, and throws
`BudgetExceeded` once the run passes `BUDGET_CEILING_USD` (suggest **$2.00** default, CLI
`--budget`). Check it in two places: before dispatching each subagent, and between lead
iterations. On throw, still write whatever partial findings exist — an aborted run that leaves
nothing behind is worse than the overspend it prevented.

Price from a table in `config.js` (Opus 5 $5/$25 per MTok, Sonnet 5 $3/$15) and count
`input_tokens + cache_creation + cache_read` separately at their respective rates so the
estimate stays honest. Web searches bill separately from tokens — note that the printed figure
is a token-only estimate and will read low.

**Task budget (soft, lead only)** — tells the model its ceiling so it paces itself and wraps
up gracefully instead of being cut off mid-synthesis:

```js
output_config: { effort: "xhigh", task_budget: { type: "tokens", total: 120000 } },
betas: ["task-budgets-2026-03-13"],
```

Minimum 20,000 tokens, requires streaming (the lead streams anyway). This is a *suggestion the
model can see*, not an enforced cap — it complements the hard ceiling, it does not replace it.

**Verified accepted** on the `toolRunner` path — `scripts/check-task-budget.js` probes the
lead's exact request shape with a no-op tool (~$0.005) and returned `ACCEPTED`, `stop_reason:
end_turn`, on SDK 0.123.0. Re-run it after any SDK upgrade; betas move. If it ever starts
returning `REJECTED`, set `LEAD_TASK_BUDGET_TOKENS = 0` and `lead.js` omits both the
`task_budget` and the beta header.

### Prompt-cache pre-warm — DROPPED

Measured in Phase 1: the subagent system prompt is **801 tokens, below Sonnet 5's
1024-token minimum cacheable prefix**, so the breakpoint cannot cache at all. It
is also a rounding error next to the 199k–487k tokens of fetched page content per
subagent — and the server already caches that automatically during its tool loop
(one run showed 440k cache-read tokens with no help from us). `src/warm.js` is not
built. Revisit only if the prompt grows past 1024 tokens.

### Concurrency cap and 429 handling (`src/limits.js`)

`MAX_SUBAGENTS` (suggest **5**) doubles as the concurrency cap. Implement it as a semaphore
that **queues** excess tasks rather than dropping them — if the lead asks for 7 facets, run 5
then 2, don't silently discard two.

For 429s: set `maxRetries: 4` on the client, but understand that a retried burst re-collides —
five parallel requests that all get limited will all back off together and hit again. So also:
- Stagger dispatch by a small jittered delay (100–300ms) so the burst isn't simultaneous.
- Catch `Anthropic.RateLimitError` at the subagent boundary, honor the `retry-after` header,
  and on repeated limiting **reduce effective concurrency** for the rest of the run rather
  than retrying harder.

**Verify Phase 2:** set `BUDGET_CEILING_USD` to something tiny (`0.05`) and confirm a subagent
run aborts cleanly with a useful message and partial output. Run the same smoke question twice
and confirm `cache_read_input_tokens` is non-zero on the second run.

## Phase 3 — Fan-out tool

`src/tools/research.js`. Define with `betaTool` from `@anthropic-ai/sdk/helpers/beta/json-schema`
(not `betaZodTool` — no Zod in a plain-JS project): `{ name, description, inputSchema, run }`.

- `inputSchema`: `{ tasks: [{ task: string, focus: string }] }`, 1–`MAX_SUBAGENTS` items.
- `run`: dispatch through the semaphore, `Promise.all`, format results as one string —
  `## Subagent N: <focus>` + findings + excerpts + sources — so the lead reads one coherent
  block.
- Wrap each `runSubagent` so a single failure returns an error string instead of rejecting the
  whole `Promise.all`. A partially-successful fan-out beats none.

**Verify:** call the tool's `run` directly from a script with three hand-written tasks. Confirm
parallelism (wall time ≈ slowest subagent, not the sum), correct formatting, and that one
deliberately broken task degrades to an error string.

## Phase 4 — Lead agent

`src/lead.js`, `src/tools/report.js`, `LEAD_SYSTEM`, `index.js`.

Same `toolRunner`, with `stream: true`. With streaming, each iteration yields a **stream, not a
message** — a bare `message.stop_reason` check never fires. Resolve first:

```js
for await (const stream of runner) {
  stream.on("text", (t) => process.stdout.write(t));
  const message = await stream.finalMessage();
  resumeIfPaused(runner, message);
  recordUsage(message.usage, LEAD_MODEL);
  assertUnderBudget();
}
```

`max_iterations` ~12 as a backstop. Print a usage/cost line at the end.

**Salvage when the lead never writes.** The lead can hit the iteration cap, be stopped by the
budget, or simply end its turn describing a report it never wrote — a run that looks fine in the
transcript and leaves nothing on disk. The fan-out is where nearly all the money goes, so
`runLead` writes `reports/salvage-<slug>-<date>.md` in that case: the fan-out findings verbatim
as the lead received them, plus whatever prose the lead produced, under a header saying it is raw
material rather than a synthesis. `createResearchTool` retains the formatted fan-out text for
this. The salvage write is wrapped so it can never take down a run, and the CLI still exits
non-zero — a salvage is a degraded outcome, not a success.

`write_report`: `{ title, markdown }` → slugify, write `reports/<slug>-<YYYY-MM-DD>.html`,
return the path. The lead still authors Markdown; `src/render.js` converts it to standalone
HTML (inline CSS, no webfonts, no scripts) on write. The filename is model-generated —
sanitize with `path.basename()` and confine the write to `reports/`.

`LEAD_SYSTEM`: decompose into 3–5 genuinely independent facets; call `run_subagents` **once**
with all of them; never research directly, always delegate; synthesize and call `write_report`
exactly once. State that subagent findings are the only research input, that every claim needs
a source URL, and that quotes must be reproduced exactly as the subagent returned them.
**Target 2–4 pages** — Opus 5 writes long by default and writes longer still to disk, so the
length instruction has to be explicit.

## Phase 5 — End-to-end — COMPLETE

`node index.js "How is solid-state battery manufacturing scaling in 2026?"`

All five gates pass as of run 5:

| # | Gate | Result |
|---|---|---|
| 1 | Streamed reasoning → fan-out pause → report | ✅ |
| 2 | `reports/` holds one dated file whose claims carry source links | ✅ 38 unique URLs, 46 quotations |
| 3 | Citations survive synthesis | ✅ now mechanical — see the quote gate below |
| 4 | Usage lands under the ceiling | ✅ $3.82 of $5.00 |
| 5 | Re-run shows cache reads | ✅ 3.02M of 3.33M prompt tokens (91%) |

Gate 3 was specified as "hand-check three citations." It is now enforced in code instead:
`write_report` refuses a draft whose quotes do not appear verbatim in the findings, so the
lead corrects them before anything reaches disk. That is strictly better than a spot-check —
it covers every quote, not three.

### What five runs measured

Each run cost real money and changed exactly one layer. The failures were not in the
orchestration — the fan-out, budget and salvage machinery worked from run 1. They were in what
the subagents *said* and what the harness could *see*.

| run | ceiling | tools | facets ok | surrendered | tool errors | cost | notes |
|---|---|---|---|---|---|---|---|
| 1 | $2.00 | 8s/6f | 3 of 4 | **3 of 3** | `max_uses_exceeded` | $1.66 | 4th facet timed out at 0 iterations |
| 2 | $3.50 | 4s/3f | 3 of 4 | 0 | 5+3 across 3 facets | $2.13 | 4th facet dropped by admission arithmetic |
| 3 | $4.00 | 4s/3f | 4 of 4 | 1 of 4 | 8 across 4 facets | $1.85 | first full fan-out |
| 4 | $5.00 | 8s/5f | 3 of 4 | 0 | **none** | $3.00 | quote gate fires; 1 facet stalls at 1 iteration |
| 5 | $5.00 | 8s/5f | **4 of 4** | 0 | 1 (dead URL) | $3.82 | clean run |

**The expensive lesson was run 1's, and it was not a code bug.** Three subagents retrieved 79,
79 and 74 sources, then told the lead they had found nothing. The lead believed them and wrote a
report saying the research had failed. Both halves were true simultaneously, and the gap between
them was invisible from the console because the CLI printed `ok — 79 sources` for a facet that
had just reported total failure. Two fixes, in order of value:

1. **Tell the subagent that an exhausted tool budget is a budget, not a malfunction.** Nothing in
   `SUBAGENT_SYSTEM` said so, so the model read `max_uses_exceeded` as "the tools are broken" and
   reported accordingly. Adding that section cut surrender from 3-of-3 to 1-of-4 to 0.
2. **Surface what `runSubagent` already returned.** `wellFormed`, `truncated`, `stopReason` and
   `toolErrors` were all computed and all discarded. The contradiction was only findable by
   reading the finished report.

**A cap set too low costs more, not less.** Cutting `MAX_SEARCHES` 8→4 to save money re-created
the exact thrash Phase 1 had already measured: the subagents spent their four searches, then
every further call returned `max_uses_exceeded` — six times on one facet in run 3. Restored to
8 searches / 5 fetches.

**Admission control has to be sized from *pre-dispatch* spend, not total.** The lead's decompose
turn is front-loaded — Opus 5 at `xhigh` plus its system-prompt cache write was ~92% of all lead
cost in run 2, and all of it lands before `affordableFacets()` runs. A ceiling sized from the
lead's *total* cost under-provisions by ~4x and silently drops a facet.

**The lead degrades quotes during synthesis.** Measured against live sources:

| | quotes | verified | contradicted |
|---|---|---|---|
| before the gate | 22 | 12 (55%) | 6 |
| before the gate | 44 | 26 (59%) | 6 |
| **with the gate** | **60** | **49 (82%)** | **0** |

In run 5 the lead hit the gate and said so in its own words: *"Two quote-integrity issues to fix:
bracketed insertions inside quotation marks, and fragments that dropped or added characters.
Correcting all seven verbatim."* Seven misquotes that would otherwise have shipped.

---

## Known open issues

Observed across runs 1–5, left in deliberately. None blocks a usable report; each is written
down with the evidence so the next session starts from measurement rather than a hunch.

### 1. Truncation is the normal path, not a backstop

**Every facet in every run since `MAX_FINDINGS_CHARS` was raised to 8000 has hit it** — 4 of 4
in runs 4 and 5, flagged `TRUNCATED`. It was designed as a defensive ceiling for a runaway
subagent; it is instead the routine outcome.

Nothing citable is lost: `capFindings` sacrifices FINDINGS prose first and keeps EVIDENCE and
SOURCES whole, and no facet has yet fallen to the `[only sources retained]` branch. But the
lead is reading truncated prose from every facet, every run.

**Diagnosed 2026-09-18 — neither number is wrong, and the framing below was the error.**
This was written as a contradiction: `SUBAGENT_SYSTEM` asks for "under 400 words" and every
facet returns more than 8,000 characters anyway, so one of the two must be wrong. Reading the
two together shows they never applied to the same text. `prompts.js:85` scopes "under 400
words" to the **FINDINGS section only**, while `subagent.js:121-127` applies
`MAX_FINDINGS_CHARS` to the **assembled FINDINGS + EVIDENCE + SOURCES** block. A fully
compliant subagent — 400 words of prose, one verbatim excerpt per claim, plus every retrieved
URL — clears 8,000 characters without violating a single instruction.

So the defect is neither number: it is that the cap has **no per-section budget**. It trims a
compliant response the same way it would trim a runaway one. Raising it a third time treats
the symptom; the fix is either budgeting the sections separately (prose capped, evidence and
sources given their own room) or capping prose alone and letting evidence run. Note this is now
a static question about the code, not something needing another run to answer.

### 2. Decomposition is not stable run to run

The lead chooses its own facets, and the choice moves. Runs 3 and 4 included an analyst-forecast
facet; run 5 did not, and the lead flagged the consequence itself: *"no analyst GWh forecasts or
$/kWh benchmarks were retrieved, which are the numbers you'd most want."*

That is honest reporting of a real gap, not a defect — but it means two runs of the same question
can cover materially different ground. If reproducibility matters more than adaptivity, the
options are a facet checklist in `LEAD_SYSTEM`, or accepting the variance as the cost of letting
the lead decompose freely. Not obviously worth fixing; worth knowing.

### 3. The zero-source retry is unexercised in production

`retryStalled()` re-dispatches a facet that timed out having retrieved nothing — the run-1 and
run-4 failure, where a subagent burns 600s and returns zero sources at essentially zero token
cost. It has seven offline tests and has never fired in a live run: run 5 had no stall.

So it is unproven against the thing it was built for. The next stall is its first real test.
The failure it targets is specific — `zeroSourceTimeout`, meaning a timeout *with an empty
source index* — and deliberately does not retry a subagent that timed out mid-work, since that
one already cost real money and would likely stall again.

### 4. Stalls remain unexplained

Three stalls across five runs (run 1 facet 4: 0 iterations; run 4 facet 1: 1 iteration, 0
sources). The working hypothesis is a `pause_turn` resume that never returns — the runner
auto-resumes and the resumed request hangs — but that has not been confirmed against the wire.
The retry above treats the symptom.

**Instrumented 2026-09-18.** Confirming the cause needed the stalled request's `stop_reason`
captured before the abort, which the code discarded — `last` held the previous completed
message and went unread. `subagent.js:308-312` now attaches `lastStopReason` and `resumes` to
the timeout error alongside `iterations` and `retrievedCount`. Nothing to run and nothing to
spend: the next stall that happens on its own will say whether it ended on `pause_turn` (the
runner stopped resuming — a different bug with a different fix) or somewhere else entirely.
This is upstream of issue 3, which cannot be exercised until a stall occurs anyway.

## Build note: two sessions, one working tree

This project was built by **three Claude Code conversations running against the same working
directory**, overlapping in time — one scaffolding Phases 0–1, one carrying most of the
implementation, one doing plan review and the Phase 5 run analysis. That was not planned, and it
is worth writing down because the failure mode is quiet.

It is worth writing down for a second reason too: **the count was wrong twice before it was
right.** This note originally said "two," because two was the number visible from the sessions
list — the third had its `cwd` set to the repo itself rather than the parent directory, so it did
not appear alongside the others. It only surfaced from a full-text search across transcripts
(`search_session_transcripts` for `runSubagent`, with `include_archived`). A fourth session read
`PLAN.md` but never worked in the repo. If you cannot say with confidence how many agents have
write access to a folder, that is itself the finding.

Git records snapshots at commit time. Between commits it is not watching, and it has no lock:
two sessions editing `research-agent/` are two writers on one set of files with nothing
coordinating them. The sequence that causes trouble is:

```
session A:  read prompts.js      -> now "knows" the contents
session B:  write prompts.js     -> A's knowledge is silently stale
session A:  write prompts.js     -> edit based on a version that no longer exists
```

With three writers rather than two, the window in which any session's picture of the tree is
current gets correspondingly smaller.

Three things followed, in increasing order of how much they cost:

1. **Edits that failed loudly.** An edit to `research.js` was rejected with "string not found"
   because the other session had already rewritten that line. Annoying, but safe — the
   collision announced itself.
2. **Edits that succeeded against a half-known file.** Repeated warnings of the form "the edit
   applied cleanly, but the file contains other changes not in your context." Nothing failed,
   so nothing forced a re-read. This is the dangerous case.
3. **The same bug fixed twice.** Both sessions read the same run output, reached the same
   diagnosis, and independently wrote a "when your tool allowance runs out" section into
   `SUBAGENT_SYSTEM`. Commit `8ec4cfb` exists only to merge the two near-identical sections
   back into one — paid for twice, and the prompt was worse until someone noticed.

There is also a bookkeeping casualty with no fix: `git add -A` from one session sweeps up
whatever the other has half-finished. Several changes in this history are committed by the
session that did not write them, and because both sessions share the same configured git
identity and `Co-Authored-By` trailer, **the history cannot distinguish them.**

**Recommendation: one session per working tree.** For a project this size, parallelism buys
nothing — the remaining work is small and sequential.

If two agents genuinely need to work at once, give each its own checkout (`EnterWorktree`, or
`git worktree add`): same repository and shared history, separate files on disk, separate
branches, merged deliberately at the end. A merge conflict is visible and resolved on purpose;
a silent overwrite is neither. Commit trailers or per-session branch names are *not* a
substitute — they fix attribution after the fact and do nothing about the collision itself.

## Future iterations (not v1)

- **Crash recovery.** A ten-minute run that dies during synthesis loses all subagent work.
  Cache each subagent's result to `reports/.cache/<hash>.json` on completion and reuse it on a
  re-run of the same question — cheap insurance, and it makes iterating on `LEAD_SYSTEM` far
  less expensive since synthesis can be re-run against fixed findings.
- Local-file research tool alongside the web tools.
- Interactive follow-up turns instead of one-shot CLI.
