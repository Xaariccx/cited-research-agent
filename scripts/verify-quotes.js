// Checks that each EVIDENCE quote actually appears at the URL it cites.
//
// Usage:
//   node scripts/verify-quotes.js <file-with-findings-text>
//   node scripts/verify-quotes.js --stdin < findings.txt
//
// Costs nothing: it fetches pages over plain HTTP, never the Anthropic API.
import fs from "node:fs";
import { extractQuotedClaims, summarize, verifyQuotes } from "../src/quotes.js";

const arg = process.argv[2];
if (!arg) {
  console.error("Usage: node scripts/verify-quotes.js <file>  |  --stdin");
  process.exit(1);
}

const text =
  arg === "--stdin" ? fs.readFileSync(0, "utf8") : fs.readFileSync(arg, "utf8");

const claims = extractQuotedClaims(text);
if (claims.length === 0) {
  console.log("No quoted claims found. Nothing to verify.");
  process.exit(0);
}

console.log(`Checking ${claims.length} quoted claim(s)...\n`);
const results = await verifyQuotes(claims);

const MARK = { verified: "OK  ", not_found: "BAD ", unreachable: "??  " };
for (const r of results) {
  const quote = r.quote.length > 70 ? `${r.quote.slice(0, 70)}...` : r.quote;
  console.log(`${MARK[r.status]} "${quote}"`);
  console.log(`     ${r.url}`);
  if (r.status !== "verified") console.log(`     -> ${r.detail}`);
}

const s = summarize(results);
console.log(
  `\nverified ${s.verified}/${s.total} | not found ${s.notFound} | unreachable ${s.unreachable}`,
);
if (s.unreachable > 0) {
  console.log(
    "unreachable = could not fetch (paywall, bot filter, JS-rendered). Inconclusive, not a failure.",
  );
}
if (s.notFound > 0) {
  console.log("\nBAD means the page was fetched fine and the quote is not in it.");
}

// Only a genuine not_found is a failure. Unreachable pages must not fail the run.
process.exitCode = s.notFound > 0 ? 1 : 0;
