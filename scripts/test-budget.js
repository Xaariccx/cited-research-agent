// Offline tests for the spend ceiling. No network, no spend.
import {
  BudgetExceededError,
  assertUnderBudget,
  getCeilingUsd,
  isOverBudget,
  remainingUsd,
  setCeilingUsd,
} from "../src/budget.js";
import { collectUsage, estimateCostUsd, resetUsage } from "../src/usage.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
};

resetUsage();
setCeilingUsd(1.0);

check("starts under budget", !isOverBudget());
check("full budget remains before any spend", Math.abs(remainingUsd() - 1.0) < 1e-9);
check("assertUnderBudget does not throw when under", (() => {
  try { assertUnderBudget("x"); return true; } catch { return false; }
})());

// Sonnet 5: $3/MTok in, $15/MTok out. 100k in + 20k out = 0.30 + 0.30 = $0.60
collectUsage({ input_tokens: 100_000, output_tokens: 20_000 }, "subagent");
check("prices subagent spend at the subagent model", Math.abs(estimateCostUsd() - 0.6) < 1e-6,
  `$${estimateCostUsd().toFixed(4)}`);
check("still under a $1.00 ceiling", !isOverBudget());

// Opus 5: $5/MTok in, $25/MTok out. 20k in + 8k out = 0.10 + 0.20 = $0.30 -> total $0.90
collectUsage({ input_tokens: 20_000, output_tokens: 8_000 }, "lead");
check("prices lead spend at the lead model", Math.abs(estimateCostUsd() - 0.9) < 1e-6,
  `$${estimateCostUsd().toFixed(4)}`);
check("still under at $0.90 of $1.00", !isOverBudget());

// Push over.
collectUsage({ output_tokens: 10_000 }, "lead"); // +$0.25 -> $1.15
check("goes over budget once the ceiling is passed", isOverBudget(),
  `$${estimateCostUsd().toFixed(4)}`);
check("remaining goes negative", remainingUsd() < 0);

let thrown = null;
try { assertUnderBudget("dispatching subagent 3"); } catch (e) { thrown = e; }
check("throws BudgetExceededError when over", thrown instanceof BudgetExceededError);
check("error carries spent and ceiling", thrown?.spentUsd > 1 && thrown?.ceilingUsd === 1);
check("error names what was stopped", thrown?.message.includes("dispatching subagent 3"));

// Small ceilings must not format as $0.00 -- that reads like a bug mid-abort.
resetUsage();
setCeilingUsd(0.0001);
collectUsage({ output_tokens: 1000 }, "lead");
let smallErr = null;
try { assertUnderBudget("tiny"); } catch (e) { smallErr = e; }
check("small ceiling formats with usable precision",
  smallErr?.message.includes("$0.0001") && !smallErr?.message.includes("of $0.00 "),
  smallErr?.message.split("(")[0].trim());

check("rejects a nonsensical ceiling", (() => {
  try { setCeilingUsd(-1); return false; } catch { return true; }
})());
check("ceiling getter reflects what was set", (setCeilingUsd(2.5), getCeilingUsd() === 2.5));

resetUsage();
console.log(failed === 0 ? "\nall budget tests passed" : `\n${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
