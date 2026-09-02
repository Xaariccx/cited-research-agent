import {
  LEAD_MODEL,
  PRICING,
  SUBAGENT_MODEL,
  WEB_SEARCH_PER_REQUEST_USD,
} from "./config.js";

// `run_subagents.run` can only return a string into the tool result, and we
// deliberately keep usage out of the lead's context -- so subagent usage has no
// path back through the tool result. This module-level accumulator is that path:
// runSubagent and runLead write to it, index.js and budget.js read it.

// Each role runs its own model, so cost must be priced per role. A flat table
// would bill every subagent call at lead rates.
const ROLE_MODEL = { lead: LEAD_MODEL, subagent: SUBAGENT_MODEL };

function emptyTotals() {
  return {
    calls: 0,
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
    web_search_requests: 0,
    web_fetch_requests: 0,
  };
}

const byRole = { lead: emptyTotals(), subagent: emptyTotals() };

// The exact field names under usage.server_tool_use are worth verifying against a
// live response rather than trusting. Anything we did not expect is recorded here
// so the cost line can flag it instead of silently under-reporting.
const unknownServerToolKeys = new Set();

const KNOWN_SERVER_TOOL_KEYS = new Set([
  "web_search_requests",
  "web_fetch_requests",
]);

/**
 * Accumulate one message's usage. Safe to call with a missing or partial usage
 * object -- a failed turn should not take down the accounting.
 */
export function collectUsage(usage, role = "lead") {
  if (!usage) return;
  const totals = byRole[role] ?? byRole.lead;

  totals.calls += 1;
  totals.input_tokens += usage.input_tokens ?? 0;
  totals.cache_creation_input_tokens += usage.cache_creation_input_tokens ?? 0;
  totals.cache_read_input_tokens += usage.cache_read_input_tokens ?? 0;
  totals.output_tokens += usage.output_tokens ?? 0;

  const serverToolUse = usage.server_tool_use ?? {};
  totals.web_search_requests += serverToolUse.web_search_requests ?? 0;
  totals.web_fetch_requests += serverToolUse.web_fetch_requests ?? 0;
  for (const key of Object.keys(serverToolUse)) {
    if (!KNOWN_SERVER_TOOL_KEYS.has(key)) unknownServerToolKeys.add(key);
  }
}

export function getTotals() {
  const combined = emptyTotals();
  for (const totals of Object.values(byRole)) {
    for (const key of Object.keys(combined)) combined[key] += totals[key];
  }
  return {
    total: combined,
    lead: { ...byRole.lead },
    subagent: { ...byRole.subagent },
  };
}

/**
 * usage.input_tokens is only the UNCACHED remainder. Total prompt tokens are the
 * sum of all three input fields -- reporting input_tokens alone under-counts a
 * cached run by an order of magnitude.
 */
export function promptTokens(totals) {
  return (
    totals.input_tokens +
    totals.cache_creation_input_tokens +
    totals.cache_read_input_tokens
  );
}

/** Token cost for one role's totals, priced at that role's model. */
function tokenCostUsd(totals, model) {
  const rates = PRICING[model];
  // An unpriced model is a config error, but it must not crash a live run --
  // surface it in the cost line instead.
  if (!rates) {
    unknownServerToolKeys.add(`unpriced model: ${model}`);
    return 0;
  }
  const perMTok = (tokens, rate) => (tokens / 1_000_000) * rate;
  return (
    perMTok(totals.input_tokens, rates.inputPerMTok) +
    perMTok(totals.cache_creation_input_tokens, rates.cacheWritePerMTok) +
    perMTok(totals.cache_read_input_tokens, rates.cacheReadPerMTok) +
    perMTok(totals.output_tokens, rates.outputPerMTok)
  );
}

/**
 * Estimated spend for the run so far, across every role. This is what the budget
 * ceiling is checked against.
 */
export function estimateCostUsd() {
  let usd = 0;
  for (const [role, totals] of Object.entries(byRole)) {
    usd += tokenCostUsd(totals, ROLE_MODEL[role]);
    usd += totals.web_search_requests * WEB_SEARCH_PER_REQUEST_USD;
  }
  return usd;
}

const n = (value) => value.toLocaleString("en-US");
const usd = (value) => `$${value.toFixed(4)}`;

export function formatUsage() {
  const { total, lead, subagent } = getTotals();
  const lines = [
    `tokens   prompt ${n(promptTokens(total))} (uncached ${n(total.input_tokens)}, ` +
      `cache write ${n(total.cache_creation_input_tokens)}, cache read ${n(total.cache_read_input_tokens)})` +
      ` | output ${n(total.output_tokens)}`,
    `calls    lead ${lead.calls} (${LEAD_MODEL}), subagent ${subagent.calls} (${SUBAGENT_MODEL})` +
      ` | web_search ${total.web_search_requests}, web_fetch ${total.web_fetch_requests}`,
    `cost     ~${usd(estimateCostUsd())} estimated` +
      ` | lead ${usd(tokenCostUsd(lead, LEAD_MODEL))}` +
      ` | subagent ${usd(tokenCostUsd(subagent, SUBAGENT_MODEL))}` +
      ` | search ${usd(total.web_search_requests * WEB_SEARCH_PER_REQUEST_USD)}`,
  ];
  if (unknownServerToolKeys.size > 0) {
    lines.push(
      `note     unrecognized usage.server_tool_use fields: ${[...unknownServerToolKeys].join(", ")}` +
        ` -- these are NOT counted above`,
    );
  }
  return lines.join("\n");
}

export function resetUsage() {
  for (const role of Object.keys(byRole)) byRole[role] = emptyTotals();
  unknownServerToolKeys.clear();
}
