import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (process.argv.includes("--help")) {
  console.log("Checks mutable source content against source-manifest.json without writing files.");
  console.log("Usage: node docs/mcp/check-source-drift.mjs [manifest-path]");
  process.exit(0);
}

const manifestPath = process.argv[2] ?? fileURLToPath(new URL("./source-manifest.json", import.meta.url));
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const sources = manifest.sources.filter(
  (source) => ["Cloudflare", "OpenAI", "Anthropic", "Cursor", "Microsoft"].includes(source.publisher) && source.pinnedVersion.startsWith("accessed-"),
);
let driftDetected = false;

for (const source of sources) {
  try {
    const response = await fetch(source.url, { headers: { accept: "text/markdown" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentSha256 = createHash("sha256").update(await response.text()).digest("hex");
    if (contentSha256 === source.contentSha256) {
      console.log(`MATCH ${source.id} ${contentSha256}`);
    } else {
      driftDetected = true;
      console.error(`DRIFT ${source.id} expected=${source.contentSha256 ?? "missing"} actual=${contentSha256}`);
    }
  } catch (error) {
    driftDetected = true;
    console.error(`ERROR ${source.id} ${error.message}`);
  }
}

if (driftDetected) process.exitCode = 1;
