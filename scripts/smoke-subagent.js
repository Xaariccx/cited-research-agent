// Phase 1 verification: run ONE subagent in isolation. No lead, no fan-out.
//
// The two failures this exists to catch are both silent in production:
//   1. a turn that stops early (pause_turn / iteration cap) and returns thin
//      research that still *looks* like a finished answer
//   2. a fabricated citation -- a plausible URL the model never actually retrieved
//
// Usage: node scripts/smoke-subagent.js "your research question"
import "../src/env.js";
import { runSubagent } from "../src/subagent.js";
import { SUBAGENT_EFFORT, SUBAGENT_MODEL } from "../src/config.js";
import { formatUsage } from "../src/usage.js";

const task = process.argv.slice(2).join(" ").trim();
if (!task) {
  console.error('Usage: node scripts/smoke-subagent.js "your research question"');
  process.exit(1);
}

const rule = (label) => console.log(`\n── ${label} ${"─".repeat(Math.max(0, 60 - label.length))}`);

console.log(`model    ${SUBAGENT_MODEL} (effort ${SUBAGENT_EFFORT})`);
console.log(`task     ${task}`);

const result = await runSubagent({ task });

rule("FINDINGS");
console.log(result.findings || "(empty)");

rule("RETRIEVED SOURCES");
console.log(
  result.sources.length
    ? result.sources.map((u) => `  ${u}`).join("\n")
    : "  (none — the subagent never successfully retrieved a page)",
);

rule("DIAGNOSTICS");
console.log(`stop_reason        ${result.stopReason}`);
console.log(`iterations         ${result.iterations}`);
console.log(`pause_turn resumes ${result.resumes}`);
console.log(`elapsed            ${(result.elapsedMs / 1000).toFixed(1)}s`);
console.log(`content blocks     ${result.blockTypes.join(", ")}`);
console.log(`narration stripped ${result.narrationChars} chars`);
if (result.truncated) console.log("truncated          yes (exceeded MAX_FINDINGS_CHARS)");
if (result.toolErrors.length) {
  console.log(
    `tool errors        ${result.toolErrors.map((e) => `${e.tool}:${e.code}`).join(", ")}`,
  );
}

rule("CHECKS");
const checks = [
  ["returned findings", result.findings.length > 0],
  ["retrieved at least one source", result.sources.length > 0],
  ["completed (not paused / capped)", !result.incomplete],
  ["not refused", !result.refused],
  ["emitted the requested section format", result.wellFormed],
  ["every cited URL was actually retrieved", result.unverifiedCitations.length === 0],
];
for (const [label, ok] of checks) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
}
if (result.unverifiedCitations.length) {
  console.log("\n  Cited but never retrieved (fabricated citations):");
  for (const url of result.unverifiedCitations) console.log(`    ${url}`);
}

rule("USAGE");
console.log(formatUsage());

console.log(
  "\nNext: open a few cited URLs and confirm each EVIDENCE quote appears verbatim.\n" +
    "The URL check above is mechanical; quote fidelity is not, and only you can confirm it.",
);

process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
