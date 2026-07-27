import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Resolve relative to this file (src or dist), not process.cwd() —
// the .env file lives at the project root regardless of where the process is launched from.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envPath = path.join(repoRoot, ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

export const config = {
  botToken: process.env.BOT_TOKEN ?? "",
};
