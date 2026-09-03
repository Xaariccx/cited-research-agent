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

// --- admission control: how many facets the budget affords ---
{
  const { affordableFacets } = await import("../src/tools/research.js");
  const opts = (spent, ceiling) => ({
    spentUsd: spent,
    ceilingUsd: ceiling,
    reserveUsd: 0.4,
    perSubagentUsd: 0.67,
  });

  check("a fresh $3 budget affords 3 of 4 facets", affordableFacets(4, opts(0, 3)) === 3);
  check("a fresh $2 budget affords 2", affordableFacets(4, opts(0, 2)) === 2);
  check("never admits more than requested", affordableFacets(2, opts(0, 10)) === 2);
  check("prior spend reduces the count", affordableFacets(4, opts(1.5, 3)) === 1);

  // The reserve must be excluded from what is spendable, or synthesis starves --
  // this is the bug admission control exists to fix.
  const withReserve = affordableFacets(4, opts(0, 3));
  const withoutReserve = affordableFacets(4, { ...opts(0, 3), reserveUsd: 0 });
  check("the reserve is withheld from the fan-out", withReserve < withoutReserve,
    `${withReserve} vs ${withoutReserve}`);

  // Researching nothing produces nothing; the ceiling still stops the run after.
  check("always admits at least one facet", affordableFacets(4, opts(99, 3)) === 1);
  check("a nonsensical estimate does not block the run",
    affordableFacets(4, { ...opts(0, 3), perSubagentUsd: 0 }) === 4);
}

// --- zero-source stall retry ---
//
// The stall that cost a facet in three of four full runs. Retried only when it
// retrieved nothing: that is the case where a second attempt is nearly free.
{
  const stall = (retrievedCount) => {
    const e = new Error("Subagent timed out after 600s (SUBAGENT_TIMEOUT_MS).");
    e.timedOut = true;
    e.iterations = 1;
    e.retrievedCount = retrievedCount;
    return e;
  };
  const ok = (focus) => ({
    focus,
    findings: `FINDINGS\n${focus} findings.`,
    sources: ["https://example.com/a"],
    incomplete: false,
    truncated: false,
    wellFormed: true,
    stopReason: "end_turn",
    toolErrors: [],
    unverifiedCitations: [],
    elapsedMs: 10,
  });

  const tasks = [
    { task: "a", focus: "Alpha" },
    { task: "b", focus: "Beta" },
  ];

  // Alpha stalls once with zero sources, then succeeds on the retry.
  let alphaCalls = 0;
  let out = await runResearchFanout(tasks, {
    verify: false,
    limiter: createLimiter({ concurrency: 2, staggerMs: 1 }),
    runner: async ({ focus }) => {
      if (focus !== "Alpha") return ok(focus);
      alphaCalls += 1;
      if (alphaCalls === 1) throw stall(0);
      return ok(focus);
    },
  });
  let alpha = out.settled.find((s) => s.focus === "Alpha");
  check("a zero-source stall is retried", alphaCalls === 2);
  check("the retry's findings replace the failure", alpha.ok === true);
  check("the recovered facet is marked retried", alpha.retried === true);
  check("the other facet is untouched", out.settled.find((s) => s.focus === "Beta").ok === true);
  check("order is preserved after retry", out.settled.map((s) => s.focus).join(",") === "Alpha,Beta");

  // A stall holding sources is expensive to repeat and only partly lost.
  let heldCalls = 0;
  out = await runResearchFanout([{ task: "a", focus: "Alpha" }], {
    verify: false,
    limiter: createLimiter({ concurrency: 1, staggerMs: 1 }),
    runner: async () => {
      heldCalls += 1;
      throw stall(42);
    },
  });
  check("a stall holding sources is NOT retried", heldCalls === 1);

  // A retry that fails again must not make the facet twice as missing.
  let twiceCalls = 0;
  out = await runResearchFanout([{ task: "a", focus: "Alpha" }], {
    verify: false,
    limiter: createLimiter({ concurrency: 1, staggerMs: 1 }),
    runner: async () => {
      twiceCalls += 1;
      throw stall(0);
    },
  });
  alpha = out.settled.find((s) => s.focus === "Alpha");
  check("a failed retry is attempted exactly once", twiceCalls === 2);
  check("a failed retry keeps one failure record", out.settled.length === 1 && alpha.ok === false);
  check("a failed retry records why", Boolean(alpha.retryError));

  // Ordinary failures are not stalls and must not be retried.
  let plainCalls = 0;
  out = await runResearchFanout([{ task: "a", focus: "Alpha" }], {
    verify: false,
    limiter: createLimiter({ concurrency: 1, staggerMs: 1 }),
    runner: async () => {
      plainCalls += 1;
      throw new Error("HTTP 500");
    },
  });
  check("a non-timeout failure is not retried", plainCalls === 1);
}
