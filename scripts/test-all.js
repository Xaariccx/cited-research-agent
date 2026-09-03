// Runs every offline suite. No network, no API spend -- safe to run any time.
import { spawnSync } from "node:child_process";

const suites = [
  ["parse", "scripts/test-parse.js"],
  ["quotes", "scripts/test-quotes.js"],
  ["limits", "scripts/test-limits.js"],
  ["budget", "scripts/test-budget.js"],
  ["fanout", "scripts/test-fanout.js"],
  ["report", "scripts/test-report.js"],
  ["gate", "scripts/test-gate.js"],
];

let failed = 0;
for (const [name, file] of suites) {
  console.log(`\n=== ${name} ===`);
  const result = spawnSync(process.execPath, [file], { stdio: "inherit" });
  if (result.status !== 0) failed += 1;
}

console.log(
  failed === 0
    ? `\nALL ${suites.length} SUITES PASSED`
    : `\n${failed} of ${suites.length} SUITES FAILED`,
);
process.exitCode = failed === 0 ? 0 : 1;
