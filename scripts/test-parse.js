// Offline unit test for the narration stripper. No API calls, no spend.
import { parseSections } from "../src/subagent.js";

const REAL_SAMPLE = `Good. Now let me fetch a couple more August items for detail: the watermark change.I've hit the tool-use limit for this session.

FINDINGS

Based on Anthropic's own newsroom feed, August 2026 shipped the Model Hardware Standard.

EVIDENCE
- "We're opening a research preview of the Model Hardware Standard (MHS)" — https://www.anthropic.com/news/mhs

SOURCES
https://www.anthropic.com/news
https://www.anthropic.com/news/mhs`;

const cases = [
  {
    name: "strips leading narration, keeps all three sections",
    input: REAL_SAMPLE,
    check: (r) =>
      r.wellFormed &&
      !r.findings.includes("Now let me fetch") &&
      r.findings.startsWith("Based on Anthropic") &&
      r.evidence.includes("Model Hardware Standard") &&
      r.sources.split("\n").length === 2,
  },
  {
    name: "unformatted output falls back to raw text, flagged",
    input: "Just some prose with no headings at all.",
    check: (r) => !r.wellFormed && r.findings === "Just some prose with no headings at all.",
  },
  {
    name: "heading mentioned mid-sentence does not split (not on its own line)",
    input: "FINDINGS\nThe FINDINGS below are inline and should not split.",
    check: (r) => r.wellFormed && r.findings.includes("inline and should not split"),
  },
  {
    name: "missing EVIDENCE section is tolerated",
    input: "FINDINGS\nSomething.\n\nSOURCES\nhttps://example.com",
    check: (r) => r.wellFormed && r.evidence === "" && r.sources === "https://example.com",
  },
  {
    name: "empty input does not throw",
    input: "",
    check: (r) => !r.wellFormed && r.findings === "",
  },
];

let failed = 0;
for (const { name, input, check } of cases) {
  let ok = false;
  let err = null;
  try {
    ok = check(parseSections(input));
  } catch (e) {
    err = e;
  }
  if (!ok) failed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${err ? ` (threw: ${err.message})` : ""}`);
}
console.log(failed === 0 ? "\nall parse tests passed" : `\n${failed} test(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;

// Regression: the model skipped the FINDINGS heading and put the summary in the
// preamble. Dropping it left the lead with quotes and no analysis.
const NO_FINDINGS_HEADING = `Let me search for more detail on anode materials.

Sodium-ion cells trail lithium-ion on energy density and cycle life.

EVIDENCE
- "cycle life of 5,000 times" — https://example.com/a

SOURCES
https://example.com/a`;

const r = parseSections(NO_FINDINGS_HEADING);
const ok =
  r.findings.includes("trail lithium-ion") &&
  r.evidence.includes("5,000 times") &&
  r.wellFormed === false;
console.log(`  ${ok ? "PASS" : "FAIL"}  missing FINDINGS heading falls back to preamble, still flagged`);
if (!ok) process.exitCode = 1;
