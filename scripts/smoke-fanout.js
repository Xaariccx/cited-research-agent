// Phase 3 verification: drive the fan-out directly with hand-written facets.
// No lead agent -- this proves the parallel machinery before anything depends
// on it. SPENDS MONEY: one real subagent per facet.
//
// Usage:
//   node scripts/smoke-fanout.js                 (3 default facets)
//   node scripts/smoke-fanout.js "facet a" "facet b"
//   RA_FANOUT_BREAK=1 node scripts/smoke-fanout.js   (inject a failing facet)
import "../src/env.js";
import { getCeilingUsd } from "../src/budget.js";
import { MAX_FETCHES, MAX_SEARCHES, MAX_SUBAGENTS, SUBAGENT_MODEL } from "../src/config.js";
import { createLimiter } from "../src/limits.js";
import { runSubagent } from "../src/subagent.js";
import { formatFanout, runResearchFanout } from "../src/tools/research.js";
import { estimateCostUsd, formatUsage } from "../src/usage.js";

const DEFAULTS = [
  { task: "What is the current state of solid-state battery mass production in 2026? Name specific manufacturers and volumes.", focus: "Manufacturing scale" },
  { task: "What are the main unsolved technical problems with solid-state battery cells as of 2026?", focus: "Technical barriers" },
  { task: "What do solid-state batteries cost per kWh in 2026 compared to conventional lithium-ion?", focus: "Cost comparison" },
];

const args = process.argv.slice(2);
const tasks =
  args.length > 0
    ? args.map((task, i) => ({ task, focus: `Facet ${i + 1}` }))
    : DEFAULTS;

if (process.env.RA_FANOUT_BREAK === "1") {
  tasks.push({ task: "__BREAK__", focus: "Deliberately broken facet" });
}

console.log(`model      ${SUBAGENT_MODEL}`);
console.log(`facets     ${tasks.length} (cap ${MAX_SUBAGENTS})`);
console.log(`per-agent  ${MAX_SEARCHES} searches, ${MAX_FETCHES} fetches`);
console.log(`ceiling    $${getCeilingUsd().toFixed(2)}`);
console.log(`\ndispatching...\n`);

const limiter = createLimiter();
const started = Date.now();

// The broken facet exercises failure isolation against the real code path.
const runner = async (entry) => {
  if (entry.task === "__BREAK__") throw new Error("injected failure (RA_FANOUT_BREAK)");
  return runSubagent(entry);
};

const out = await runResearchFanout(tasks, { limiter, runner });
const wall = Date.now() - started;

for (const s of out.settled) {
  const tag = s.ok ? "ok  " : s.budgetStopped ? "$$$ " : "FAIL";
  const detail = s.ok
    ? `${(s.result.elapsedMs / 1000).toFixed(1)}s, ${s.result.sources.length} sources` +
      (s.quotes ? `, quotes ${s.quotes.verified}/${s.quotes.total}` : "")
    : s.error;
  console.log(`  ${tag} ${s.focus} — ${detail}`);
}

const slowest = Math.max(...out.settled.filter((s) => s.ok).map((s) => s.result.elapsedMs), 0);
const serialFloor = out.settled
  .filter((s) => s.ok)
  .reduce((sum, s) => sum + s.result.elapsedMs, 0);

console.log(`\n── PARALLELISM ${"─".repeat(48)}`);
console.log(`  wall clock        ${(wall / 1000).toFixed(1)}s`);
console.log(`  slowest subagent  ${(slowest / 1000).toFixed(1)}s`);
console.log(`  serial would be   ${(serialFloor / 1000).toFixed(1)}s`);
console.log(
  `  ${wall < serialFloor * 0.75 ? "PASS" : "FAIL"}  wall clock is well below the serial sum`,
);

console.log(`\n── LIMITER ${"─".repeat(52)}`);
console.log(`  ${JSON.stringify(limiter.stats())}`);

console.log(`\n── FORMATTED OUTPUT (what the lead will see) ${"─".repeat(19)}\n`);
const text = formatFanout(out);
console.log(text.length > 3000 ? `${text.slice(0, 3000)}\n\n...[${text.length} chars total]` : text);

console.log(`\n── USAGE ${"─".repeat(54)}`);
console.log(formatUsage());
console.log(`\nceiling $${getCeilingUsd().toFixed(2)} | spent ~$${estimateCostUsd().toFixed(4)}`);
