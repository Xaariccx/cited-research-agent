> **SUPERSEDED - see `PLAN-v2.md`.**
>
> This was the first draft. It is kept for its implementation detail, but three
> decisions in it were overridden: subagents now run `claude-sonnet-5` at medium
> effort (not Opus 5 at low), there is a hard budget ceiling (`src/budget.js`),
> and the build is staged in phases with the isolated subagent smoke test first.
> Where the two disagree, `PLAN-v2.md` wins.

# Multi-Agent Research Agent — Implementation Plan

## Context

New greenfield project at `research-agent`. The goal is a
command-line research agent that answers an open-ended question by **fanning out to
parallel subagents**, each researching one facet with web search, then synthesizing their
findings into a single cited Markdown report on disk.

The point of the project is to *own the orchestration loop* — the architecture Anthropic
uses for its own multi-agent research system: a lead agent that decomposes a question and
delegates, and short-lived subagents that each burn their own context window on one narrow
subtask and return a compressed summary. That compression is the whole trick: the lead
never sees raw search results, only distilled findings, so the lead's context stays small
while total research breadth scales with subagent count.

Decisions already made: custom orchestrator on the Messages API (not the Claude Agent SDK,
not Managed Agents), Node.js + plain JavaScript ESM matching `personal-assistant-agent`,
server-side web search + web fetch, final report written to disk.

## Architecture

```
  index.js  "How is solid-state battery manufacturing scaling in 2026?"
      │
      ▼
  LEAD AGENT  (claude-opus-5, effort xhigh, streaming)
   tools: run_subagents, write_report
      │
      ├─ run_subagents([{task}, {task}, {task}])   ← one call, N tasks, Promise.all
      │     │
      │     ├─ SUBAGENT 1 ──┐
      │     ├─ SUBAGENT 2 ──┤ each: own streaming toolRunner loop
      │     └─ SUBAGENT 3 ──┘ tools: web_search, web_fetch
      │            │           returns: compressed findings + extracted source URLs
      │            ▼
      │     [findings text] ──► back into lead's context (only this, not raw results)
      │            │
      │            └──► usage ──► src/usage.js accumulator (out of band, NOT in context)
      │
      └─ write_report(title, markdown) ──► <repo>/reports/<slug>-<date>.md
```

**Why one `run_subagents` tool taking an array, not one tool per subagent:** parallel tool
calls in a single assistant turn are possible, but a single tool that accepts a task list
makes the fan-out explicit, lets the code enforce a concurrency cap and per-task timeouts,
and guarantees all results return in one `tool_result` rather than depending on the model
to batch.

## Files

```
research-agent/
├── package.json          type: module; @anthropic-ai/sdk ^0.110.0, dotenv ^16
├── .env.example          documents ANTHROPIC_API_KEY as OPTIONAL (see Auth)
├── .gitignore            node_modules/ .env reports/
├── README.md             what it is, setup, one example run
├── index.js              CLI entry: dotenv → runLead(question) → print cost line
├── reports/              generated output (gitignored, .gitkeep)
└── src/
    ├── config.js         models, effort, caps, timeouts — all tunable knobs live here
    ├── client.js         `new Anthropic()` singleton + explicit timeout
    ├── paths.js          repo-root resolution from import.meta.url (no __dirname in ESM)
    ├── prompts.js        LEAD_SYSTEM, SUBAGENT_SYSTEM
    ├── usage.js          out-of-band usage accumulator (tokens + search count)
    ├── sources.js        deterministic URL extraction + server-tool error branch
    ├── resume.js         pause_turn resume helper (used by the subagent)
    ├── subagent.js       runSubagent({ task, focus }) → { task, findings, sources }
    ├── lead.js           runLead(question) — streaming toolRunner
    └── tools/
        ├── research.js   run_subagents tool definition
        └── report.js     write_report tool definition
```

---

## Implementation notes

### Dependencies

