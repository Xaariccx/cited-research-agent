// Every tunable knob in the project lives here. Nothing else should hardcode a
// model id, cap, timeout, or price.

// A few caps accept an env override so experiments (and failure-path tests) do
// not require editing this file. Env wins when set to a valid positive number.
// Requires src/env.js to have been imported first -- it loads .env.
function envFloat(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

// ── Models ───────────────────────────────────────────────────────────────────
// The lead synthesizes and is worth Opus 5. Subagents do bounded
// search-and-summarize work, which is where nearly all the token volume lives --
// so that is where the cost saving lives too. Swapping SUBAGENT_MODEL back to
// "claude-opus-5" is a one-line change; PRICING below is keyed by model id so the
// cost estimate follows automatically.
export const LEAD_MODEL = "claude-opus-5";
export const SUBAGENT_MODEL = "claude-sonnet-5";

// Effort is the primary cost lever. "medium" is the subagent starting point --
// sweep it down to "low" during the smoke test and keep the cheaper setting if
// citation quality holds.
export const LEAD_EFFORT = "xhigh";
export const SUBAGENT_EFFORT = "medium";

// max_tokens caps thinking *plus* response text.
export const LEAD_MAX_TOKENS = 64000;
export const SUBAGENT_MAX_TOKENS = 16000;

// ── Loop bounds ──────────────────────────────────────────────────────────────
// The lead's happy path is ~4 iterations (decompose -> fan out -> synthesize ->
// write). This is a backstop, not a target.
export const LEAD_MAX_ITERATIONS = 12;
export const SUBAGENT_MAX_ITERATIONS = 8;

// pause_turn resumes are capped separately from iterations. Each resume also
// consumes a max_iterations tick, so without its own ceiling one pathological
// turn eats every tick and the subagent returns nothing.
export const MAX_RESUMES = 3;

// ── Fan-out ──────────────────────────────────────────────────────────────────
// How many facets the lead may request. Width, NOT concurrency -- see below.
//
// Measured in Phase 1: one subagent costs ~$0.22 at 5 fetches and ~$0.43 at 10.
// Fetches are the dominant lever -- each pulls a full page into a context the
// server re-reads on every internal iteration. 4 subagents x 6 fetches keeps a
// full run inside the $2 ceiling with room for the lead's synthesis.
export const MAX_SUBAGENTS = envInt("RA_MAX_SUBAGENTS", 4);

// How many subagents may be IN FLIGHT at once. Deliberately lower than the fan-
// out width.
//
// These were the same number until Phase 5, and that was a real bug. Server-side
// web search is throttled per account, so concurrent web-tool subagents starve
// each other rather than sharing capacity:
//
//   4 concurrent, no web tools ....... all 4 finished in ~3s
//   3 concurrent, with web tools ..... all succeeded, but slowest took 273s
//   4 concurrent, with web tools ..... 1 succeeded, 3 hung past 600s having
//                                      completed 0 iterations and 0 sources
//
// A hung request is the worst outcome available: it costs the full facet, the
// wall-clock wait, and whatever was spent before the abort. Running narrower
// trades wall time for work that actually completes.
export const FANOUT_CONCURRENCY = envInt("RA_FANOUT_CONCURRENCY", 3);
// Jittered delay between dispatches. Firing N identical requests simultaneously
// invites a synchronized 429 burst, and retrying a burst just re-collides.
export const DISPATCH_STAGGER_MS = 150;
// Per-subagent ceiling so one hung subagent cannot block the whole fan-out.
//
// Raised from 5 to 10 minutes after a Phase 5 run lost 3 of 4 facets to it. A
// single subagent was already measured at 273s in Phase 3 with 3 running; server
// -side web tools get slower as concurrency rises, so 5 minutes was inside the
// normal range rather than safely outside it. An abort costs the whole facet and
// everything already spent on it, so this errs long -- the budget ceiling, not
// the clock, is what should stop a runaway.
export const SUBAGENT_TIMEOUT_MS = envInt("RA_SUBAGENT_TIMEOUT_MS", 10 * 60 * 1000);
// Defensive backstop on what enters the lead's context. The subagent prompt asks
// for <=400 words; the code enforces a ceiling regardless of what comes back.
// Raised from 6000 after a Phase 5 facet was cut mid-sentence at "Stack-pressure
// a—", taking its whole source list with it. 4 facets x 8000 chars is ~8k tokens
// of lead context against the ~870k a run already moves, so the headroom is free
// and the truncation it prevents was not.
export const MAX_FINDINGS_CHARS = 8000;

// When the model never emits its own SOURCES section, the harness rebuilds one
// from the URLs the tools actually returned (see subagent.js). Bounded, because a
// subagent can retrieve 70+ URLs and an unbounded list would crowd out the very
// prose it exists to support.
export const MAX_RECONSTRUCTED_SOURCES = envInt("RA_MAX_RECONSTRUCTED_SOURCES", 20);

// One extra turn, offered only when a subagent retrieved sources but produced
// zero verifiable quotes -- the structural signature of "I got results, then
// told the lead I found nothing." Prompt wording alone cut this from 3/3 facets
// (run 1) to 1/4 (run 3), not to zero, so this is the backstop for whatever the
// prompt does not catch. The search history and its cache entry are still live
// in the conversation, so the nudge costs one more turn and a few cents, never a
// second subagent.
export const NUDGE_SURRENDERED_SUBAGENTS = process.env.RA_SKIP_NUDGE !== "1";

// Re-dispatch a facet that timed out having retrieved NOTHING. This stall has
// cost a facet in three of four full runs -- run 4 lost the most-watched slice
// of the question to it while $2.00 of the ceiling went unspent. A zero-source
// abort produced no findings and almost no spend, so the retry costs wall time
// and little else; the budget gate still applies. Facets that timed out holding
// sources are NOT retried -- that work is expensive to repeat and only partly
// lost. See retryStalled() in tools/research.js.
export const RETRY_ZERO_SOURCE_TIMEOUTS = process.env.RA_SKIP_STALL_RETRY !== "1";

// Quote fidelity runs over plain HTTP, so it costs nothing but a little wall
// time. On by default: the lead's report is only as trustworthy as the quotes
// underneath it, and a flagged bad quote is far cheaper than a published one.
export const VERIFY_QUOTES_IN_FANOUT = process.env.RA_SKIP_QUOTE_CHECK !== "1";

// ── Budget ───────────────────────────────────────────────────────────────────
// Hard client-side ceiling, checked before dispatching a subagent and between
// lead iterations. This is the layer that actually stops spending -- the lead's
// task_budget is only a suggestion the model can see. Override with --budget.
// Sized so FOUR facets are actually admitted, because admission control -- not
// this number alone -- decides the fan-out width. affordableFacets() computes
// floor((ceiling - spent - LEAD_RESERVE_USD) / ESTIMATED_SUBAGENT_COST_USD), so
// a ceiling that merely covers four facets in total still dispatches three:
//
// The trap is that pre-dispatch spend is NOT small. The lead's decompose turn --
// Opus 5 at xhigh, plus the cache write of its system prompt -- accounted for
// ~92% of all lead spend in run 2 ($0.4574 total across 3 iterations, and the
// fan-out was already gated by then). Sizing this from the lead's *total* cost
// therefore under-provisions by roughly 4x:
//
//   $3.50 -> admits 4 only if pre-dispatch spend <= $0.42   <- run 2 missed by cents
//   $4.00 -> admits 4 only if pre-dispatch spend <= $0.92
//
// Measured run 2: $2.13 for 3 facets. Four should land near $2.80, so $4.00 is
// margin rather than a target. Re-derive both this and
// ESTIMATED_SUBAGENT_COST_USD whenever the tool budget or lead effort changes --
// which is exactly what did NOT happen between commits: the tool budget was
// restored from 4/3 back to 8/5, but ESTIMATED_SUBAGENT_COST_USD was set back
// down to $0.70 with a comment that still says "at the current 4-search/3-fetch
// budget." An estimate measured under a smaller tool budget UNDER-prices the
// larger one currently in effect, and an estimate that drifts low is what
// silently dropped the fourth facet before (a run reaching $3.09 against a
// $3.00 ceiling). Recomputed for 8 search / 5 fetch, using the $0.85 measured
// at 8/6 in Phase 1 (a same-order tool budget) and the $0.92 worst-case
// pre-dispatch lead spend from run 2's comment above:
//
//   floor((C - 0.4 - 0.92) / 0.85) >= 4  =>  C >= 4.72
export const BUDGET_CEILING_USD = envFloat("RA_BUDGET_USD", 5.0);

// Held back from the fan-out so the lead can always afford to synthesize.
//
// Without this the subagents can spend the entire ceiling and the run stops
// before write_report -- which is exactly what happened in Phase 5: the research
// was bought and paid for, then thrown away for want of the synthesis step.
// A run that gathers findings and writes nothing has wasted all of it.
export const LEAD_RESERVE_USD = envFloat("RA_LEAD_RESERVE_USD", 0.4);

// What one subagent is expected to cost. Used for ADMISSION CONTROL: how many
// facets we can afford must be decided before dispatch, because subagents run
// concurrently and a pre-dispatch spend check is useless when every one of them
// passes it before any has spent a cent. That is exactly how a run reached
// $3.09 against a $3.00 ceiling with a $0.40 reserve that never engaged.
//
// Measured, not guessed -- and re-derived here for the tool budget actually in
// effect (8 search / 5 fetch), not the 4/3 budget a prior commit measured
// against before the cap was restored:
//   Phase 1, 8 search / 6 fetch (same order, one more fetch) ... $0.90/facet
//   run 2, 4 search / 3 fetch, all hit the search cap ........... $0.48/facet
//
// $0.85 sits just under the closer measurement, with the same margin logic as
// before: an estimate that drifts LOW re-creates the $3.09-against-$3.00
// overshoot this exists to prevent; drifting high only under-uses the ceiling.
// Whichever way it moves, it must move with BUDGET_CEILING_USD above -- they
// are solved together, not independently.
export const ESTIMATED_SUBAGENT_COST_USD = envFloat("RA_SUBAGENT_COST_USD", 0.85);

// How many unlocatable quotes to name for the lead per facet. A count alone is
// not actionable -- told "3 of 14 were not found" without being told which, the
// lead can only caveat the whole facet, which is what happened in run 2.
export const MAX_LISTED_BAD_QUOTES = envInt("RA_MAX_LISTED_BAD_QUOTES", 6);
// Soft, lead-only. Tells the model its ceiling so it wraps up gracefully instead
// of being cut off mid-synthesis. Minimum 20,000; requires streaming.
export const LEAD_TASK_BUDGET_TOKENS = 120000;

// ── Server-side tools ────────────────────────────────────────────────────────
// The _20260209 variants have dynamic filtering built in (code execution runs
// under the hood), so do NOT additionally declare code_execution -- a second
// execution environment confuses the model.
export const WEB_SEARCH_TOOL_TYPE = "web_search_20260209";
export const WEB_FETCH_TOOL_TYPE = "web_fetch_20260209";
export const MAX_SEARCHES = envInt("RA_MAX_SEARCHES", 8);
// web_fetch can only retrieve URLs already present in the conversation, so it is
// inert before the first search. This is the single largest cost driver in the
// project -- raising it from 5 to 10 doubled per-subagent cost and quadrupled
// wall time in Phase 1 testing. Change it with measurements, not intuition.
export const MAX_FETCHES = envInt("RA_MAX_FETCHES", 5);

// ── Client ───────────────────────────────────────────────────────────────────
// The TypeScript/JS SDK takes `timeout` in MILLISECONDS (the Python SDK takes
// seconds). Set it explicitly rather than relying on the 10-minute default.
export const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_RETRIES = 4;

// ── Pricing (USD per MTok) ───────────────────────────────────────────────────
// Keyed by model id because the lead and subagents run different models -- a
// single flat table would price every subagent call at Opus rates and overstate
// the estimate. Cache write is 1.25x input, cache read is 0.1x input.
//
// Sonnet 5 carries introductory pricing of $2/$10 through 2026-08-31; the
// standard $3/$15 is used here deliberately so the estimate never reads low.
export const PRICING = {
  "claude-opus-5": {
    inputPerMTok: 5.0,
    outputPerMTok: 25.0,
    cacheWritePerMTok: 6.25,
    cacheReadPerMTok: 0.5,
  },
  "claude-sonnet-5": {
    inputPerMTok: 3.0,
    outputPerMTok: 15.0,
    cacheWritePerMTok: 3.75,
    cacheReadPerMTok: 0.3,
  },
};

// Billed per request, independent of tokens, and not attributable to a model.
export const WEB_SEARCH_PER_REQUEST_USD = 0.01; // ~$10 per 1,000 searches
