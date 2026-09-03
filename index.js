#!/usr/bin/env node
// Multi-agent research CLI.
//
//   node index.js "your research question"
//   node index.js --budget 3.50 "your research question"
import "./src/env.js";
import path from "node:path";
import { getCeilingUsd, setCeilingUsd } from "./src/budget.js";
import { LEAD_MODEL, MAX_SUBAGENTS, SUBAGENT_MODEL } from "./src/config.js";
import { runLead } from "./src/lead.js";
import { estimateCostUsd, formatUsage } from "./src/usage.js";

// toolErrors are {tool, code} objects; joining them yielded "[object Object]",
// which hid the very thing the field exists to surface.
function summarizeToolErrors(errors) {
  const counts = new Map();
  for (const e of errors) {
    const key = `${e.tool}:${e.code}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, n]) => (n > 1 ? `${key} x${n}` : key)).join(", ");
}

const argv = process.argv.slice(2);
const parts = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--budget") {
    const value = Number(argv[i + 1]);
    if (!Number.isFinite(value) || value <= 0) {
      console.error(`--budget needs a positive number, got: ${argv[i + 1] ?? "(nothing)"}`);
      process.exit(1);
    }
    setCeilingUsd(value);
    i += 1;
  } else {
    parts.push(argv[i]);
  }
}

const question = parts.join(" ").trim();
if (!question) {
  console.error('Usage: node index.js [--budget USD] "your research question"');
  process.exit(1);
}

console.log(`question   ${question}`);
console.log(`lead       ${LEAD_MODEL}`);
console.log(`subagents  ${SUBAGENT_MODEL} (up to ${MAX_SUBAGENTS})`);
console.log(`ceiling    $${getCeilingUsd().toFixed(2)}`);
console.log(`${"─".repeat(70)}\n`);

const result = await runLead(question, {
  onText: (text) => process.stdout.write(text),
});

console.log(`\n\n${"─".repeat(70)}`);
console.log(`iterations ${result.iterations}${result.hitIterationCap ? " (hit cap)" : ""}`);
console.log(`stop       ${result.stopReason}`);
console.log(`elapsed    ${(result.elapsedMs / 1000).toFixed(1)}s`);

for (const [n, run] of result.fanouts.entries()) {
  const tag = result.fanouts.length > 1 ? ` #${n + 1}` : "";
  console.log(`
fan-out${tag}  ${(run.elapsedMs / 1000).toFixed(1)}s | ${JSON.stringify(run.limiter)}`);
  for (const f of run.facets) {
    const status = f.ok ? "ok  " : f.budgetStopped ? "$$$ " : "FAIL";
    // Flags first, facts second: a facet that printed a clean "ok, 79 sources"
    // while reporting itself blocked to the lead is the failure this line exists
    // to make visible.
    const flags = [
      f.retried ? "RETRIED" : null,
      f.incomplete ? "INCOMPLETE" : null,
      f.truncated ? "TRUNCATED" : null,
      f.wellFormed === false ? "UNSTRUCTURED" : null,
      f.nudged ? "NUDGED" : null,
      f.toolErrors?.length
        ? `TOOL-ERR(${summarizeToolErrors(f.toolErrors)})`
        : null,
    ].filter(Boolean);

    const detail = f.ok
      ? `${(f.elapsedMs / 1000).toFixed(1)}s, ${f.sources} sources` +
        (f.quotes ? `, quotes ${f.quotes.verified}/${f.quotes.total}` : "") +
        (f.stopReason && f.stopReason !== "end_turn" ? `, stop ${f.stopReason}` : "") +
        (flags.length ? `  [${flags.join(" ")}]` : "")
      : f.error;
    console.log(`  ${status} ${f.focus} — ${detail}`);
  }
}

if (result.wroteReport) {
  for (const file of result.reports) {
    console.log(`report     ${path.relative(process.cwd(), file)}`);
  }
} else {
  // Worth shouting about: a run that talks about a report but never writes one
  // looks successful in the transcript and leaves nothing behind.
  console.log("report     NONE WRITTEN — the lead finished without calling write_report");
  if (result.salvagePath) {
    console.log(`salvage    ${path.relative(process.cwd(), result.salvagePath)}`);
    console.log("           Raw fan-out findings, not a synthesized report.");
  } else if (result.salvageError) {
    console.log(`salvage    FAILED — ${result.salvageError}`);
  } else {
    console.log("salvage    nothing to save — no findings and no lead output");
  }
}

if (result.quoteRejections > 0) {
  console.log(
    `quotegate  ${result.quoteRejections} draft(s) rejected for quotes that did not match the findings`,
  );
}

if (result.leadError) {
  // A failure the run could not proceed past. Say so in one line -- the stack
  // trace this replaced told the reader nothing they could act on.
  console.log(`
LEAD REQUEST FAILED: ${result.leadError}`);
}

if (result.budgetStopped) {
  console.log(`\nSTOPPED BY BUDGET: ${result.budgetError}`);
  console.log("Any report above is based on partial research.");
}

console.log(`\n${formatUsage()}`);
console.log(`ceiling $${getCeilingUsd().toFixed(2)} | spent ~$${estimateCostUsd().toFixed(4)}`);

process.exitCode = result.wroteReport ? 0 : 1;