`@anthropic-ai/sdk` **`^0.110.0` or later** — pin it explicitly, do not write "latest".
`personal-assistant-agent` pins `^0.55.0`, which predates `toolRunner`, `betaTool`, and
`runner.pushMessages()`. Do not copy that version across.

`dotenv ^16`. No Zod — `betaTool` takes raw JSON Schema.

### Auth — and the empty-key trap

Check `ant auth status` first. If an OAuth profile is active, a bare `new Anthropic()`
picks it up and no key is needed.

**Credential resolution is `ANTHROPIC_API_KEY` → `ANTHROPIC_AUTH_TOKEN` → OAuth profile,
and an _empty_ `ANTHROPIC_API_KEY` still wins its slot.** `personal-assistant-agent` ships
`.env.example` containing a bare `ANTHROPIC_API_KEY=` and calls
`dotenv.config({ override: true })`. Copy that pattern here and anyone who relies on
`ant auth login` authenticates with an empty key and gets a 401 that looks nothing like a
config problem.

`index.js` must therefore be:

```js
import dotenv from "dotenv";
dotenv.config();                                    // no override
if (!process.env.ANTHROPIC_API_KEY) delete process.env.ANTHROPIC_API_KEY;
```

`.env.example` documents the variable as **optional**, with a comment saying to leave the
line out entirely (not blank) when using an `ant auth` profile.

### Models and request shape

Both roles run `claude-opus-5`. Differentiate by **effort**, not by model — per-turn cost
falls out of effort, and downgrading the model is the user's call. Both the subagent model
and its effort live in `config.js` as knobs so the cheap-worker variant is a one-line
change, not a refactor.

| Role | model | effort | thinking | max_tokens | streaming |
|---|---|---|---|---|---|
| Lead | `claude-opus-5` | `xhigh` | `{type:"adaptive", display:"summarized"}` | 64000 | yes |
| Subagent | `claude-opus-5` | `low` (sweep to `medium`) | `{type:"adaptive"}` | 16000 | yes |

Notes:

- **Subagent effort starts at `low`, not `medium`.** Standing guidance is `low` for
  subagents, and Opus 5 specifically is unusually strong at `low`/`medium` — effort is the
  primary cost lever on this model. Sweep `low` → `medium` during the smoke test and keep
  the cheaper setting if quality holds.
- **Both roles stream.** The lead streams so the user watches progress. The subagent
  streams for *timeout protection*: one subagent turn is several server-side searches plus
  fetches plus thinking, and a non-streaming request risks the SDK HTTP timeout. Discard
  the deltas and take `finalMessage()`.
- **SDK `timeout` is milliseconds in TypeScript/JS.** Set it explicitly in `client.js`;
  don't rely on the default.
- Do **not** pass `temperature`, `top_p`, `top_k`, or `budget_tokens` — all return 400 on
  `claude-opus-5`.
- Thinking is on by default on this model; set it explicitly anyway so intent is readable.
  `max_tokens` caps thinking **plus** response text.
- `display: "summarized"` on the lead costs nothing extra — thinking is billed identically
  under every display setting; `display` controls visibility only.

### Prompt caching

Add **top-level `cache_control: { type: "ephemeral" }`** to *both* the lead and subagent
requests. It auto-places on the last cacheable block, so it covers the tools + system
prefix *and* the growing message history.

This is the single biggest token lever in the system. Server-side search results accumulate
in the subagent's context and are re-sent on **every** iteration of its loop — over ~6
iterations that is the dominant input cost of the whole run. Caching turns those re-sends
into ~0.1× reads. The same applies to the lead, where the findings blob is re-sent each
iteration.

Keep both system prompts byte-identical across calls so the breakpoint actually hits.
`claude-opus-5`'s minimum cacheable prefix is **512 tokens** (it is 1024 on Opus 4.8 — do
not inherit that number from older code).

