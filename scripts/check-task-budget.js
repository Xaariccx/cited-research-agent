// Does the API accept `task_budget` + its beta header on the toolRunner path?
//
// PLAN-v2 Phase 2 flags this as unverified, and it is the one parameter in the
// lead's request that could 400 the whole run before a single subagent is
// dispatched. Betas move; this is cheap to re-run whenever the SDK is upgraded.
//
// The probe uses the lead's real config -- same model, effort, thinking, and
// output_config shape -- but with a no-op local tool and a trivial prompt, so it
// exercises the toolRunner path without any risk of triggering a real fan-out.
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import "../src/env.js";
import { client } from "../src/client.js";
import { LEAD_EFFORT, LEAD_MODEL, LEAD_TASK_BUDGET_TOKENS } from "../src/config.js";
import { collectUsage, estimateCostUsd } from "../src/usage.js";

const PROBE_MAX_TOKENS = 1024;

// Free, instant, and impossible to confuse with real work.
const ping = betaTool({
  name: "ping",
  description: "Returns the word pong. Used only to confirm the tool loop runs.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  run: async () => "pong",
});

function baseParams() {
  return {
    model: LEAD_MODEL,
    max_tokens: PROBE_MAX_TOKENS,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: LEAD_EFFORT },
    tools: [ping],
    max_iterations: 2,
    stream: true,
    messages: [{ role: "user", content: "Call the ping tool once, then reply: ok" }],
  };
}

async function probe(params) {
  const runner = client.beta.messages.toolRunner(params);
  let last = null;
  for await (const stream of runner) {
    const message = await stream.finalMessage();
    last = message;
    collectUsage(message.usage, "lead");
  }
  return last;
}

console.log(`model         ${LEAD_MODEL}`);
console.log(`effort        ${LEAD_EFFORT}`);
console.log(`task_budget   ${LEAD_TASK_BUDGET_TOKENS} tokens`);
console.log(`beta          task-budgets-2026-03-13`);
console.log("");

const withBudget = {
  ...baseParams(),
  output_config: {
    effort: LEAD_EFFORT,
    task_budget: { type: "tokens", total: LEAD_TASK_BUDGET_TOKENS },
  },
  betas: ["task-budgets-2026-03-13"],
};

let accepted = false;
try {
  const message = await probe(withBudget);
  accepted = true;
  console.log(`ACCEPTED      stop_reason ${message?.stop_reason ?? "(none)"}`);
  console.log("              src/lead.js can keep task_budget as configured.");
} catch (error) {
  console.log(`REJECTED      ${error?.name ?? "Error"}${error?.status ? ` (HTTP ${error.status})` : ""}`);
  console.log(`              ${error?.message ?? error}`);
  console.log("");

  // Isolate the cause: if the same request succeeds without the budget, the
  // budget is the problem. If it fails both ways, something else is wrong and
  // removing task_budget will not fix the run.
  console.log("retrying without task_budget to isolate...");
  try {
    const message = await probe(baseParams());
    console.log(`              OK without it (stop_reason ${message?.stop_reason ?? "(none)"}).`);
    console.log("");
    console.log("ACTION        set LEAD_TASK_BUDGET_TOKENS = 0 in src/config.js.");
    console.log("              lead.js then omits both task_budget and the beta header.");
  } catch (second) {
    console.log(`              ALSO failed: ${second?.message ?? second}`);
    console.log("");
    console.log("ACTION        task_budget is not the problem — fix the base request first.");
  }
}

console.log("");
console.log(`probe cost    ~$${estimateCostUsd().toFixed(4)}`);
process.exitCode = accepted ? 0 : 1;
