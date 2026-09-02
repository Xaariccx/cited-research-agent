// Offline tests for report writing. Touches the filesystem, never the network.
import fs from "node:fs/promises";
import path from "node:path";
import { REPORTS_DIR } from "../src/paths.js";
import { createReportTool, reportPath, slugify, writeReport } from "../src/tools/report.js";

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
  /\d{4}-\d{2}-\d{2}\.md$/.test(reportPath("Some Title")),
  path.basename(reportPath("Some Title")),
);

// --- writing, including collision handling ---
const title = `__test report ${Date.now()}`;
const first = await writeReport(title, "# One");
const second = await writeReport(title, "# Two");
check("writes the file", (await fs.readFile(first, "utf8")).startsWith("# One"));
check("a second report the same day does not clobber the first", first !== second);
check("second file has its own content", (await fs.readFile(second, "utf8")).startsWith("# Two"));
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
  check("run() reports the path back to the model", msg.includes(".md"));
  check("write is recorded for the caller", written.length === 1);
  check("recorded path is a real file", await fs.access(written[0]).then(() => true, () => false));

  // Two factories must not share state, or one run would see another's reports.
  const second = createReportTool();
  check("separate runs have separate records", second.written.length === 0);

  await fs.rm(written[0], { force: true });
}

console.log(failed === 0 ? "\nall report tests passed" : `\n${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