**Do not expect cache reads across the parallel fan-out.** A cache entry is only readable
after the first response *begins streaming*, so N concurrent requests with the same prefix
all pay full write price by design. Cross-subagent hits would require firing one subagent,
awaiting its first token, then firing the rest — not worth the latency for 3–5 subagents.
Expect reads *within* each subagent's loop from iteration 2 onward.

### Tool definitions — `betaTool`, raw JSON Schema

Use `betaTool` from `@anthropic-ai/sdk/helpers/beta/json-schema` (not `betaZodTool` — no
Zod dependency in a plain-JS project). Each tool is `{ name, description, inputSchema, run }`
and the runner calls `run` automatically.

**`run_subagents`** (`src/tools/research.js`):

- `inputSchema`: `{ tasks: [{ task: string, focus: string }] }`, 1–`MAX_SUBAGENTS` items.
- `run`: slice to the cap, then `Promise.all(tasks.map(withTimeout(runSubagent)))`.
- Wrap each `runSubagent` so one failure returns an error string rather than rejecting the
  whole `Promise.all` — a partially-successful fan-out is more useful than none.
- Wrap each in a `Promise.race` against a per-subagent ceiling (`SUBAGENT_TIMEOUT_MS`, ~5
  min) so one hung subagent can't block the fan-out.
- **If tasks were dropped by the cap, say so in the returned string** —
  `Note: N tasks exceeded the cap of M and were not run.` Otherwise the lead synthesizes as
  if coverage were complete.
- Dedup source URLs across subagents before formatting — parallel searches on adjacent
  facets overlap heavily.
- Truncate each subagent's findings defensively before they enter the lead's context. The
  prompt asks for brevity; the code enforces it.
- Return one formatted string — `## Subagent N: <focus>` + findings + sources — so the lead
  reads it as one coherent block.
- Log start/finish/elapsed per subagent to **stderr**. Without it the lead streams, then
  goes silent for minutes while subagents run inside the tool call, and the user cannot
  distinguish "working" from "hung".

**`write_report`** (`src/tools/report.js`):

- `inputSchema`: `{ title: string, markdown: string }`.
- `run`: slugify the title, write to `reports/<slug>-<YYYY-MM-DD>.md`, return the path.
- Sanitize with `path.basename()` on the slug, reject empty / `.` / `..` results, and
  confine the write to `reports/` — the filename is model-generated, treat it as untrusted.
- Handle collisions (same title, same day) with a numeric suffix rather than overwriting.
- Resolve `reports/` from the module, **not** the cwd. `__dirname` does not exist in ESM:

```js
// src/paths.js
import path from "node:path";
import { fileURLToPath } from "node:url";
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPORTS_DIR = path.join(ROOT, "reports");
```

### Source extraction (`src/sources.js`)

Do **not** let the model list URLs in prose and trust them — you get mangled and
occasionally invented links, which defeats the "every claim needs a source URL" requirement.

Walk the runner's messages for `web_search_tool_result` blocks and pull `url` / `title` from
each `web_search_result`. This helper is also where the server-tool error branch belongs:

> **Server-tool errors arrive as HTTP 200.** A `web_search_tool_result` block's `content`
> is an **array** on success and an **object** (e.g. `{ error_code: "max_uses_exceeded" }`)
> on failure. Branch on that before indexing — never `content[0]` unconditionally.

Putting both in one helper means the failure-path verification step exercises real code
rather than a hypothetical.

The subagent prompt separately asks for inline URLs next to each claim, so the lead can cite
without a separate source-mapping step. `sources.js` output is the authoritative list used
for dedup and for the report's reference section.

### Usage accounting (`src/usage.js`)

`run_subagents.run` can only return a **string** into the tool result, and we deliberately
keep usage out of the lead's context — so subagent usage has no path back through the tool
result. Use a module-level accumulator that `runSubagent` writes to and `index.js` reads at
the end.

**Sum all four token fields, not just two.** `usage.input_tokens` is only the *uncached
remainder*:

```
total prompt tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens
```

Also surface the web-search request count (searches are billed per request, roughly $10 per
1,000) — check `usage.server_tool_use` at runtime for the exact field name before relying
on it.

