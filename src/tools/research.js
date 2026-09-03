import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { assertUnderBudget, BudgetExceededError, getCeilingUsd } from "../budget.js";
import {
  ESTIMATED_SUBAGENT_COST_USD,
  LEAD_RESERVE_USD,
  MAX_LISTED_BAD_QUOTES,
  MAX_SUBAGENTS,
  RETRY_ZERO_SOURCE_TIMEOUTS,
  VERIFY_QUOTES_IN_FANOUT,
} from "../config.js";
import { createLimiter } from "../limits.js";
import { extractQuotedClaims, summarize, verifyQuotes } from "../quotes.js";
import { runSubagent } from "../subagent.js";
import { estimateCostUsd } from "../usage.js";

// The fan-out. One tool call, N parallel subagents, one string back.
//
// A task list rather than one tool per subagent: it makes the fan-out explicit,
// lets the code enforce concurrency, and returns everything in a single
// tool_result instead of depending on the model to batch its calls.
//
// The lead sees ONLY what this function returns. That is the whole compression
// mechanism -- raw search results and page content stay inside each subagent's
// own context window and never reach the lead.

/**
 * How many facets this run can still afford.
 *
 * Admission control, not a spend check. Subagents run concurrently, so by the
 * time any of them has spent anything they have all already passed a
 * spend-based gate -- which is why the reserve failed to protect synthesis on
 * an earlier run. Deciding the count up front, from an estimated per-subagent
 * cost, is the only check that can bind.
 *
 * Always admits at least one: a run that researches nothing produces nothing,
 * and the ceiling still stops it afterwards.
 */
export function affordableFacets(
  requested,
  { spentUsd, ceilingUsd, reserveUsd = LEAD_RESERVE_USD, perSubagentUsd = ESTIMATED_SUBAGENT_COST_USD } = {},
) {
  const available = ceilingUsd - reserveUsd - spentUsd;
  if (!Number.isFinite(perSubagentUsd) || perSubagentUsd <= 0) return requested;
  const affordable = Math.floor(available / perSubagentUsd);
  return Math.max(1, Math.min(requested, affordable));
}

function label(index, focus) {
  return `Subagent ${index + 1} — ${focus}`;
}

/** Free (plain HTTP). Annotates quotes the cited page does not actually contain. */
async function checkQuotes(findings) {
  const claims = extractQuotedClaims(findings);
  if (claims.length === 0) return null;
  try {
    const results = await verifyQuotes(claims);
    return {
      ...summarize(results),
      // summarize() counts and discards. A count is not actionable: told "3 of 14
      // quotes were not found" without being told WHICH, the lead can only
      // caveat the whole facet or ignore the warning. Both happened in run 2.
      //
      // Only not_found travels. "unreachable" means a paywall or bot filter beat
      // the checker -- inconclusive, and asking the lead to drop a claim on that
      // basis would discard good research.
      // Distinct key: summarize() already defines `notFound` as a COUNT, and
      // shadowing it with an array turns every `notFound > 0` guard into a
      // silent false (an array coerces to NaN in a numeric comparison).
      notFoundClaims: results.filter((r) => r.status === "not_found").map((r) => ({
        quote: r.quote,
        url: r.url,
      })),
    };
  } catch {
    // Verification is a bonus, never a reason to lose research.
    return null;
  }
}

/**
 * Run every task, isolating failures. One subagent blowing up must not discard
 * the others' work -- a partially successful fan-out is still useful, and the
 * lead is told exactly which facets are missing.
 */
export async function runResearchFanout(
  allTasks,
  // `runner` is injectable so the fan-out's failure isolation and concurrency can
  // be tested offline against a fake, with no API spend.
  { limiter = createLimiter(), runner = runSubagent, verify = VERIFY_QUOTES_IN_FANOUT } = {},
) {
  const started = Date.now();

  // Decide affordability BEFORE dispatch -- see affordableFacets().
  const limit = affordableFacets(allTasks.length, {
    spentUsd: estimateCostUsd(),
    ceilingUsd: getCeilingUsd(),
  });
  const tasks = allTasks.slice(0, limit);
  const dropped = allTasks.slice(limit).map((entry, i) => ({
    ok: false,
    index: limit + i,
    focus: entry.focus?.trim() || entry.task,
    budgetStopped: true,
    error: `not dispatched — the remaining budget affords ${limit} of ${allTasks.length} facets`,
  }));
  for (const d of dropped) {
    console.error(`[fanout] SKIPPED ${label(d.index, d.focus)}: ${d.error}`);
  }

  const settled = await Promise.all(
    tasks.map((entry, i) =>
      limiter.run(async () => {
        const focus = entry.focus?.trim() || entry.task;
        try {
          const result = await runner({ task: entry.task, focus });
          const quotes = verify ? await checkQuotes(result.findings) : null;
          return { ok: true, index: i, focus, result, quotes };
        } catch (error) {
          // The lead sees only formatFanout's prose. Without this line a failing
          // fan-out is invisible to whoever is running the command.
          console.error(
            `[fanout] FAILED ${label(i, focus)}: ${error?.name ?? "Error"}` +
              `${error?.status ? ` (HTTP ${error.status})` : ""} — ${error?.message ?? error}`,
          );
          return {
            ok: false,
            index: i,
            focus,
            // Budget aborts are expected control flow, not crashes. Naming them
            // distinctly stops the lead reading a spend stop as a research gap.
            budgetStopped: error instanceof BudgetExceededError,
            // Marks the one failure worth a second attempt -- see retryStalled().
            zeroSourceTimeout: isZeroSourceTimeout(error),
            error: error?.message ?? String(error),
          };
        }
      }),
    ),
  );

  const retried = await retryStalled(settled, { tasks, runner, verify, limiter });

  return { settled: [...retried, ...dropped], elapsedMs: Date.now() - started, limiter };
}

