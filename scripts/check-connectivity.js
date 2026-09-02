// Phase 0 verification: prove auth resolves and the API answers before any
// orchestration exists. If this fails, nothing downstream is worth debugging.
import fs from "node:fs";
import path from "node:path";
import "../src/env.js";
import { credentialSource } from "../src/env.js";
import { client } from "../src/client.js";
import { SUBAGENT_MODEL } from "../src/config.js";
import { collectUsage, formatUsage } from "../src/usage.js";
import { ROOT } from "../src/paths.js";

// The SDK's package.json is not exposed through its `exports` map, so require()
// of it fails. Read it off disk instead. The version matters: several APIs this
// project depends on are beta and version-sensitive.
function sdkVersion() {
  try {
    const pkg = path.join(ROOT, "node_modules", "@anthropic-ai", "sdk", "package.json");
    return JSON.parse(fs.readFileSync(pkg, "utf8")).version;
  } catch {
    return "unknown";
  }
}

console.log(`node         ${process.version}`);
console.log(`sdk          @anthropic-ai/sdk ${sdkVersion()}`);
console.log(`credentials  ${credentialSource()}`);
console.log(`model        ${SUBAGENT_MODEL}`);
console.log("");

// Deliberately the subagent model: it is the cheaper of the two and the one that
// will carry nearly all the traffic, so this also confirms it is enabled for the
// account.
const response = await client.messages.create({
  model: SUBAGENT_MODEL,
  max_tokens: 64,
  messages: [
    { role: "user", content: "Reply with exactly: connectivity ok" },
  ],
});

collectUsage(response.usage, "subagent");

const text = response.content
  .filter((block) => block.type === "text")
  .map((block) => block.text)
  .join("");

console.log(`stop_reason  ${response.stop_reason}`);
console.log(`reply        ${text.trim()}`);
console.log("");
console.log(formatUsage());
