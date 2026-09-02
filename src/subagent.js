import { client } from "./client.js";
import {
  MAX_FETCHES,
  LEAD_RESERVE_USD,
  MAX_FINDINGS_CHARS,
  MAX_RECONSTRUCTED_SOURCES,
  MAX_SEARCHES,
  SUBAGENT_EFFORT,
  SUBAGENT_MAX_ITERATIONS,
  SUBAGENT_MAX_TOKENS,
  SUBAGENT_MODEL,
  SUBAGENT_TIMEOUT_MS,
  WEB_FETCH_TOOL_TYPE,
  WEB_SEARCH_TOOL_TYPE,
} from "./config.js";
import { assertUnderBudget } from "./budget.js";
import { SUBAGENT_SYSTEM } from "./prompts.js";
import { indexMessage, newSourceIndex, unverifiedCitations } from "./sources.js";
import { collectUsage } from "./usage.js";

// One subagent = one narrow research question, its own context window, and a
// compressed summary handed back. The lead never sees what happens in here.
//
// The subagent declares ONLY server-side tools, so there is no client tool for
// the runner to execute -- the entire research loop runs server-side inside a
// single API call. The runner still earns its place: as of @anthropic-ai/sdk
// 0.123.0 it auto-resumes `pause_turn` (determineNextStepFromStopReason maps it
// to 'resume'), which is the failure this loop most needs handled.
//
// Do NOT push the paused assistant message back yourself -- the runner already
// pushed it before resuming, and a second push corrupts the conversation. Count
// resumes for observability; never act on them.

