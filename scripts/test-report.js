// Offline tests for report writing. Touches the filesystem, never the network.
import fs from "node:fs/promises";
import path from "node:path";
import { REPORTS_DIR } from "../src/paths.js";
import {
  createReportTool,
  reportPath,
  slugify,
  writeReport,
  writeSalvageReport,
} from "../src/tools/report.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
};

// --- slug safety ---
check("spaces and punctuation become hyphens", slugify("Solid-State Batteries: 2026!") === "solid-state-batteries-2026");
check("path separators cannot survive", !slugify("../../etc/passwd").includes("/"));
check("traversal collapses to a plain slug", slugify("../../etc/passwd") === "etc-passwd");
check("empty title still yields a filename", slugify("") === "report");
check("title of only punctuation still yields a filename", slugify("!!!???") === "report");
check("very long titles are bounded", slugify("x".repeat(200)).length <= 60);

// --- path confinement ---
const dir = path.resolve(REPORTS_DIR);
for (const nasty of ["../../etc/passwd", "..\..\windows\system32", "/absolute/path", "a/b/c"]) {
  const resolved = reportPath(nasty);
  check(`stays inside reports/: ${JSON.stringify(nasty)}`, resolved.startsWith(dir + path.sep));
}
check(
  "filename carries an ISO date",
  /\d{4}-\d{2}-\d{2}\.html$/.test(reportPath("Some Title")),
  path.basename(reportPath("Some Title")),
);

// --- writing, including collision handling ---
const title = `__test report ${Date.now()}`;
const first = await writeReport(title, "# One");
const second = await writeReport(title, "# Two");
check("writes the file as HTML", (await fs.readFile(first, "utf8")).startsWith("<!doctype html>"));
check("a second report the same day does not clobber the first", first !== second);
check("second file has its own content", (await fs.readFile(second, "utf8")).includes("Two"));
check("trailing newline is ensured", (await fs.readFile(first, "utf8")).endsWith("\n"));

await fs.rm(first, { force: true });
await fs.rm(second, { force: true });
check("cleaned up test artifacts", !(await fs.access(first).then(() => true, () => false)));


// --- the tool factory records what actually reached disk ---
{
  const { tool, written } = createReportTool();
  check("tool is named write_report", tool.name === "write_report");
  check("nothing recorded before use", written.length === 0);

  const msg = await tool.run({ title: `__factory ${Date.now()}`, markdown: "# Body" });
  check("run() reports the path back to the model", msg.includes(".html"));
  check("write is recorded for the caller", written.length === 1);
  check("recorded path is a real file", await fs.access(written[0]).then(() => true, () => false));

  // Two factories must not share state, or one run would see another's reports.
  const second = createReportTool();
  check("separate runs have separate records", second.written.length === 0);

  await fs.rm(written[0], { force: true });
}

// --- salvage: what gets written when the lead never calls write_report ---
{
  const question = `__salvage ${Date.now()}`;

  const nothing = await writeSalvageReport({
    question,
    reason: "hit the cap",
    leadTexts: ["", "   "],
    fanoutTexts: [],
  });
  check("nothing to salvage writes no file", nothing === null);

  const saved = await writeSalvageReport({
    question,
    reason: "hit the 12-iteration cap",
    leadTexts: ["Partial synthesis, cut off mid-"],
    fanoutTexts: ["## Subagent 1 — supply\nFindings with a source.\nhttps://example.com/a"],
  });
  check("salvage writes a file", Boolean(saved));

  const body = await fs.readFile(saved, "utf8");
  check("filename marks it as a salvage", path.basename(saved).startsWith("salvage-"));
  check("salvage is HTML too", (await fs.readFile(saved, "utf8")).startsWith("<!doctype html>"));
  check("body says it is not a finished report", body.includes("not a finished report"));
  check("body records why the lead failed", body.includes("hit the 12-iteration cap"));
  // The whole point: the expensive part of the run survives.
  check("fan-out findings are preserved verbatim", body.includes("https://example.com/a"));
  check("lead prose is preserved", body.includes("Partial synthesis"));

  await fs.rm(saved, { force: true });

  // Findings alone are worth saving even when the lead produced no prose at all.
  const findingsOnly = await writeSalvageReport({
    question,
    reason: "stopped by the spend ceiling",
    leadTexts: [],
    fanoutTexts: ["## Subagent 1 — supply\nFindings."],
  });
  check("findings alone still salvage", Boolean(findingsOnly));
  await fs.rm(findingsOnly, { force: true });
}

console.log(failed === 0 ? "\nall report tests passed" : `\n${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
