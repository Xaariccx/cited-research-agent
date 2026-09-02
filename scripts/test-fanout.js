// Offline tests for the fan-out. A fake subagent runner stands in for the real
// one, so failure isolation and concurrency are exercised with no API spend.
import { BudgetExceededError } from "../src/budget.js";
import { createLimiter } from "../src/limits.js";
import { formatFanout, runResearchFanout } from "../src/tools/research.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const okResult = (focus) => ({
  findings: `FINDINGS\nStuff about ${focus}.`,
  incomplete: false,
  unverifiedCitations: [],
});

const tasks = [
  { task: "a", focus: "Alpha" },
  { task: "b", focus: "Beta" },
  { task: "c", focus: "Gamma" },
];

// --- happy path ---
{
  const out = await runResearchFanout(tasks, {
    runner: async ({ focus }) => okResult(focus),
    verify: false,
    limiter: createLimiter({ concurrency: 3, staggerMs: 1 }),
  });
  check("every task produces a result", out.settled.length === 3);
  check("all succeeded", out.settled.every((s) => s.ok));
  const text = formatFanout(out);
  check("output names each facet", ["Alpha", "Beta", "Gamma"].every((f) => text.includes(f)));
  check("output carries each subagent's findings", text.includes("Stuff about Beta"));
  check("no spurious failure section", !text.includes("NO findings"));
}

// --- one subagent blows up: the others must survive ---
{
  const out = await runResearchFanout(tasks, {
    runner: async ({ focus }) => {
      if (focus === "Beta") throw new Error("network exploded");
      return okResult(focus);
    },
    verify: false,
    limiter: createLimiter({ concurrency: 3, staggerMs: 1 }),
  });
  check("a failing subagent does not discard the others", out.settled.filter((s) => s.ok).length === 2);
  const text = formatFanout(out);
  check("surviving findings still present", text.includes("Stuff about Alpha"));
  check("failed facet is reported, not hidden", text.includes("Beta") && text.includes("network exploded"));
  check("lead is told not to fill the gap", text.includes("Do not fill the gap from memory"));
}

// --- budget stop is labelled distinctly from a crash ---
{
  const out = await runResearchFanout(tasks, {
    runner: async ({ focus }) => {
      if (focus === "Gamma") throw new BudgetExceededError(2.5, 2.0, "subagent: Gamma");
      return okResult(focus);
    },
    verify: false,
    limiter: createLimiter({ concurrency: 3, staggerMs: 1 }),
  });
  const stopped = out.settled.find((s) => !s.ok);
  check("budget aborts are flagged as such", stopped?.budgetStopped === true);
  check("rendered as a spend stop, not a research failure",
    formatFanout(out).includes("stopped by the spend ceiling"));
}

// --- total failure must not invite the model to improvise ---
{
  const out = await runResearchFanout(tasks, {
    runner: async () => { throw new Error("all down"); },
    verify: false,
    limiter: createLimiter({ concurrency: 3, staggerMs: 1 }),
  });
  const text = formatFanout(out);
  check("total failure says so unambiguously", text.startsWith("NO RESEARCH WAS COLLECTED"));
  check("explicitly forbids answering from memory", text.includes("Do not attempt to answer from your own knowledge"));
}

// --- flags reach the lead ---
{
  const out = await runResearchFanout([{ task: "a", focus: "Alpha" }], {
    runner: async () => ({
      findings: "FINDINGS\npartial",
      incomplete: true,
      unverifiedCitations: ["https://fake.example/made-up"],
    }),
    verify: false,
    limiter: createLimiter({ concurrency: 1, staggerMs: 1 }),
  });
  const text = formatFanout(out);
  check("incomplete coverage is surfaced", text.includes("INCOMPLETE"));
  check("fabricated citations are surfaced", text.includes("https://fake.example/made-up"));
  check("lead told not to reuse them", text.includes("do not reuse"));
}

// --- runs in parallel, not serially ---
{
  const started = Date.now();
  await runResearchFanout(tasks, {
    runner: async ({ focus }) => { await sleep(120); return okResult(focus); },
    verify: false,
    limiter: createLimiter({ concurrency: 3, staggerMs: 1 }),
  });
  const elapsed = Date.now() - started;
  check("three 120ms tasks finish in well under 360ms", elapsed < 260, `${elapsed}ms`);
}

console.log(failed === 0 ? "\nall fan-out tests passed" : `\n${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
