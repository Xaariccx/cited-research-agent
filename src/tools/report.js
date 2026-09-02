import fs from "node:fs/promises";
import path from "node:path";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { REPORTS_DIR } from "../paths.js";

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
  const file = path.basename(`${slugify(title)}-${stamp}${tail}.md`);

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

  await fs.writeFile(target, markdown.endsWith("\n") ? markdown : `${markdown}\n`, "utf8");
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
 */
export function createReportTool() {
  const written = [];

  const tool = betaTool({
    name: "write_report",
    description:
      "Save the finished report to disk as Markdown. Call this exactly once, after you have " +
      "synthesized the subagent findings. This is the deliverable — a report that is only " +
      "described in conversation has not been delivered.",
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
      const target = await writeReport(title, markdown);
      written.push(target);
      return `Report written to ${path.relative(process.cwd(), target)} (${markdown.length} chars).`;
    },
  });

  return { tool, written };
}
