import { assertUnderBudget, BudgetExceededError } from "./budget.js";
import { client } from "./client.js";
import {
  LEAD_EFFORT,
  LEAD_MAX_ITERATIONS,
  LEAD_MAX_TOKENS,
  LEAD_MODEL,
  LEAD_TASK_BUDGET_TOKENS,
} from "./config.js";
import { LEAD_SYSTEM } from "./prompts.js";
import { createReportTool } from "./tools/report.js";
import { createResearchTool } from "./tools/research.js";
import { collectUsage } from "./usage.js";

// The lead: decompose, delegate, synthesize, write.
//
// Streaming changes the iteration contract. With `stream: true` each iteration
// yields a STREAM, not a message -- so `message.stop_reason` on the yielded value
// is always undefined and any check against it silently never fires. Resolve the
// stream with finalMessage() first.
//
// pause_turn needs no handling here: the runner resumes it (see subagent.js).

export async function runLead(question, { onText = () => {} } = {}) {
  const report = createReportTool();
  const research = createResearchTool();
  const started = Date.now();

  const runner = client.beta.messages.toolRunner({
    model: LEAD_MODEL,
    max_tokens: LEAD_MAX_TOKENS,
    system: [{ type: "text", text: LEAD_SYSTEM, cache_control: { type: "ephemeral" } }],
    thinking: { type: "adaptive", display: "summarized" },
    output_config: {
      effort: LEAD_EFFORT,
      // A ceiling the model can SEE, so it paces itself and wraps up rather than
      // being cut off mid-synthesis. Advisory only -- src/budget.js is what
      // actually stops spending.
      task_budget: { type: "tokens", total: LEAD_TASK_BUDGET_TOKENS },
    },
    betas: ["task-budgets-2026-03-13"],
    tools: [research.tool, report.tool],
    max_iterations: LEAD_MAX_ITERATIONS,
    stream: true,
    messages: [{ role: "user", content: question }],
  });

  let iterations = 0;
  let last = null;
  let budgetStop = null;

  for await (const stream of runner) {
    iterations += 1;
    stream.on("text", onText);

    // Resolve first: the yielded value is a stream, not a message.
    const message = await stream.finalMessage();
    last = message;
    collectUsage(message.usage, "lead");

    // Checked between iterations, so the ceiling stops the NEXT request rather
    // than discarding a response already paid for.
    try {
      assertUnderBudget("lead iteration");
    } catch (error) {
      if (!(error instanceof BudgetExceededError)) throw error;
      budgetStop = error;
      break;
    }
  }

  const stopReason = last?.stop_reason ?? null;

  return {
    question,
    iterations,
    stopReason,
    // The lead's prose may claim a report it never wrote; this is the record of
    // what actually reached disk.
    reports: [...report.written],
    // What the fan-out actually did. The lead's prose describes this second-hand;
    // this is the record.
    fanouts: research.runs,
    wroteReport: report.written.length > 0,
    budgetStopped: Boolean(budgetStop),
    budgetError: budgetStop?.message ?? null,
    hitIterationCap: iterations >= LEAD_MAX_ITERATIONS,
    elapsedMs: Date.now() - started,
  };
}
