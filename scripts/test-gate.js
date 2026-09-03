// Offline tests for the write_report quote gate. No network, no spend.
import { extractDraftQuotes, unsupportedQuotes } from "../src/quotes.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
};

const corpus = `## Subagent 1 — Automakers
FINDINGS
Toyota begins in 2026 but volume comes later.

EVIDENCE
- "Initial production will be very limited but it will be ramped up through 2027 and 2028." — https://x
- "planned production capacity reached 345.7 GWh in 2025" — https://y
- “The pilot line uses ‘Cobra’ heat treatment.” — https://z`;

const good = `Toyota: "Initial production will be very limited but it will be ramped up through 2027 and 2028" ([x](https://x)).`;
check("a verbatim quote passes", unsupportedQuotes(good, corpus).length === 0);

const fragment = `As reported, "ramped up through 2027 and 2028" is the plan.`;
check("a verbatim fragment of a longer quote passes", unsupportedQuotes(fragment, corpus).length === 0);

const curly = `The line uses “‘Cobra’ heat treatment.” per the source.`;
check("curly quotes match straight ones", unsupportedQuotes(curly, corpus).length === 0);

const invented = `The report notes “capacity in operation was 43.65 GWh, around 13% of announced.”`;
const bad = unsupportedQuotes(invented, corpus);
check("an invented quote is caught", bad.length === 1, bad[0]?.slice(0, 40));

const degraded = `Toyota: "Initial production will be limited but ramped up through 2027 and 2028".`;
check("a subtly reworded quote is caught", unsupportedQuotes(degraded, corpus).length === 1);

const mixed = `${good} ${invented}`;
check("only the bad quote is reported from a mixed draft", unsupportedQuotes(mixed, corpus).length === 1);

check("short fragments are ignored as too generic",
  extractDraftQuotes(`He said "in 2026" and "maybe".`).length === 0);

check("no quotes means nothing to check", unsupportedQuotes("Plain prose, no quotes at all.", corpus).length === 0);
check("empty corpus flags every quote", unsupportedQuotes(good, "").length === 1);

console.log(failed === 0 ? "\nall gate tests passed" : `\n${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;

// --- the gate as write_report actually applies it ---
{
  const fs = await import("node:fs/promises");
  const { createReportTool } = await import("../src/tools/report.js");

  const evidence = `EVIDENCE\n- "Initial production will be very limited but it will be ramped up through 2027 and 2028." — https://x`;
  const { tool, written, rejections } = createReportTool({ getEvidence: () => evidence });

  const badDraft = `# R\n\nToyota said "production will be limited and ramped through 2027 and 2028 gradually".`;
  const r1 = await tool.run({ title: `__gate ${Date.now()}`, markdown: badDraft });
  check("a misquoting draft is refused", r1.startsWith("NOT WRITTEN"));
  check("refusal names the offending quote", r1.includes("production will be limited"));
  check("nothing reached disk", written.length === 0);
  check("the rejection is recorded", rejections.length === 1);

  const goodDraft = `# R\n\nToyota said "Initial production will be very limited but it will be ramped up through 2027 and 2028".`;
  const r2 = await tool.run({ title: `__gate ${Date.now()}`, markdown: goodDraft });
  check("a corrected draft is written", r2.startsWith("Report written"));
  check("file exists", written.length === 1);
  await fs.rm(written[0], { force: true });

  // A lead that never fixes its quotes must not loop forever on the budget.
  const t2 = createReportTool({ getEvidence: () => evidence });
  await t2.tool.run({ title: "__gate2", markdown: badDraft });
  await t2.tool.run({ title: "__gate2", markdown: badDraft });
  const third = await t2.tool.run({ title: `__gate2 ${Date.now()}`, markdown: badDraft });
  check("writes after the rejection limit rather than looping", third.startsWith("Report written"));
  check("and says the quotes were annotated", third.includes("unverified quote"));
  const body = await fs.readFile(t2.written[0], "utf8");
  check("the file itself warns the reader", body.includes("Quote check failed"));
  await fs.rm(t2.written[0], { force: true });

  // No fan-out means no corpus; the gate must not block on nothing.
  const t3 = createReportTool({ getEvidence: () => "" });
  const r4 = await t3.tool.run({ title: `__gate3 ${Date.now()}`, markdown: badDraft });
  check("an empty corpus does not block writing", r4.startsWith("Report written"));
  await fs.rm(t3.written[0], { force: true });
}
