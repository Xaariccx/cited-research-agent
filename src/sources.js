// Extracts the URLs the API actually retrieved this session, so a cited URL can
// be checked against them mechanically. A model can fabricate a plausible URL;
// it cannot fabricate an entry in the server's own tool-result blocks.

// Server-tool errors arrive as HTTP 200 with an error OBJECT where a success
// would carry an ARRAY (web_search) or a result object (web_fetch). Branching on
// that shape is the only way to tell them apart -- there is no exception to catch.

const SEARCH_RESULT_BLOCK = "web_search_tool_result";
const FETCH_RESULT_BLOCK = "web_fetch_tool_result";

export function newSourceIndex() {
  return {
    /** URLs the server actually returned. */
    retrieved: new Set(),
    /** Server-tool failures, e.g. { tool: "web_search", code: "max_uses_exceeded" }. */
    errors: [],
    /** Block types seen, so an unexpected shape shows up instead of being skipped. */
    blockTypes: new Set(),
  };
}

function isErrorContent(content) {
  return (
    content != null &&
    !Array.isArray(content) &&
    typeof content === "object" &&
    typeof content.error_code === "string"
  );
}

function addSearchResults(index, content) {
  // Success: an array of web_search_result, each carrying a url.
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (item && typeof item.url === "string") index.retrieved.add(item.url);
  }
}

function addFetchResult(index, content) {
  // Success: a single web_fetch_result carrying the retrieved url.
  if (Array.isArray(content) || content == null) return;
  if (typeof content.url === "string") index.retrieved.add(content.url);
}

/** Fold one message's content blocks into the index. */
export function indexMessage(index, message) {
  for (const block of message?.content ?? []) {
    index.blockTypes.add(block.type);

    if (block.type !== SEARCH_RESULT_BLOCK && block.type !== FETCH_RESULT_BLOCK) {
      continue;
    }
    const tool = block.type === SEARCH_RESULT_BLOCK ? "web_search" : "web_fetch";

    if (isErrorContent(block.content)) {
      index.errors.push({ tool, code: block.content.error_code });
      continue;
    }
    if (block.type === SEARCH_RESULT_BLOCK) addSearchResults(index, block.content);
    else addFetchResult(index, block.content);
  }
}

// Trailing punctuation is almost never part of a URL in prose, but IS common in
// markdown links and sentence endings. Trim it before comparing.
const URL_PATTERN = /https?:\/\/[^\s<>"'\)\]]+/g;

export function extractCitedUrls(text) {
  const found = new Set();
  for (const match of String(text ?? "").matchAll(URL_PATTERN)) {
    found.add(match[0].replace(/[.,;:]+$/, ""));
  }
  return found;
}

/** Compare host+path, so a tracking query string or trailing slash is not a mismatch. */
function normalize(url) {
  try {
    const u = new URL(url);
    return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}`;
  } catch {
    return url;
  }
}

/**
 * Citations the model produced that do NOT correspond to anything the server
 * returned. A non-empty result is the fabricated-citation signal.
 */
export function unverifiedCitations(index, text) {
  const retrieved = new Set([...index.retrieved].map(normalize));
  return [...extractCitedUrls(text)].filter((url) => !retrieved.has(normalize(url)));
}