// The model narrates BETWEEN tool calls, and each aside is its own text block.
// Concatenating every text block therefore glues working commentary onto the
// answer -- and worse, glues it to the "FINDINGS" heading mid-line, where the
// line-anchored section regex cannot see it.
//
// The real answer is whatever the model wrote AFTER its last tool call, so take
// only the trailing text blocks. Thinking blocks are ignored: they are never the
// answer, and they do not interrupt a run of trailing text.
export function finalText(message) {
  const content = message?.content ?? [];
  let lastToolIndex = -1;
  for (let i = 0; i < content.length; i += 1) {
    const { type } = content[i];
    if (type !== "text" && type !== "thinking" && type !== "redacted_thinking") {
      lastToolIndex = i;
    }
  }
  const trailing = content
    .slice(lastToolIndex + 1)
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");

  // If the model produced no text after its last tool call, fall back to every
  // text block rather than returning nothing.
  if (trailing.trim()) return trailing;
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

// The model narrates while it works ("Now let me fetch a couple more...") and
// that narration lands in the same text blocks as the answer. Handing it to the
// lead would pollute the lead's context with a subagent's inner monologue, so
// keep only the structured sections the prompt asked for.
//
// Falls back to the raw text when the headers are absent -- a subagent that
// ignored the format is still worth reading, just flagged via wellFormed.
const SECTION_RE = /^[ \t]*(FINDINGS|EVIDENCE|SOURCES)[ \t]*$/gim;

export function parseSections(text) {
  const source = String(text ?? "");
  const marks = [...source.matchAll(SECTION_RE)];
  if (marks.length === 0) {
    return { findings: source.trim(), evidence: "", sources: "", wellFormed: false };
  }

  const sections = {};
  for (let i = 0; i < marks.length; i += 1) {
    const name = marks[i][1].toUpperCase();
    const start = marks[i].index + marks[i][0].length;
    const end = i + 1 < marks.length ? marks[i + 1].index : source.length;
    // Later headings win: the model sometimes writes a heading mid-narration
    // before producing the real section.
    sections[name] = source.slice(start, end).trim();
  }

  // Everything before the first heading. Usually working narration -- but when
  // the model skips the FINDINGS heading and goes straight to EVIDENCE, the
  // summary itself lives here. Dropping it would discard the substance and
  // leave the lead with quotes and no analysis, so it becomes the fallback body.
  const preamble = source.slice(0, marks[0].index).trim();

  return {
    findings: sections.FINDINGS || preamble,
    evidence: sections.EVIDENCE ?? "",
    sources: sections.SOURCES ?? "",
    // Well-formed means the model actually emitted the heading we asked for --
    // not merely that we salvaged something usable.
    wellFormed: Boolean(sections.FINDINGS),
  };
}

/**
 * Fit the subagent's output into MAX_FINDINGS_CHARS, dropping the least
 * verifiable material first. Order of sacrifice: FINDINGS prose, then EVIDENCE
 * quotes, and SOURCES last -- a claim whose URL was cut cannot be checked by
 * anyone downstream, which is the one thing this pipeline must never produce.
 */
export function capFindings(parsed, fallback, limit = MAX_FINDINGS_CHARS) {
  const findings = parsed?.findings ?? "";
  const evidence = parsed?.evidence ?? "";
  const sources = parsed?.sources ?? "";

  const assemble = (f, e, sr, note) =>
    [f && `FINDINGS\n${f}`, e && `EVIDENCE\n${e}`, sr && `SOURCES\n${sr}`, note]
      .filter(Boolean)
      .join("\n\n");

  const full = assemble(findings, evidence, sources, "") || fallback || "";
  if (full.length <= limit) return { text: full, truncated: false };

  // Nothing parsed to protect -- a plain cut is all that is available.
  if (!findings && !evidence && !sources) {
    return { text: `${String(fallback).slice(0, limit)}\n\n[truncated]`, truncated: true };
  }

  const note = "[FINDINGS prose truncated; evidence and sources preserved in full]";
  // assemble() prepends the section heading and joins with a blank line, and
  // neither was counted in the budget below -- hence the constant.
  const SECTION_OVERHEAD = 11;
  const budget = limit - assemble("", evidence, sources, note).length - SECTION_OVERHEAD;
  if (budget > 200) {
    return {
      text: assemble(findings.slice(0, budget).trim(), evidence, sources, note),
      truncated: true,
    };
  }

  // Evidence will not fit either. Keep sources whole and trim quotes instead.
  const srcNote = "[prose and some evidence dropped; sources preserved in full]";
  const srcBudget = limit - assemble("", "", sources, srcNote).length - SECTION_OVERHEAD;
  if (srcBudget > 200) {
    return {
      text: assemble("", evidence.slice(0, srcBudget).trim(), sources, srcNote),
      truncated: true,
    };
  }

  return { text: assemble("", "", sources, "[only sources retained]"), truncated: true };
}


/**
 * Guarantee the lead gets URLs even when the model never finished writing its
 * SOURCES section.
 *
 * capFindings protects that section -- but only one the model actually wrote.
 * When generation is cut off mid-sentence the section never exists, so there is
 * nothing left to protect and every URL is lost. A Phase 5 facet reached the lead
 * exactly that way: cut at "Stack-pressure a—", 74 retrieved sources, zero URLs
 * delivered, and the lead correctly refused to cite any of them.
 *
 * sources.js already extracted every URL the tools returned, so the list does not
 * depend on the model finishing its sentence. The model's own list always wins
 * when it exists -- it is matched to specific claims, and this one is not.
 */
export function reconstructSources(ownSources, retrieved, limit = MAX_RECONSTRUCTED_SOURCES) {
  const own = String(ownSources ?? "").trim();
  const urls = Array.isArray(retrieved) ? retrieved : [];
  if (own || urls.length === 0) return { sources: own, reconstructed: false };

  return {
    sources: [
      ...urls.slice(0, limit),
      urls.length > limit ? `[${limit} of ${urls.length} retrieved URLs listed]` : null,
      "[Reconstructed by the harness from retrieved URLs — the subagent did not emit its " +
        "own SOURCES section. These URLs were retrieved this session, but are NOT matched " +
        "to individual claims above.]",
    ]
      .filter(Boolean)
      .join("\n"),
    reconstructed: true,
  };
}

export async function runSubagent({ task, focus = task, signal } = {}) {
  if (!task || typeof task !== "string") {
    throw new TypeError("runSubagent requires a non-empty `task` string");
  }

  // Checked BEFORE the request, so the ceiling stops new work rather than
  // interrupting work already paid for. Throws BudgetExceededError, which the
  // fan-out catches so partial findings still reach the lead.
  // Reserve the lead's synthesis budget: research nobody can afford to write
  // up is research wasted.
  assertUnderBudget(`subagent: ${focus}`, { reserveUsd: LEAD_RESERVE_USD });

  const started = Date.now();
  const index = newSourceIndex();
  const timeout = AbortSignal.timeout(SUBAGENT_TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const runner = client.beta.messages.toolRunner(
    {
      model: SUBAGENT_MODEL,
      max_tokens: SUBAGENT_MAX_TOKENS,
      system: [
        {
          type: "text",
          text: SUBAGENT_SYSTEM,
          cache_control: { type: "ephemeral" },
        },
      ],
      thinking: { type: "adaptive" },
      output_config: { effort: SUBAGENT_EFFORT },
      tools: [
        { type: WEB_SEARCH_TOOL_TYPE, name: "web_search", max_uses: MAX_SEARCHES },
        { type: WEB_FETCH_TOOL_TYPE, name: "web_fetch", max_uses: MAX_FETCHES },
      ],
      max_iterations: SUBAGENT_MAX_ITERATIONS,
      stream: true,
      messages: [{ role: "user", content: task }],
    },
    { signal: abort },
  );

  let last = null;
  let iterations = 0;
  let resumes = 0;

  try {
    // Streaming, not because anyone reads the tokens, but because a subagent's
    // request asks the server to run many tool iterations internally and can take
    // minutes. A non-streaming request sits on an idle connection for that whole
    // time, and an idle connection is the one most likely to stall: the observed
    // failure was a request returning nothing at all after 600s while its
    // concurrent neighbours completed normally. Streaming keeps bytes moving.
    for await (const stream of runner) {
      iterations += 1;
      // With stream: true the runner yields a STREAM, not a message.
      const message = await stream.finalMessage();
      last = message;
      collectUsage(message.usage, "subagent");
      indexMessage(index, message);
      if (message.stop_reason === "pause_turn") resumes += 1;
    }
  } catch (error) {
    // A timeout abort surfaces as a generic abort error, which reads identically
    // to a cancellation and tells you nothing about the cause. Phase 5 lost 3 of
    // 4 facets this way and the reason was not recoverable from the output.
    if (timeout.aborted) {
      const seconds = Math.round(SUBAGENT_TIMEOUT_MS / 1000);
      throw new Error(
        `Subagent timed out after ${seconds}s (SUBAGENT_TIMEOUT_MS). ` +
          `It completed ${iterations} iteration(s) and retrieved ${index.retrieved.size} source(s) ` +
          `before being aborted. Raise RA_SUBAGENT_TIMEOUT_MS or narrow the facet.`,
        { cause: error },
      );
    }
    throw error;
  }

  const stopReason = last?.stop_reason ?? null;
  const raw = finalText(last).trim();
  const parsed = parseSections(raw);

  // capFindings protects the SOURCES section -- but only one the model actually
  // wrote. When generation is cut off mid-sentence the section never exists, so
  // there is nothing left to protect and every URL is lost. A Phase 5 facet
  // reached the lead that way: cut at "Stack-pressure a—", 74 retrieved sources,
  // zero URLs delivered, and the lead correctly refused to cite any of them.
  //
  // sources.js already extracted every URL the tools actually returned, so the
  // list does not depend on the model finishing its sentence. Rebuild from that.
  const { sources: sourcesSection, reconstructed: sourcesReconstructed } = reconstructSources(
    parsed.sources,
    [...index.retrieved],
  );

  const sectioned = { ...parsed, sources: sourcesSection };

  // What the lead actually receives: the sections, without the narration.
  const rebuilt = [
    sectioned.findings && `FINDINGS\n${sectioned.findings}`,
    sectioned.evidence && `EVIDENCE\n${sectioned.evidence}`,
    sectioned.sources && `SOURCES\n${sectioned.sources}`,
  ]
    .filter(Boolean)
    .join("\n\n")
    .trim();

  // Cap what reaches the lead's context -- but sacrifice PROSE, never citations.
  //
  // Truncating from the end destroyed the point of the exercise: EVIDENCE and
  // SOURCES are the last sections, so a blunt slice handed the lead pages of
  // claims with the supporting quotes and URLs cut off. Observed in a Phase 5
  // run: 15.7KB of findings containing zero URLs, from subagents that had each
  // retrieved 40-57 sources.
  const capped = capFindings(sectioned, rebuilt || raw);
  const findings = capped.text;
  const truncated = capped.truncated;

  // A turn still paused when the iteration cap hit produced partial research.
  // Flag it rather than handing it to the lead as if it were finished.
  const incomplete =
    stopReason === "pause_turn" ||
    stopReason === "max_tokens" ||
    iterations >= SUBAGENT_MAX_ITERATIONS;

  return {
    task,
    focus,
    findings,
    stopReason,
    iterations,
    resumes,
    truncated,
    sourcesReconstructed,
    wellFormed: parsed.wellFormed,
    narrationChars: Math.max(0, raw.length - findings.length),
    incomplete,
    refused: stopReason === "refusal",
    sources: [...index.retrieved],
    toolErrors: index.errors,
    blockTypes: [...index.blockTypes],
    // Cited but never retrieved => fabricated. Empty is the healthy result.
    unverifiedCitations: unverifiedCitations(index, findings),
    elapsedMs: Date.now() - started,
  };
}