### Subagent loop (`src/subagent.js`)

```js
const runner = client.beta.messages.toolRunner({
  model: SUBAGENT_MODEL,
  max_tokens: 16000,
  system: [{ type: "text", text: SUBAGENT_SYSTEM }],
  cache_control: { type: "ephemeral" },     // top-level: covers tools + system + history
  thinking: { type: "adaptive" },
  output_config: { effort: SUBAGENT_EFFORT },
  tools: [
    { type: "web_search_20260209", name: "web_search", max_uses: MAX_SEARCHES },
    { type: "web_fetch_20260209",  name: "web_fetch",  max_uses: MAX_FETCHES },
  ],
  messages: [{ role: "user", content: task }],
  max_iterations: MAX_SUBAGENT_ITERATIONS,   // ~8
  stream: true,
});
```

Three things that will bite otherwise:

1. **`pause_turn` is not auto-resumed by the tool runner.** Server-side tools pause after
   ~10 internal iterations. The runner only continues after a *client* tool produces a
   result, so a paused turn silently ends the loop and returns a truncated answer — no
   error. With `stream: true`, each iteration yields a **stream, not a message**, so a bare
   `message.stop_reason` check never fires. Resolve first:

   ```js
   for await (const stream of runner) {
     const message = await stream.finalMessage();
     collectUsage(message.usage);
     collectSources(message.content);
     if (message.stop_reason === "pause_turn") {
       if (++resumes > MAX_RESUMES) break;
       runner.pushMessages({ role: "assistant", content: message.content });
     }
   }
   ```

   This is the single most likely source of "why did my subagent give up early". Factor it
   into `src/resume.js`.

2. **Cap resumes separately from iterations.** Each pause–resume consumes a
   `max_iterations` tick, so without its own counter a pathological turn eats every tick and
   the subagent returns nothing. After the loop, call `.done()` on the runner to get the
   final message and check its `stop_reason` before trusting the result.

3. **Do not also declare `code_execution`.** The `_20260209` web tools have dynamic
   filtering built in (code execution runs under the hood); a second execution environment
   confuses the model.

Cap `web_fetch` with `max_uses` too — the original design capped only search. Note
`web_fetch` can only retrieve URLs already present in the conversation, so it is inert
before the first search.

Return `{ task, focus, findings, sources }`. Usage goes to the accumulator, not the return
value.

### Lead loop (`src/lead.js`)

Same `toolRunner` with `stream: true` so the user watches progress:

```js
for await (const stream of runner) {
  stream.on("text", (t) => process.stdout.write(t));
  const message = await stream.finalMessage();
  collectUsage(message.usage);
}
```

- The lead has only **client** tools (`run_subagents`, `write_report`), so it cannot receive
  `pause_turn` — that comes from server-side tools hitting their internal iteration limit.
  A defensive check is harmless, but do not treat it as protection against anything real.
  The lead's actual failure mode is the next bullet.
- **`write_report` may never be called.** If the lead hits `max_iterations` or ends its turn
  without calling it, the run produces nothing after minutes of paid research. `runLead`
  must track whether a report path came back and, if not, write the lead's final text to
  `reports/` itself and say so on stderr.
- Set `max_iterations` (~12) as a backstop. The happy path is ~4 iterations
  (decompose → fan out → synthesize → write).
- Add top-level `cache_control` here too — the findings blob is re-sent every iteration.

### Prompts (`src/prompts.js`)

`LEAD_SYSTEM` — decompose the question into 3–5 genuinely independent facets; call
`run_subagents` **once** with all of them (parallel, not sequential); never research
directly, always delegate; after findings return, synthesize and call `write_report` exactly
once. State explicitly that subagent findings are the only research input, that every claim
in the report needs a source URL, and that URLs must come from the findings — never invent
one.

Two Opus-5 behaviors to pre-empt in `LEAD_SYSTEM`, both of which cost tokens:

