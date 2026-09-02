# Multi-Agent Research Agent

## Context

New greenfield project at `research-agent`. A command-line research
agent that answers an open-ended question by **fanning out to parallel subagents**, each
researching one facet with web search, then synthesizing their findings into a single cited
Markdown report on disk.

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
      └─ write_report(title, markdown) ──► ./reports/<slug>-<date>.md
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

```
research-agent/
├── package.json          type: module; engines.node >=22; @anthropic-ai/sdk, dotenv
├── .env.example / .gitignore / README.md
├── index.js              CLI entry: argv question → runLead()
├── reports/              generated output (gitignored, .gitkeep)
├── scripts/
│   └── smoke-subagent.js Phase 1 harness — runs one subagent, no lead
└── src/
    ├── config.js         models, effort, caps, budget ceiling, pricing table
    ├── client.js         Anthropic client singleton
    ├── prompts.js        LEAD_SYSTEM, SUBAGENT_SYSTEM
    ├── resume.js         pause_turn resume helper (lead + subagent)
    ├── budget.js         usage accumulator + hard ceiling
    ├── limits.js         concurrency semaphore + 429 backoff
    ├── warm.js           prompt-cache pre-warm
    ├── subagent.js       runSubagent({ task }) → { findings, excerpts, sources, usage }
    ├── lead.js           runLead(question) — streaming toolRunner
    └── tools/
        ├── research.js   run_subagents
        └── report.js     write_report
```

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

### The `pause_turn` fix

Server-side tools pause after ~10 internal iterations. The tool runner only continues after a
*client* tool returns a result, so a paused turn ends the loop and is returned as the final
message — no error, no warning, just a truncated answer. The fix is to detect it and push the
paused assistant turn back onto the runner, which resumes it:

```js
// src/resume.js
export function resumeIfPaused(runner, message) {
  if (message.stop_reason === "pause_turn") {
    runner.pushMessages({ role: "assistant", content: message.content });
    return true;
  }
  return false;
}
```

```js
// src/subagent.js — non-streaming, so each iteration yields a message directly
const runner = client.beta.messages.toolRunner({
  model: SUBAGENT_MODEL, max_tokens: 16000,
  system: [{ type: "text", text: SUBAGENT_SYSTEM, cache_control: { type: "ephemeral" } }],
  thinking: { type: "adaptive" },
  output_config: { effort: "medium" },
  tools: [
    { type: "web_search_20260209", name: "web_search", max_uses: MAX_SEARCHES },
    { type: "web_fetch_20260209",  name: "web_fetch"  },
  ],
  max_iterations: MAX_SUBAGENT_ITERATIONS,   // pause/resume consumes a tick — budget for it
  messages: [{ role: "user", content: task }],
});

let last;
for await (const message of runner) {
  last = message;
  resumeIfPaused(runner, message);
  recordUsage(message.usage, SUBAGENT_MODEL);   // wired in Phase 2
}
if (last?.stop_reason === "pause_turn") {
  // hit max_iterations while still paused — findings are incomplete, flag them
}
```

Each pause–resume consumes a `max_iterations` tick, so a capped run can still end paused.
Check the final `stop_reason` after the loop and mark those findings as incomplete rather than
passing them to the lead as if they were finished.

Two more traps in the same loop:
- **Do not also declare `code_execution`.** The `_20260209` web tools have dynamic filtering
  built in (code execution runs underneath); a second execution environment confuses the model.
- **Server-tool errors arrive as HTTP 200.** A `web_search_tool_result` block's `content` is an
  *array* on success and an *object* on failure (e.g. `{error_code: "max_uses_exceeded"}`).
  Branch on that — never index `content[0]` unconditionally.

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
3. **Open three cited URLs by hand and confirm each quote appears verbatim.** This is the one
   failure the code cannot catch. Repeat on a second, unrelated question before moving on.
4. Set `MAX_SEARCHES = 1` and re-run: a `max_uses_exceeded` error should surface as an error
   string, not a crash.

## Phase 2 — Budget, caching, rate limits

Infrastructure the fan-out needs. Still no lead agent.

### Budget ceiling — two layers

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
Verify the beta flag is accepted on the `toolRunner` path; if not, drop it and rely on the
hard ceiling alone.

### Prompt-cache pre-warm (`src/warm.js`)

A cache entry only becomes readable once the first response begins streaming, so N subagents
fired simultaneously **all miss and all pay full price**. The fix is to write the cache once
before the fan-out, with a zero-output request at startup:

```js
await client.messages.create({
  model: SUBAGENT_MODEL,            // caches are model-scoped — must match the subagents
  max_tokens: 0,
  system: [{ type: "text", text: SUBAGENT_SYSTEM, cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: "warmup" }],
});
```

The API runs prefill, writes the cache, and returns immediately with `content: []` and zero
output tokens billed. Constraints: `max_tokens: 0` is rejected alongside `stream: true`,
enabled thinking, `output_config.format`, or a forced `tool_choice` — so the warm call omits
all of those. Put `cache_control` on the system block, not top-level auto-caching, or the
entry keys to the placeholder message.

Two conditions, both worth checking before keeping this:
- **Sonnet 5's minimum cacheable prefix is 1024 tokens**, not Opus 5's 512. If
  `SUBAGENT_SYSTEM` is shorter, nothing caches and the warm call is pure waste — either grow
  the prompt or drop `warm.js`.
- 5-minute default TTL is fine, since the fan-out fires seconds later. No re-warm loop.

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

`write_report`: `{ title, markdown }` → slugify, write `reports/<slug>-<YYYY-MM-DD>.md`, return
the path. The filename is model-generated — sanitize with `path.basename()` and confine the
write to `reports/`.

`LEAD_SYSTEM`: decompose into 3–5 genuinely independent facets; call `run_subagents` **once**
with all of them; never research directly, always delegate; synthesize and call `write_report`
exactly once. State that subagent findings are the only research input, that every claim needs
a source URL, and that quotes must be reproduced exactly as the subagent returned them.
**Target 2–4 pages** — Opus 5 writes long by default and writes longer still to disk, so the
length instruction has to be explicit.

## Phase 5 — End-to-end

`node index.js "How is solid-state battery manufacturing scaling in 2026?"`

**Verify:**
1. Streamed lead reasoning → visible pause while subagents run → synthesized report.
2. `reports/` holds one dated `.md` whose claims carry source links.
3. **Hand-check three citations and their quotes again**, this time through the full pipeline —
   the lead can degrade a quote in synthesis even when the subagent returned it correctly.
4. Usage line lands under the ceiling; sanity-check it against the Console.
5. Re-run the same question and confirm cache reads appear.

---

## Future iterations (not v1)

- **Crash recovery.** A ten-minute run that dies during synthesis loses all subagent work.
  Cache each subagent's result to `reports/.cache/<hash>.json` on completion and reuse it on a
  re-run of the same question — cheap insurance, and it makes iterating on `LEAD_SYSTEM` far
  less expensive since synthesis can be re-run against fixed findings.
- Local-file research tool alongside the web tools.
- Interactive follow-up turns instead of one-shot CLI.
