import dotenv from "dotenv";

// Load .env before the Anthropic client is constructed. `override: true` matches
// personal-assistant-agent: the file wins over an inherited shell variable, so a
// stale exported key in the terminal cannot silently take precedence.
dotenv.config({ override: true });

// The empty-key trap: credentials resolve ANTHROPIC_API_KEY -> ANTHROPIC_AUTH_TOKEN
// -> `ant auth login` profile, first match wins -- and an EMPTY string still wins
// its slot. Left blank, you authenticate with an empty key and get a 401 that
// looks nothing like a config problem. Delete it so resolution falls through.
for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
  if (process.env[key] !== undefined && process.env[key].trim() === "") {
    delete process.env[key];
  }
}

/** Which credential source will win, for diagnostics. Never returns the secret. */
export function credentialSource() {
  if (process.env.ANTHROPIC_API_KEY) return "ANTHROPIC_API_KEY";
  if (process.env.ANTHROPIC_AUTH_TOKEN) return "ANTHROPIC_AUTH_TOKEN";
  return "ant auth login profile (or none)";
}
