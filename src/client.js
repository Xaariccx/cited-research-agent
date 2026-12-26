import net from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { MAX_RETRIES, REQUEST_TIMEOUT_MS } from "./config.js";

// A bare `new Anthropic()` resolves credentials in this order, first match wins:
//   ANTHROPIC_API_KEY -> ANTHROPIC_AUTH_TOKEN -> an `ant auth login` OAuth profile
//
// An *empty* ANTHROPIC_API_KEY still wins its slot, which is why src/env.js
// (imported first by index.js) deletes the variable when it is blank instead of
// leaving it set. Do not pass an apiKey here -- that would defeat the profile
// fallback.

const PROXY_HOST = "localhost";
const PROXY_PORT = 8787;
const PROXY_URL = `http://${PROXY_HOST}:${PROXY_PORT}`;
const PROXY_CHECK_TIMEOUT_MS = 400;

// Bare TCP connect, not a real HTTP request: fast, works offline, and "is
// something listening on that port" is all we need to decide whether to
// route through it. Deliberately checked once per process start, not
// per-request -- this is a short-lived CLI invocation, not a long-running
// server, so there is no "proxy came back mid-run" case to handle.
function isProxyReachable() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: PROXY_HOST, port: PROXY_PORT });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(PROXY_CHECK_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

const proxyReachable = await isProxyReachable();

// Loud, not silent: sending requests straight to Claude unredacted is the
// opposite of the "fail closed" approach used everywhere else in this
// project's privacy work (router.js, the proxy's own redaction step both
// block rather than proceed unprotected). Proceeding here is a deliberate,
// visible exception -- research-agent's traffic is topical/factual, not
// personal correspondence, so the risk is lower, but it should never be
// invisible when it happens.
if (!proxyReachable) {
  console.warn(
    `[client] WARNING: privacy proxy unreachable at ${PROXY_URL} -- proceeding with DIRECT, UNREDACTED requests to the real Anthropic API.`
  );
}

export const client = new Anthropic({
  timeout: REQUEST_TIMEOUT_MS, // milliseconds in the TS/JS SDK
  maxRetries: MAX_RETRIES,
  ...(proxyReachable ? { baseURL: PROXY_URL } : {}),
});
