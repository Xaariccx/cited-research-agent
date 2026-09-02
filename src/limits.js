import { DISPATCH_STAGGER_MS, FANOUT_CONCURRENCY } from "./config.js";

// Concurrency control for the fan-out.
//
// Two distinct problems, deliberately solved in different places:
//
//   Transient 429s        -> the SDK already retries these (maxRetries: 4).
//                            Adding another retry loop here would multiply
//                            attempts, not improve reliability.
//   Synchronized bursts   -> ours to solve. N identical requests fired at the
//                            same instant get limited together, then back off
//                            together, then collide again. Retrying harder makes
//                            this worse; spreading out and shrinking the window
//                            makes it better.
//
// So: stagger dispatch with jitter, and permanently reduce concurrency for the
// rest of the run when a 429 escapes the SDK's own retries. A run that is being
// limited should get narrower, not more aggressive.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A 429 that survived the SDK's internal retries. */
export function isRateLimitError(error) {
  return error?.status === 429 || error?.name === "RateLimitError";
}

/** `retry-after` is in seconds; absent on some responses. */
export function retryAfterMs(error, fallbackMs = 5000) {
  const header =
    error?.headers?.get?.("retry-after") ?? error?.headers?.["retry-after"];
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallbackMs;
}

export function createLimiter({
  concurrency = FANOUT_CONCURRENCY,
  staggerMs = DISPATCH_STAGGER_MS,
  minConcurrency = 1,
} = {}) {
  let limit = Math.max(1, concurrency);
  let active = 0;
  let nextDispatchAt = 0;
  let rateLimitHits = 0;
  let peakActive = 0;
  const queue = [];

  function pump() {
    while (active < limit && queue.length > 0) {
      const job = queue.shift();
      active += 1;
      peakActive = Math.max(peakActive, active);
      job();
    }
  }

  /**
   * Queue a task. Excess tasks wait rather than being dropped -- asking for more
   * subagents than the cap should run them in waves, not silently discard them.
   */
  function run(task) {
    return new Promise((resolve, reject) => {
      queue.push(async () => {
        try {
          // Jittered stagger: spread dispatches so they do not arrive as a burst.
          const now = Date.now();
          const wait = Math.max(0, nextDispatchAt - now);
          const jitter = Math.random() * staggerMs;
          nextDispatchAt = now + wait + jitter + staggerMs;
          if (wait + jitter > 0) await sleep(wait + jitter);

          resolve(await task());
        } catch (error) {
          if (isRateLimitError(error)) reportRateLimited();
          reject(error);
        } finally {
          active -= 1;
          pump();
        }
      });
      pump();
    });
  }

  /**
   * Narrow the run after a rate limit. Not restored afterwards: within a single
   * run, evidence that we are being limited does not expire.
   */
  function reportRateLimited() {
    rateLimitHits += 1;
    const reduced = Math.max(minConcurrency, limit - 1);
    if (reduced !== limit) limit = reduced;
    return limit;
  }

  return {
    run,
    reportRateLimited,
    get concurrency() {
      return limit;
    },
    stats: () => ({
      concurrency: limit,
      startingConcurrency: Math.max(1, concurrency),
      active,
      queued: queue.length,
      peakActive,
      rateLimitHits,
    }),
  };
}
