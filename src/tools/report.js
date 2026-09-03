import fs from "node:fs/promises";
import path from "node:path";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { REPORTS_DIR } from "../paths.js";
import { unsupportedQuotes } from "../quotes.js";
import { renderReportHtml } from "../render.js";

// The lead's only way to produce a durable artifact.
//
// `title` is model-generated, so it is untrusted input to a filesystem write.
// Everything below treats it that way: slug to a safe charset, basename to drop
// any path structure, then verify the resolved path is still inside reports/.

export function slugify(title) {
  const slug = String(title ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "report";
}

export function reportPath(title, { date = new Date(), suffix = 0 } = {}) {
  const stamp = date.toISOString().slice(0, 10);
  const tail = suffix > 0 ? `-${suffix}` : "";
  // basename() after slugify is belt-and-braces: slugify already strips "/" and
  // ".." into hyphens, but a filename is not the place to rely on one defence.
  const file = path.basename(`${slugify(title)}-${stamp}${tail}.html`);

  const dir = path.resolve(REPORTS_DIR);
  const full = path.resolve(dir, file);
  if (full !== path.join(dir, file) || !full.startsWith(dir + path.sep)) {
    throw new Error(`Refusing to write outside reports/: ${title}`);
  }
  return full;
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Writes the report, never clobbering an earlier one from the same day. */
export async function writeReport(title, markdown) {
  await fs.mkdir(REPORTS_DIR, { recursive: true });

  let target = reportPath(title);
  for (let suffix = 2; (await exists(target)) && suffix < 100; suffix += 1) {
    target = reportPath(title, { suffix });
  }

  // Markdown in, HTML out. The lead writes Markdown because it writes it well;
  // the deliverable is a standalone document someone can open, print or mail.
  await fs.writeFile(target, renderReportHtml(markdown, { title }), "utf8");
  return target;
}

/**
 * Last resort when the lead never calls write_report -- it hit the iteration cap,
 * was stopped by the budget, or simply ended its turn talking about a report it
 * never wrote.
 *
 * The fan-out is where nearly all the money goes, so losing those findings
 * because synthesis failed is the worst outcome available. This writes the raw
 * material instead: what the lead was handed, and whatever it managed to say.
 *
 * Returns the path written, or null when there was genuinely nothing to save --
 * a file claiming to be a salvage of nothing is worse than no file.
 */
export async function writeSalvageReport({ question, reason, leadTexts = [], fanoutTexts = [] }) {
  const findings = fanoutTexts.filter((text) => text?.trim());
  const prose = leadTexts.filter((text) => text?.trim());
  if (findings.length === 0 && prose.length === 0) return null;

  const body = [
    `# Salvaged research — ${question}`,
    "",
    "> **This is not a finished report.** The lead agent ended without calling",
    "> `write_report`, so this file is the raw material the run produced rather",
    "> than a synthesis of it. Nothing below has been cross-checked between",
    "> facets, and claims may be contradictory, incomplete, or unsupported.",
    "",
    `- Reason: ${reason}`,
    `- Written: ${new Date().toISOString()}`,
    "",
  ];

  if (findings.length > 0) {
    body.push(
      "## Fan-out findings",
      "",
      "Verbatim, exactly as the lead received them — including any quote-check",
      "and unverified-URL warnings the fan-out attached.",
      "",
      findings.join("\n\n---\n\n"),
      "",
    );
  } else {
    body.push("## Fan-out findings", "", "_None — no fan-out completed._", "");
  }

  if (prose.length > 0) {
    body.push(
      "## Lead agent output",
      "",
      "Unsynthesized, and possibly cut off mid-thought.",
      "",
      prose.join("\n\n---\n\n"),
      "",
    );
  }

  return writeReport(`salvage ${question}`, body.join("\n"));
}

/**
 * Built per run so the caller can learn what was written. The lead's own reply
 * is not a reliable record -- it may claim a path it never produced.
 *
 * `getEvidence` supplies everything the subagents returned. Quotes in the draft
 * are checked against it before anything reaches disk: the lead's one obligation
 * with a quote is to copy it unchanged, and measured across two real reports
 * roughly one quote in five did not survive synthesis verbatim. The check is
 * pure string containment in memory -- no network, no cost, milliseconds.
 *
 * A rejection returns the offending quotes so the lead can fix them and call
 * again. After MAX_QUOTE_REJECTIONS it writes anyway with the bad quotes
 * annotated: a lead that cannot satisfy the gate must not be able to spend the
 * whole budget looping, and a flagged report beats no report.
 */
const MAX_QUOTE_REJECTIONS = 2;

export function createReportTool({ getEvidence = () => "" } = {}) {
  const written = [];
  const rejections = [];

  const tool = betaTool({
    name: "write_report",
    description:
      "Save the finished report to disk as Markdown. Call this exactly once, after you have " +
      "synthesized the subagent findings. This is the deliverable — a report that is only " +
      "described in conversation has not been delivered. Every quoted passage must be copied " +
      "verbatim from the subagent findings; the tool checks this and will refuse to write if " +
      "a quote does not match.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short descriptive title. Becomes the filename, so keep it plain.",
        },
        markdown: {
          type: "string",
          description:
            "The complete report in Markdown, including its source links. This is written " +
            "verbatim — do not summarize it here and expand it elsewhere.",
        },
      },
      required: ["title", "markdown"],
      additionalProperties: false,
    },
    run: async ({ title, markdown }) => {
      const evidence = getEvidence() ?? "";
      const bad = evidence ? unsupportedQuotes(markdown, evidence) : [];

      if (bad.length > 0 && rejections.length < MAX_QUOTE_REJECTIONS) {
        rejections.push(bad);
        const list = bad.map((q, i) => `${i + 1}. "${q}"`).join("\n");
        return (
          `NOT WRITTEN — ${bad.length} quoted passage(s) do not appear verbatim in the ` +
          `subagent findings:\n\n${list}\n\n` +
          `Each of these must either be corrected to match the findings exactly, character ` +
          `for character, or removed along with the claim resting on it. Do not paraphrase ` +
          `inside quotation marks. Fix them and call write_report again.`
        );
      }

      let body = markdown;
      if (bad.length > 0) {
        // Gave the lead its chances; ship it, but never silently.
        body =
          `> **Quote check failed.** ${bad.length} quoted passage(s) below could not be ` +
          `matched against the subagent findings after ${MAX_QUOTE_REJECTIONS} correction ` +
          `attempts. Treat every quotation in this report as unverified:\n>\n` +
          bad.map((q) => `> - "${q}"`).join("\n") +
          `\n\n---\n\n${markdown}`;
      }

      const target = await writeReport(title, body);
      written.push(target);
      return (
        `Report written to ${path.relative(process.cwd(), target)} (${body.length} chars).` +
        (bad.length > 0 ? ` ${bad.length} unverified quote(s) were annotated in the file.` : "")
      );
    },
  });

  return { tool, written, rejections };
}
