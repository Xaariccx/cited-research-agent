// Offline tests for the quote verifier's pure functions. No network, no spend.
import { extractQuotedClaims, htmlToText, normalize } from "../src/quotes.js";

let failed = 0;
const check = (name, ok) => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
};

// --- extraction ---
const evidence = `EVIDENCE
- "The larger ionic radius of Na+ affects intercalation kinetics." — https://example.com/a
- "cycle life of 5,000 times, significantly lower" — https://example.com/b
Some prose that is not a claim at all.
- “curly quotes and an en dash” – https://example.com/c`;

const claims = extractQuotedClaims(evidence);
check("extracts every quoted claim", claims.length === 3);
check("captures quote text without quote marks", claims[0].quote.startsWith("The larger ionic"));
check("captures the url", claims[1].url === "https://example.com/b");
check("handles curly quotes and en dash separator", claims[2].url === "https://example.com/c");

check(
  "ignores prose without a url",
  extractQuotedClaims('- "a quote with no link at all here"').length === 0,
);

// --- normalization ---
check(
  "smart quotes and dashes normalize together",
  normalize("“Don’t — really”") === normalize('"Don\'t - really"'),
);
check("collapses whitespace runs", normalize("a\n\n  b\tc") === "a b c");
check("non-breaking space becomes a plain space", normalize("a b") === "a b");

// --- html ---
check(
  "strips tags and decodes entities",
  htmlToText("<p>Na<sup>+</sup> &amp; Li&#43;</p>").includes("&"),
);
check(
  "drops script bodies so code cannot satisfy a quote",
  !htmlToText("<script>var quote='secret text';</script><p>hi</p>").includes("secret text"),
);

console.log(failed === 0 ? "\nall quote-unit tests passed" : `\n${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;

// Regression: stripping an inline link leaves a space before punctuation, which
// made the verifier reject correct quotes on documentation pages.
const pageWithLinks = htmlToText(
  "<p>The biggest changes include <a href='#'>template string literals</a>, " +
    "<a href='#'>deferred evaluation</a>. See <a href='#'>PEP 779</a>: free-threaded.</p>",
);
check(
  "quote spanning an inline link still matches (comma)",
  normalize(pageWithLinks).includes(normalize("template string literals, deferred evaluation")),
);
check(
  "quote spanning an inline link still matches (colon)",
  normalize(pageWithLinks).includes(normalize("PEP 779: free-threaded")),
);
check(
  "genuinely different text still does NOT match",
  !normalize(pageWithLinks).includes(normalize("template string literals and 47 other things")),
);
