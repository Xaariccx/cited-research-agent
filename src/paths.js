import path from "node:path";
import { fileURLToPath } from "node:url";

// __dirname does not exist in ESM. Resolve the repo root from this module's own
// URL so reports land next to the repo, not next to wherever `node` was invoked.
export const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const REPORTS_DIR = path.join(ROOT, "reports");
