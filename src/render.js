import { marked } from "marked";

// Reports render to standalone HTML. The lead still writes Markdown -- it does
// that well, and asking it for HTML would cost tokens and invite malformed
// markup -- so the conversion happens here, on write.
//
// Self-contained by design: inline CSS, no webfonts, no scripts. A research
// brief gets mailed, archived and opened offline months later, and a file that
// needs the network to look right is a file that eventually does not.

marked.setOptions({ gfm: true, breaks: false });

const ESCAPE = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ESCAPE[c]);

const STYLES = `
:root {
  color-scheme: light dark;
  --bg: #fbfaf8; --fg: #1a1a1a; --muted: #5c5c5c; --rule: #e2ded8;
  --accent: #8a5a2b; --card: #f4f1ec; --link: #7a4a1f;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #16161a; --fg: #e8e6e3; --muted: #a3a09b; --rule: #2f2f36;
    --accent: #d9a066; --card: #1e1e24; --link: #e0aa70;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; padding: 3rem 1.5rem 5rem; background: var(--bg); color: var(--fg);
  font: 16px/1.65 "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
}
main { max-width: 46rem; margin: 0 auto; }
h1, h2, h3 { font-family: "Segoe UI", -apple-system, system-ui, sans-serif; line-height: 1.25; }
h1 { font-size: 1.95rem; margin: 0 0 .4rem; letter-spacing: -.015em; }
h2 {
  font-size: 1.25rem; margin: 2.75rem 0 .75rem; padding-top: 1.25rem;
  border-top: 1px solid var(--rule);
}
h3 { font-size: 1.02rem; margin: 1.75rem 0 .5rem; color: var(--accent); }
p, li { margin: 0 0 .85rem; }
a { color: var(--link); text-decoration: underline; text-underline-offset: 2px; }
a:hover { text-decoration-thickness: 2px; }
strong { font-weight: 650; }
ul, ol { padding-left: 1.35rem; }
li::marker { color: var(--muted); }
blockquote {
  margin: 1.25rem 0; padding: .85rem 1.1rem; background: var(--card);
  border-left: 3px solid var(--accent); border-radius: 0 4px 4px 0;
}
blockquote p:last-child { margin-bottom: 0; }
code {
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: .89em;
  background: var(--card); padding: .12em .35em; border-radius: 3px;
}
pre { background: var(--card); padding: 1rem; border-radius: 5px; overflow-x: auto; }
pre code { background: none; padding: 0; }
/* Wide tables scroll inside their own box rather than forcing the page sideways. */
.table-wrap { overflow-x: auto; margin: 1.25rem 0; }
table { border-collapse: collapse; width: 100%; font-size: .93rem; }
th, td { text-align: left; padding: .5rem .7rem; border-bottom: 1px solid var(--rule); }
th { font-family: "Segoe UI", system-ui, sans-serif; font-size: .82rem; text-transform: uppercase;
     letter-spacing: .04em; color: var(--muted); }
hr { border: 0; border-top: 1px solid var(--rule); margin: 2.5rem 0; }
.meta {
  font-family: "Segoe UI", system-ui, sans-serif; font-size: .8rem; color: var(--muted);
  margin: 0 0 2.5rem; padding-bottom: 1.25rem; border-bottom: 1px solid var(--rule);
}
@media print {
  body { background: #fff; color: #000; padding: 0; font-size: 11pt; }
  h2 { page-break-after: avoid; }
  blockquote, table { page-break-inside: avoid; }
  a { color: #000; }
}
`;

/** Markdown -> a standalone HTML document. */
export function renderReportHtml(markdown, { title, generatedAt = new Date() } = {}) {
  const body = marked.parse(String(markdown ?? ""));

  // Let wide tables scroll in their own container instead of breaking the layout.
  const withScrollableTables = body.replace(
    /<table>[\s\S]*?<\/table>/g,
    (t) => `<div class="table-wrap">${t}</div>`,
  );

  // Prefer the document's own H1 over the filename-derived title.
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(body);
  const docTitle = h1 ? h1[1].replace(/<[^>]+>/g, "").trim() : (title ?? "Research report");

  const stamp = generatedAt.toISOString().slice(0, 16).replace("T", " ");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(docTitle)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>
<p class="meta">Research brief · generated ${escapeHtml(stamp)} UTC</p>
${withScrollableTables}
</main>
</body>
</html>
`;
}
