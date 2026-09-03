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
import { createReportTool, writeSalvageReport } from "./tools/report.js";
import { createResearchTool } from "./tools/research.js";
import { collectUsage } from "./usage.js";

// task_budget is advisory and optional. Set LEAD_TASK_BUDGET_TOKENS to 0 to drop
// it (and its beta header) entirely -- the documented escape hatch if the beta is
// ever rejected on the toolRunner path. See scripts/check-task-budget.js.
const TASK_BUDGET_MINIMUM = 20000;
const useTaskBudget = LEAD_TASK_BUDGET_TOKENS >= TASK_BUDGET_MINIMUM;
if (LEAD_TASK_BUDGET_TOKENS > 0 && !useTaskBudget) {
  console.error(
    `[lead] LEAD_TASK_BUDGET_TOKENS is ${LEAD_TASK_BUDGET_TOKENS}, below the ` +
      `${TASK_BUDGET_MINIMUM} minimum — running without a task budget.`,
  );
}

/** Text blocks only. Thinking blocks are not ours to reproduce. */
function textOf(message) {
  return (message?.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

// The lead: decompose, delegate, synthesize, write.
//
// Streaming changes the iteration contract. With `stream: true` each iteration
// yields a STREAM, not a message -- so `message.stop_reason` on the yielded value
// is always undefined and any check against it silently never fires. Resolve the
// stream with finalMessage() first.
//
// pause_turn needs no handling here: the runner resumes it (see subagent.js).

export async function runLead(question, { onText = () => {} } = {}) {
  const research = createResearchTool();
  // The gate needs whatever the subagents returned. Declared before the report
  // tool so write_report can check the draft's quotes against it.
  const report = createReportTool({
    getEvidence: () => research.runs.map((run) => run.text).join("\n\n"),
  });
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
      ...(useTaskBudget
        ? { task_budget: { type: "tokens", total: LEAD_TASK_BUDGET_TOKENS } }
        : {}),
    },
    ...(useTaskBudget ? { betas: ["task-budgets-2026-03-13"] } : {}),
    tools: [research.tool, report.tool],
    max_iterations: LEAD_MAX_ITERATIONS,
    stream: true,
    messages: [{ role: "user", content: question }],
  });

  let iterations = 0;
  let last = null;
  let budgetStop = null;
  let leadError = null;
  const leadTexts = [];

  // The fan-out isolates subagent failures, but the lead's OWN request was
  // unprotected: an API error here crashed the process, losing the salvage, the
  // usage summary, and any chance of a clean message. Observed when the account
  // ran out of credit -- a stack trace where a one-line explanation belonged.
  try {
    for await (const stream of runner) {
    iterations += 1;
    stream.on("text", onText);

    // Resolve first: the yielded value is a stream, not a message.
    const message = await stream.finalMessage();
    last = message;
    collectUsage(message.usage, "lead");

    // Kept for the salvage path. The prose that matters may have been written an
    // iteration before the run died, so collect every turn, not just the last.
    const text = textOf(message);
    if (text) leadTexts.push(text);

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

  } catch (error) {
    if (error instanceof BudgetExceededError) throw error;
    leadError = error;
  }

  const stopReason = last?.stop_reason ?? null;
  const hitIterationCap = iterations >= LEAD_MAX_ITERATIONS;

  // The lead may finish, hit the cap, or be stopped by the budget without ever
  // calling write_report -- a run that talks about a report and leaves nothing on
  // disk. Salvage the fan-out rather than losing what it cost to produce.
  let salvagePath = null;
  let salvageError = null;
  if (report.written.length === 0) {
    const reason = leadError
      ? `the lead request failed: ${leadError.message ?? leadError}`
      : budgetStop
      ? "stopped by the spend ceiling"
      : hitIterationCap
        ? `hit the ${LEAD_MAX_ITERATIONS}-iteration cap`
        : `ended with stop_reason "${stopReason}" and no write_report call`;
    try {
      salvagePath = await writeSalvageReport({
        question,
        reason,
        leadTexts,
        fanoutTexts: research.runs.map((run) => run.text),
      });
    } catch (error) {
      // Salvage is insurance. It must never be the thing that takes down a run.
      salvageError = error?.message ?? String(error);
    }
  }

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
    // How many drafts the quote gate sent back. Non-zero means the lead was
    // misquoting its own sources and had to be corrected.
    quoteRejections: report.rejections.length,
    // Written only when the lead failed to deliver. Raw findings, not a report.
    salvagePath,
    salvageError,
    budgetStopped: Boolean(budgetStop),
    leadError: leadError ? (leadError.message ?? String(leadError)) : null,
    budgetError: budgetStop?.message ?? null,
    hitIterationCap,
    elapsedMs: Date.now() - started,
  };
}