/** A timeout that produced nothing: no findings, and near-zero spend to repeat. */
export function isZeroSourceTimeout(error) {
  return Boolean(error?.timedOut) && (error.retrievedCount ?? 0) === 0;
}

/**
 * Re-dispatch facets that stalled without retrieving anything.
 *
 * This failure has now cost a facet in three of four full runs, and it is always
 * the same shape: the request comes back once (or not at all) with zero sources
 * indexed, then hangs until the clock kills it. The likeliest cause is a
 * pause_turn resume that never returns, and nothing on this side can prevent it.
 *
 * What we can do is not accept it. The lost facet produced no findings and
 * almost no spend, so a second attempt costs wall time and little else -- and in
 * run 4 the facet lost this way was the single most-watched slice of the
 * question, while $2.00 of the ceiling went unspent.
 *
 * Deliberately SERIAL and after the first wave: server-side web tools starve
 * each other under concurrency, and this facet has already lost that fight once.
 * Retrying it into the same traffic that stalled it would just reproduce the
 * failure more expensively.
 */
async function retryStalled(settled, { tasks, runner, verify, limiter }) {
  if (!RETRY_ZERO_SOURCE_TIMEOUTS) return settled;

  const stalled = settled.filter((s) => !s.ok && s.zeroSourceTimeout);
  if (stalled.length === 0) return settled;

  const byIndex = new Map(settled.map((s) => [s.index, s]));

  for (const s of stalled) {
    const entry = tasks[s.index];
    if (!entry) continue;

    // The budget gate still applies: a retry is cheap, not free, and the reserve
    // exists so the lead can always afford to write up whatever did survive.
    try {
      assertUnderBudget(`retry: ${s.focus}`, { reserveUsd: LEAD_RESERVE_USD });
    } catch (error) {
      if (!(error instanceof BudgetExceededError)) throw error;
      console.error(`[fanout] RETRY SKIPPED ${label(s.index, s.focus)}: ${error.message}`);
      break;
    }

    console.error(
      `[fanout] RETRY ${label(s.index, s.focus)}: stalled with 0 sources, re-dispatching alone`,
    );

    try {
      const result = await runner({ task: entry.task, focus: s.focus });
      const quotes = verify ? await checkQuotes(result.findings) : null;
      byIndex.set(s.index, { ok: true, index: s.index, focus: s.focus, result, quotes, retried: true });
    } catch (error) {
      console.error(
        `[fanout] RETRY FAILED ${label(s.index, s.focus)}: ${error?.message ?? error}`,
      );
      // Keep the ORIGINAL failure record, annotated. A retry that also failed
      // does not make the facet twice as missing.
      byIndex.set(s.index, { ...s, retried: true, retryError: error?.message ?? String(error) });
    }
  }

  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

/** Render the fan-out for the lead. This text is the lead's entire research input. */
export function formatFanout({ settled }) {
  const succeeded = settled.filter((s) => s.ok);
  const failed = settled.filter((s) => !s.ok);

  if (succeeded.length === 0) {
    const why = failed.map((f) => `- ${label(f.index, f.focus)}: ${f.error}`).join("\n");
    return (
      `NO RESEARCH WAS COLLECTED. Every subagent failed:\n${why}\n\n` +
      `Do not attempt to answer from your own knowledge. Report the failure.`
    );
  }

  const blocks = succeeded.map((s) => {
    const notes = [];
    if (s.result.incomplete) {
      notes.push("INCOMPLETE: this subagent stopped early; its coverage is partial.");
    }
    if (s.result.unverifiedCitations.length > 0) {
      notes.push(
        `UNVERIFIED URLS (cited but never retrieved — do not reuse): ` +
          s.result.unverifiedCitations.join(", "),
      );
    }
    if (s.quotes?.notFound > 0) {
      const listed = (s.quotes.notFoundClaims ?? []).slice(0, MAX_LISTED_BAD_QUOTES);
      const clip = (q) => (q.length > 140 ? `${q.slice(0, 140)}…` : q);
      notes.push(
        [
          `QUOTE CHECK: ${s.quotes.notFound} of ${s.quotes.total} quotes were NOT found on the ` +
            `page they cite. Do not repeat these, and drop any claim resting on them:`,
          ...listed.map((c) => `    · "${clip(c.quote)}" — ${c.url}`),
          s.quotes.notFound > listed.length
            ? `    (${s.quotes.notFound - listed.length} further unlocatable quotes not listed)`
            : null,
        ]
          .filter(Boolean)
          .join("\n> "),
      );
    }
    if (s.quotes && s.quotes.notFound === 0 && s.quotes.verified > 0) {
      notes.push(`QUOTE CHECK: ${s.quotes.verified}/${s.quotes.total} quotes verified verbatim.`);
    }
    if (s.result.sourcesReconstructed) {
      notes.push(
        "RECONSTRUCTED SOURCES: this subagent did not deliver its own source list, so the " +
          "harness rebuilt it from the URLs actually retrieved. The URLs are real and were " +
          "retrieved this session, but they are NOT matched to individual claims — cite them " +
          "as general sources for this facet, never as the source of a specific quote.",
      );
    }

    return [
      `## ${label(s.index, s.focus)}`,
      notes.length ? notes.map((n) => `> ${n}`).join("\n") : null,
      "",
      s.result.findings,
    ]
      .filter((part) => part !== null)
      .join("\n");
  });

  const missing = failed.length
    ? [
        "",
        "## Facets with NO findings",
        ...failed.map(
          (f) =>
            `- ${label(f.index, f.focus)} — ${
              f.budgetStopped ? "stopped by the spend ceiling" : f.error
            }`,
        ),
        "Say plainly in the report that these were not researched. Do not fill the gap from memory.",
      ].join("\n")
    : "";

  return `${blocks.join("\n\n")}${missing}`;
}

/**
 * Per-run factory, so the caller can inspect the fan-out afterwards. The static
 * `researchTool` export below is the same thing without the record.
 */
export function createResearchTool() {
  const runs = [];

  const tool = betaTool({
    name: "run_subagents",
    description: RESEARCH_DESCRIPTION,
    inputSchema: RESEARCH_SCHEMA,
    run: async ({ tasks }) => {
      const limiter = createLimiter();
      const out = await runResearchFanout(tasks, { limiter });
      const text = formatFanout(out);
      runs.push({
        // Exactly what the lead was handed. Kept so a run that never reaches
        // write_report can still be salvaged to disk -- the findings are the
        // expensive part, and the lead's failure to synthesize them is no
        // reason to throw them away.
        text,
        facets: out.settled.map((s) => ({
          focus: s.focus,
          ok: s.ok,
          error: s.ok ? null : s.error,
          budgetStopped: Boolean(s.budgetStopped),
          sources: s.ok ? s.result.sources.length : 0,
          incomplete: s.ok ? s.result.incomplete : null,
          quotes: s.quotes ?? null,
          elapsedMs: s.ok ? s.result.elapsedMs : null,
          // A facet can print "ok, 79 sources" while telling the lead it found
          // nothing. These are the three signals that distinguish the two, and
          // runSubagent already returned all of them -- they were simply never
          // surfaced, so the contradiction was only visible by reading the
          // finished report.
          stopReason: s.ok ? s.result.stopReason : null,
          wellFormed: s.ok ? s.result.wellFormed : null,
          truncated: s.ok ? s.result.truncated : null,
          toolErrors: s.ok ? (s.result.toolErrors ?? []) : [],
          // A facet that only succeeded on the second attempt should not read as
          // a clean first-pass success -- the stall it recovered from is the
          // thing worth watching across runs.
          retried: Boolean(s.retried),
          // True when this facet looked like surrender -- sources retrieved, no
          // quotes -- and got one follow-up turn to write them up instead.
          nudged: s.ok ? Boolean(s.result.nudged) : false,
        })),
        limiter: limiter.stats(),
        elapsedMs: out.elapsedMs,
      });
      return text;
    },
  });

  return { tool, runs };
}

const RESEARCH_DESCRIPTION =
    "Research several independent facets of the question in parallel. Each facet is handled " +
    "by its own subagent with its own web search budget, and returns compressed findings with " +
    "sources. Call this ONCE with every facet you want researched — calling it repeatedly " +
    "wastes budget and time. You cannot search the web yourself; this is the only way to " +
    "gather information.";

const RESEARCH_SCHEMA = {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        minItems: 1,
        maxItems: MAX_SUBAGENTS,
        description:
          "One entry per independent facet. Facets should not overlap — duplicated work " +
          "costs the same as new work and returns less.",
        items: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description:
                "The self-contained research question for this subagent. It sees none of " +
                "the conversation, so include every detail it needs.",
            },
            focus: {
              type: "string",
              description: "A short label for this facet, used in the report structure.",
            },
          },
          required: ["task", "focus"],
          additionalProperties: false,
        },
      },
    },
  required: ["tasks"],
  additionalProperties: false,
};

export const researchTool = betaTool({
  name: "run_subagents",
  description: RESEARCH_DESCRIPTION,
  inputSchema: RESEARCH_SCHEMA,
  run: async ({ tasks }) => formatFanout(await runResearchFanout(tasks)),
});