- **It writes long files to disk.** `write_report` is exactly that path. Add a
  deliverable-length instruction: match length to substance; no filler sections, no
  redundant summaries, no boilerplate.
- **It expands task scope.** Add a scope-discipline line so it does not add research facets
  nobody asked for.

`SUBAGENT_SYSTEM` — you research one narrow facet; search and fetch aggressively; return a
compressed summary, not raw excerpts; put the source URL inline next to each claim; if
sources conflict, say so rather than picking one. Give a **concrete** cap — ≤400 words, one
bullet per claim — rather than a vague "be brief". The code truncates as a backstop.

**Keep pressure language out of both prompts.** Opus 5 follows plain instructions closely;
`CRITICAL:` / `MUST` / `ALWAYS` styling causes over-triggering rather than compliance.

### Deferred

**`output_config.task_budget`** — beta, requires streaming, 20k minimum. Real value for long
agentic loops, but the lead runs ~4 iterations. Add only if the lead is observed
over-running.

**A second gap-filling fan-out round** — the lead calls `run_subagents` once by design. A
bounded second round is a natural extension once round one is solid; it needs its own cap so
the loop cannot recurse indefinitely.

---

## Verification

1. `npm install` in `research-agent/`, then confirm auth resolves: `ant auth status`, or
   that `.env` has a real key. Specifically verify that an **absent or commented-out**
   `ANTHROPIC_API_KEY` falls through to the OAuth profile rather than 401ing.
2. **Confirm the system prompts are cacheable deterministically**, not by inference:

   ```js
   await client.messages.countTokens({ model: MODEL, system: [{ type: "text", text: SUBAGENT_SYSTEM }] });
   ```

   Anything under 512 tokens will silently never cache.
3. **Smoke-test a subagent in isolation** before wiring the lead — a one-off script calling
   `runSubagent({ task: "What did Anthropic ship in the last month?" })`. Confirm it returns
   findings **with source URLs** and does not stop early. This isolates the `pause_turn`
   handling, the piece most likely to be wrong. Run it at `effort: "low"` and again at
   `"medium"`; keep `low` if quality holds.
4. **Cache check, done right.** Within a *single* subagent run, `cache_read_input_tokens`
   should be non-zero from iteration 2 onward. Zero reads across the parallel fan-out is
   expected on a cold start and is **not** a bug — do not go debugging prompt stability
   because of it.
5. Full run: `node index.js "How is solid-state battery manufacturing scaling in 2026?"`
   - Expect streamed lead reasoning, per-subagent progress lines on stderr while the fan-out
     runs, then a synthesized report.
6. Check `reports/` contains one dated `.md` file whose claims carry source links, and that
   it was written next to the repo — not next to wherever `node` happened to be invoked.
7. Check the printed cost line: all four token fields summed, plus search count. Sanity-check
   that total prompt tokens exceed `input_tokens` alone (proving the cache fields are
   included).
8. **Failure path:** temporarily set `MAX_SEARCHES` to 1 and re-run to confirm a
   `max_uses_exceeded` server-tool error is handled by `sources.js` as an error string, not
   a crash.
9. **Truncation path:** confirm the report fallback fires by temporarily setting the lead's
   `max_iterations` to 2 — the run should still leave a file on disk.

---

## Build order

1. `config.js`, `paths.js`, `client.js`, `usage.js` — the plumbing, no API calls yet.
2. `prompts.js` + `countTokens` check (verification step 2) — confirms cacheability before
   anything expensive is built on top.
3. `sources.js` + `resume.js` + `subagent.js`, with the standalone smoke test
   (verification step 3). **Do not proceed until a subagent returns cited findings without
   stopping early.**
4. `tools/research.js` — cap, timeouts, dedup, truncation, dropped-task note, stderr logs.
5. `tools/report.js` — slug sanitization, collision handling, repo-relative path.
6. `lead.js` + `index.js` — streaming loop, report fallback, cost line.
7. `README.md` with one worked example run.
