import Anthropic from "@anthropic-ai/sdk";
import { MAX_RETRIES, REQUEST_TIMEOUT_MS } from "./config.js";

// A bare `new Anthropic()` resolves credentials in this order, first match wins:
//   ANTHROPIC_API_KEY -> ANTHROPIC_AUTH_TOKEN -> an `ant auth login` OAuth profile
//
// An *empty* ANTHROPIC_API_KEY still wins its slot, which is why index.js deletes
// the variable when it is blank instead of leaving it set. Do not pass an apiKey
// here -- that would defeat the profile fallback.
export const client = new Anthropic({
  timeout: REQUEST_TIMEOUT_MS, // milliseconds in the TS/JS SDK
  maxRetries: MAX_RETRIES,
});
