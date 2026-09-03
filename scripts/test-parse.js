// Offline unit test for the narration stripper. No API calls, no spend.
import {
  capFindings,
  finalText,
  looksSurrendered,
  parseSections,
  reconstructSources,
} from "../src/subagent.js";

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

// Regression: the model narrates between tool calls, each aside its own text
// block. Concatenating them all glued commentary onto the answer and hid the
// FINDINGS heading mid-line. Only trailing text after the last tool call counts.
const ck = (name, ok) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) process.exitCode = 1;
};

const interleaved = {
  content: [
    { type: "thinking", thinking: "planning" },
    { type: "text", text: "Let me search for that." },
    { type: "server_tool_use", name: "web_search" },
    { type: "web_search_tool_result", content: [] },
    { type: "text", text: "Good, now let me fetch the page." },
    { type: "server_tool_use", name: "web_fetch" },
    { type: "web_fetch_tool_result", content: {} },
    { type: "text", text: "FINDINGS\nThe actual answer." },
  ],
};
const extracted = finalText(interleaved);
ck("keeps only the answer after the last tool call", extracted.startsWith("FINDINGS"));
ck("drops interleaved narration", !extracted.includes("Let me search"));
ck("heading survives on its own line", parseSections(extracted).wellFormed);
ck(
  "plain message with no tools is unaffected",
  finalText({ content: [{ type: "text", text: "just an answer" }] }) === "just an answer",
);
ck(
  "falls back to all text when nothing follows the last tool call",
  finalText({
    content: [
      { type: "text", text: "only narration" },
      { type: "server_tool_use", name: "web_search" },
    ],
  }) === "only narration",
);

// Regression: truncation used to slice from the end, and EVIDENCE/SOURCES are
// the last sections -- so the lead received pages of claims with the citations
// cut off. Observed live: 15.7KB of findings containing zero URLs from
// subagents that had each retrieved 40-57 sources.
const EV = ['- "quote one" — https://a.example/1', '- "quote two" — https://b.example/2'].join("\n");
const SRC = ["https://a.example/1", "https://b.example/2", "https://c.example/3"].join("\n");
const bulky = { findings: "P".repeat(9000), evidence: EV, sources: SRC };
const allUrls = (t) => ["a.example/1", "b.example/2", "c.example/3"].every((u) => t.includes(u));

for (const limit of [2000, 1000, 400, 250, 120]) {
  const out = capFindings(bulky, "", limit);
  ck(`limit ${limit}: stays within the cap`, out.text.length <= limit);
  ck(`limit ${limit}: every source URL survives`, allUrls(out.text));
}

ck(
  "prose is sacrificed before evidence",
  !capFindings(bulky, "", 2000).text.includes("P".repeat(9000)) &&
    capFindings(bulky, "", 2000).text.includes("quote one"),
);
ck(
  "evidence is sacrificed before sources",
  !capFindings(bulky, "", 250).text.includes("quote one") && allUrls(capFindings(bulky, "", 250).text),
);
ck(
  "output under the cap is untouched",
  capFindings({ findings: "short", evidence: "", sources: "" }, "", 2000).truncated === false,
);
ck(
  "unparsable output still gets capped",
  capFindings({ findings: "", evidence: "", sources: "" }, "R".repeat(500), 100).text.length <= 120,
);

// --- source reconstruction: the lead must get URLs even when the model is cut off ---
const RETRIEVED = ["https://a.example/1", "https://b.example/2", "https://c.example/3"];

{
  const kept = reconstructSources("https://own.example/x", RETRIEVED);
  ck("the model's own SOURCES list wins", kept.sources === "https://own.example/x");
  ck("and is not marked reconstructed", kept.reconstructed === false);
}
{
  const built = reconstructSources("", RETRIEVED);
  ck("missing SOURCES is rebuilt from retrieved URLs", built.reconstructed === true);
  ck("every retrieved URL is present", RETRIEVED.every((u) => built.sources.includes(u)));
  ck("the rebuild is labelled for the lead", built.sources.includes("Reconstructed by the harness"));
  ck("and warns the URLs are unmatched", built.sources.includes("NOT matched"));
}
{
  const whitespaceOnly = reconstructSources("   \n  ", RETRIEVED);
  ck("a whitespace-only section counts as missing", whitespaceOnly.reconstructed === true);
}
{
  const nothing = reconstructSources("", []);
  ck("nothing retrieved means nothing invented", nothing.reconstructed === false);
  ck("and the section stays empty", nothing.sources === "");
}
{
  const many = Array.from({ length: 70 }, (_, i) => `https://x.example/${i}`);
  const bounded = reconstructSources("", many, 20);
  ck("a long list is bounded", bounded.sources.split("\n").filter((l) => l.startsWith("http")).length === 20);
  ck("and says how many were withheld", bounded.sources.includes("20 of 70 retrieved URLs"));
}

// --- surrender detection: sources in hand, nothing verifiable to show ---
{
  ck(
    "sources retrieved but zero quotes is surrender",
    looksSurrendered({ retrievedCount: 45, quoteCount: 0, stopReason: "end_turn" }) === true,
  );
  ck(
    "quotes present is not surrender",
    looksSurrendered({ retrievedCount: 45, quoteCount: 6, stopReason: "end_turn" }) === false,
  );
  // Nothing retrieved is an honest empty result -- the one case the prompt says
  // to report as nothing. Nudging it would ask for findings that do not exist.
  ck(
    "retrieving nothing is not surrender",
    looksSurrendered({ retrievedCount: 0, quoteCount: 0, stopReason: "end_turn" }) === false,
  );
  ck(
    "a refusal is never nudged",
    looksSurrendered({ retrievedCount: 45, quoteCount: 0, stopReason: "refusal" }) === false,
  );
}
