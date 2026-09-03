// Quote fidelity: the half of citation checking that sources.js cannot do.
//
// sources.js proves a cited URL was really retrieved. It says nothing about
// whether the QUOTE attributed to that URL actually appears there. This module
// fetches the page and looks for the text.
//
// Fetching here is plain HTTP, not the Anthropic API -- verification costs
// nothing but time, so it can run on every result.
//
// The critical distinction is unreachable vs absent. A paywall, a 403 from a bot
// filter, or a JS-rendered page means we COULD NOT CHECK. Reporting that as a
// failed quote would cry wolf and train you to ignore the checker.

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// EVIDENCE lines look like:  - "quote text" — https://example.com/page
const CLAIM_RE = /["“]([^"”]{8,})["”]\s*[—–-]+\s*(https?:\/\/\S+)/g;

export function extractQuotedClaims(text) {
  const claims = [];
  for (const match of String(text ?? "").matchAll(CLAIM_RE)) {
    claims.push({
      quote: match[1].trim(),
      url: match[2].replace(/[.,;:)\]]+$/, ""),
    });
  }
  return claims;
}

function decodeEntities(html) {
  const named = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘",
    ldquo: "“", rdquo: "”", times: "×", deg: "°",
  };
  return html
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

export function htmlToText(html) {
  return decodeEntities(
    String(html ?? "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

/**
 * Collapse the differences that are rendering artifacts rather than content:
 * smart quotes, dash variants, non-breaking spaces, runs of whitespace, case.
 * Anything left is a real difference between what was quoted and what is there.
 */
export function normalize(text) {
  return String(text ?? "")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—−]/g, "-")
    .replace(/…/g, "...")
    .replace(/[   ]/g, " ")
    .replace(/\s+/g, " ")
    // Stripping tags leaves a space where the tag was, so an inline link inside
    // a sentence renders as "literals , deferred" or "PEP 779 : free-threaded".
    // The quote, copied from what a reader sees, has no such space. Without this
    // the checker fails every quote that spans a link -- which on documentation
    // pages is most of them, and precisely where it needs to be trusted.
    .replace(/\s+([,.;:!?%)\]}])/g, "$1")
    .replace(/([(\[{])\s+/g, "$1")
    .trim()
    .toLowerCase();
}

/**
 * A quote containing "..." is an elision. Require every fragment to appear, in
 * order -- that is what an honest elision means, and it catches a quote stitched
 * together from non-adjacent sentences only if the order is also wrong.
 */
function containsQuote(haystack, quote) {
  const fragments = normalize(quote)
    .split(/\s*\.\.\.\s*/)
    .map((f) => f.trim())
    .filter((f) => f.length >= 8);

  if (fragments.length === 0) return { found: false, reason: "quote too short to check" };

  let cursor = 0;
  for (const fragment of fragments) {
    const at = haystack.indexOf(fragment, cursor);
    if (at === -1) return { found: false, reason: null };
    cursor = at + fragment.length;
  }
  return { found: true, reason: null };
}

// A 200 does not mean the page arrived. Consent walls, CDN challenges and bot
// blocks all return 200 with a body that is not the article -- and treating
// those as authoritative turns "I could not read this" into "the model made it
// up". That is the cry-wolf failure this checker must not have.
const BLOCK_SIGNATURES = [
  "enable cookies",
  "access denied",
  "you have been blocked",
  "are you a robot",
  "captcha",
  "verify you are human",
  "checking your browser",
  "subscribe to continue",
  "on this server. reference #",
  "request blocked",
  "unusual traffic",
];

// Real articles carrying a quotable sentence are not this short once stripped.
const MIN_ARTICLE_CHARS = 1500;

function blockedReason(text) {
  // Scan the whole body, not a prefix: a CDN challenge often keeps the real
  // <title> at the top and puts the block notice far below, which slipped past
  // a 4000-char window and got reported as a fabricated quote.
  for (const sig of BLOCK_SIGNATURES) {
    if (text.includes(sig)) return `page returned 200 but looks like a block or consent wall ("${sig}")`;
  }
  if (text.length < MIN_ARTICLE_CHARS) {
    return `page returned 200 but only ${text.length} chars of text — likely a wall or JS-rendered`;
  }
  return null;
}

async function fetchText(url, timeoutMs) {
  const response = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "text/html,*/*" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const err = new Error(`HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return response.text();
}

/**
 * Verify each claim. Status is one of:
 *   "verified"    quote found on the page
 *   "not_found"   page fetched fine, quote is NOT there  <- the real signal
 *   "unreachable" could not fetch; verification inconclusive, NOT a failure
 */
export async function verifyQuotes(claims, { timeoutMs = 20000, concurrency = 4 } = {}) {
  const pageCache = new Map();

  async function pageText(url) {
    if (!pageCache.has(url)) {
      pageCache.set(
        url,
        fetchText(url, timeoutMs).then(
          (html) => ({ text: normalize(htmlToText(html)) }),
          (error) => ({ error: error.message || String(error) }),
        ),
      );
    }
    return pageCache.get(url);
  }

  const results = [];
  for (let i = 0; i < claims.length; i += concurrency) {
    const batch = claims.slice(i, i + concurrency).map(async (claim) => {
      const page = await pageText(claim.url);
      if (page.error) {
        return { ...claim, status: "unreachable", detail: page.error };
      }
      const { found, reason } = containsQuote(page.text, claim.quote);
      if (found) return { ...claim, status: "verified", detail: null };

      // Before calling a quote absent, make sure we actually read the article.
      const blocked = blockedReason(page.text);
      if (blocked) return { ...claim, status: "unreachable", detail: blocked };

      return {
        ...claim,
        status: "not_found",
        detail: reason ?? "quote text absent from fetched page",
      };
    });
    results.push(...(await Promise.all(batch)));
  }
  return results;
}

export function summarize(results) {
  const count = (status) => results.filter((r) => r.status === status).length;
  return {
    total: results.length,
    verified: count("verified"),
    notFound: count("not_found"),
    unreachable: count("unreachable"),
  };
}

/**
 * Quotes the lead put in its draft, for checking against the evidence corpus.
 * Straight or curly quotes; short fragments are skipped as too generic to be a
 * meaningful citation.
 */
export function extractDraftQuotes(markdown, minLength = 25) {
  const found = [];
  for (const m of String(markdown ?? "").matchAll(/["“]([^"“”\[\]]+)["”]/g)) {
    const q = m[1].trim();
    if (q.length >= minLength) found.push(q);
  }
  return [...new Set(found)];
}

/**
 * Quotes in the draft that do not appear verbatim in what the subagents
 * returned. The lead's one job with a quote is to copy it; this is the check
 * that it did. Pure string containment after normalization -- no network, no
 * cost, and it runs in milliseconds.
 */
export function unsupportedQuotes(markdown, evidenceCorpus) {
  const corpus = normalize(evidenceCorpus);
  return extractDraftQuotes(markdown).filter((q) => !corpus.includes(normalize(q)));
}

