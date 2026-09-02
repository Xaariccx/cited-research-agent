// Offline tests for the concurrency limiter. No network, no spend.
import { createLimiter, isRateLimitError, retryAfterMs } from "../src/limits.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- concurrency is actually enforced ---
{
  const limiter = createLimiter({ concurrency: 3, staggerMs: 1 });
  let active = 0;
  let peak = 0;
  const task = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await sleep(20);
    active -= 1;
    return "done";
  };
  const results = await Promise.all(Array.from({ length: 9 }, () => limiter.run(task)));
  check("never exceeds the concurrency cap", peak <= 3, `peak ${peak}`);
  check("queues excess work instead of dropping it", results.length === 9);
  check("every queued task completed", results.every((r) => r === "done"));
}

// --- results map back to their own callers ---
{
  const limiter = createLimiter({ concurrency: 2, staggerMs: 1 });
  const out = await Promise.all(
    [1, 2, 3, 4, 5].map((n) => limiter.run(async () => { await sleep(5 * (6 - n)); return n; })),
  );
  check("each caller gets its own result, order preserved", out.join(",") === "1,2,3,4,5");
}

// --- one failure does not take down its peers ---
{
  const limiter = createLimiter({ concurrency: 2, staggerMs: 1 });
  const settled = await Promise.allSettled([
    limiter.run(async () => "ok-1"),
    limiter.run(async () => { throw new Error("boom"); }),
    limiter.run(async () => "ok-2"),
  ]);
  check(
    "a rejecting task rejects only its own promise",
    settled[0].status === "fulfilled" &&
      settled[1].status === "rejected" &&
      settled[2].status === "fulfilled",
  );
  check("limiter keeps running after a failure", limiter.stats().active === 0);
}

// --- rate limiting narrows the run ---
{
  const limiter = createLimiter({ concurrency: 4, staggerMs: 1 });
  const rateLimited = Object.assign(new Error("429"), { status: 429 });
  await limiter.run(async () => { throw rateLimited; }).catch(() => {});
  check("a 429 reduces concurrency", limiter.concurrency === 3, `now ${limiter.concurrency}`);
  await limiter.run(async () => { throw rateLimited; }).catch(() => {});
  await limiter.run(async () => { throw rateLimited; }).catch(() => {});
  await limiter.run(async () => { throw rateLimited; }).catch(() => {});
  check("never narrows below 1", limiter.concurrency >= 1, `now ${limiter.concurrency}`);
  check("counts rate-limit hits", limiter.stats().rateLimitHits === 4);
}

// --- non-429 failures must not narrow the run ---
{
  const limiter = createLimiter({ concurrency: 4, staggerMs: 1 });
  await limiter.run(async () => { throw new Error("ordinary failure"); }).catch(() => {});
  check("an ordinary error does not reduce concurrency", limiter.concurrency === 4);
}

// --- error helpers ---
check("detects a 429 by status", isRateLimitError({ status: 429 }));
check("detects a 429 by SDK error name", isRateLimitError({ name: "RateLimitError" }));
check("does not treat a 500 as a rate limit", !isRateLimitError({ status: 500 }));
check(
  "reads retry-after from a Headers-like object",
  retryAfterMs({ headers: new Map([["retry-after", "3"]]) }) === 3000,
);
check(
  "falls back when retry-after is absent",
  retryAfterMs({ headers: new Map() }, 7000) === 7000,
);

// --- stagger actually spaces dispatches ---
{
  const limiter = createLimiter({ concurrency: 5, staggerMs: 30 });
  const started = [];
  await Promise.all(
    Array.from({ length: 4 }, () => limiter.run(async () => started.push(Date.now()))),
  );
  const spread = started[started.length - 1] - started[0];
  check("dispatches are spread out, not simultaneous", spread >= 30, `spread ${spread}ms`);
}

console.log(failed === 0 ? "\nall limiter tests passed" : `\n${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
