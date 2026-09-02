import { BUDGET_CEILING_USD } from "./config.js";
import { estimateCostUsd } from "./usage.js";

// The hard spend ceiling. This is the layer that actually stops a run -- the
// lead's task_budget is only a suggestion the model can see, and a model that
// ignores it spends anyway.
//
// The check is necessarily AFTER-the-fact: usage is only known once a call
// returns, so a single expensive turn can overshoot the ceiling before anything
// notices. Treat the ceiling as "stop starting new work past this point", not as
// a guarantee of the maximum possible spend.

// A ceiling of $0.0001 formatted at 2dp reads "of $0.00", which makes an abort
// message look like a bug. Show enough precision for the value actually set.
function money(usd) {
  return usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2);
}

export class BudgetExceededError extends Error {
  constructor(spentUsd, ceilingUsd, context) {
    super(
      `Budget ceiling reached: ~$${spentUsd.toFixed(4)} spent of $${money(ceilingUsd)}` +
        (context ? ` (stopped before: ${context})` : ""),
    );
    this.name = "BudgetExceededError";
    this.spentUsd = spentUsd;
    this.ceilingUsd = ceilingUsd;
    this.context = context;
  }
}

let ceilingUsd = BUDGET_CEILING_USD;

/** Override the ceiling, e.g. from a --budget CLI flag. */
export function setCeilingUsd(usd) {
  if (!Number.isFinite(usd) || usd <= 0) {
    throw new Error(`Invalid budget ceiling: ${usd}`);
  }
  ceilingUsd = usd;
}

export function getCeilingUsd() {
  return ceilingUsd;
}

export function remainingUsd() {
  return ceilingUsd - estimateCostUsd();
}

/** True when the ceiling has been reached, without throwing. */
export function isOverBudget() {
  return estimateCostUsd() >= ceilingUsd;
}

/**
 * Throw if the run has hit its ceiling. Call before dispatching a subagent and
 * between lead iterations -- i.e. before committing to new spend, never in the
 * middle of work already paid for.
 *
 * Callers must catch this and still persist whatever partial results exist. An
 * aborted run that leaves nothing behind is worse than the overspend it avoided.
 */
export function assertUnderBudget(context, { reserveUsd = 0 } = {}) {
  const spent = estimateCostUsd();
  const effective = ceilingUsd - reserveUsd;
  if (spent >= effective) {
    throw new BudgetExceededError(spent, effective, context);
  }
}
