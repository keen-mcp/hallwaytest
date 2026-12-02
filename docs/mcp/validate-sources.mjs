import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const manifestPath = process.argv[2] ?? fileURLToPath(new URL("./source-manifest.json", import.meta.url));
const guidePath = process.argv[3] ?? fileURLToPath(new URL("./README.md", import.meta.url));
const requiredIds = new Set([
  "mcp-spec-2025-11-25",
  "mcp-schema-2025-11-25",
  "mcp-apps-migration",
  "cloudflare-remote-mcp-server",
  "cloudflare-oauth-client",
  "cloudflare-code-mode",
  "openai-mcp-apps-compatibility",
]);
const scopes = new Set(["core", "extension", "vendor-specific"]);
const sourceIdPattern = /^[a-z][a-z0-9-]*$/;
const pinPattern = /^(?:\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}@[a-f0-9]{40}|commit:[a-f0-9]{40}|accessed-\d{4}-\d{2}-\d{2})$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function validate(manifest, guide) {
  const errors = [];
  const fail = (message) => errors.push(message);

  if (manifest.manifestVersion !== 1 || !Array.isArray(manifest.sources)) {
    fail("manifestVersion must be 1 and sources must be an array");
    return errors;
  }

  const sourcesById = new Map();
  const claimsById = new Map();
  for (const source of manifest.sources) {
    if (!source || typeof source !== "object") {
      fail("each source must be an object");
      continue;
    }
    if (!sourceIdPattern.test(source.id ?? "")) fail(`invalid source id: ${source.id}`);
    if (sourcesById.has(source.id)) fail(`source id must be unique: ${source.id}`);
    sourcesById.set(source.id, source);
    if (!scopes.has(source.scope)) fail(`invalid scope for ${source.id}`);
    if (![source.publisher, source.title].every((value) => typeof value === "string" && value.trim())) {
      fail(`missing source metadata for ${source.id}`);
    }
    if (!pinPattern.test(source.pinnedVersion ?? "")) fail(`invalid pinnedVersion for ${source.id}`);
    if (typeof source.url !== "string" || !/^https:\/\//.test(source.url)) {
      fail(`source URL must use HTTPS: ${source.id}`);
    }
    const claims = source.claims;
    if (!Array.isArray(claims) || claims.length === 0 || claims.some((claim) => !claim || typeof claim !== "object" || !sourceIdPattern.test(claim.id ?? "") || typeof claim.text !== "string" || !claim.text.trim() || !Array.isArray(claim.sourceIds) || claim.sourceIds.length === 0 || claim.sourceIds.some((id) => !sourceIdPattern.test(id)))) {
      fail(`claims must have unique IDs, non-empty text, and sourceIds: ${source.id}`);
    } else {
      for (const claim of claims) {
        if (claimsById.has(claim.id)) fail(`claim id must be unique: ${claim.id}`);
        claimsById.set(claim.id, claim);
      }
    }

    if (["Cloudflare", "OpenAI", "Anthropic", "Cursor", "Microsoft"].includes(source.publisher) && source.pinnedVersion?.startsWith("accessed-")) {
      if (!sha256Pattern.test(source.contentSha256 ?? "")) fail(`mutable vendor source must include contentSha256: ${source.id}`);
      if (!timestampPattern.test(source.retrievedAt ?? "")) fail(`mutable vendor source must include retrievedAt: ${source.id}`);
    }

    const githubCommit = source.url?.match(/github\.com\/[^/]+\/[^/]+\/blob\/([a-f0-9]{40})\//)?.[1];
    if (source.url?.includes("github.com") && !githubCommit) {
      fail(`GitHub source URL must pin a commit: ${source.id}`);
    }
    if (githubCommit && !["commit:" + githubCommit, `${source.pinnedVersion}`].some((pin) => pin.endsWith(githubCommit))) {
      fail(`pinnedVersion must match GitHub commit: ${source.id}`);
    }
  }

  for (const id of requiredIds) {
    if (!sourcesById.has(id)) fail(`missing required source: ${id}`);
  }

  for (const [claimId, claim] of claimsById) {
    for (const sourceId of claim.sourceIds) {
      if (!sourcesById.has(sourceId)) fail(`claim references unknown source: ${claimId} -> ${sourceId}`);
    }
  }

  const citations = [...guide.matchAll(/<!-- source:([^\s]+) -->/g)].map((match) => match[1]);
  for (const id of citations) {
    if (!sourcesById.has(id)) fail(`guide cites unknown source: ${id}`);
  }
  for (const [id, source] of sourcesById) {
    if (citations.filter((citation) => citation === id).length !== 1) {
      fail(`guide must cite source exactly once: ${id}`);
    }
    if (!guide.includes(`(${source.url}) <!-- source:${id} -->`)) {
      fail(`guide citation URL does not match source: ${id}`);
    }
  }

  const claimCitations = [...guide.matchAll(/<!-- claim:([^\s]+) source:([^\s]+) -->/g)].map((match) => ({
    claimId: match[1],
    sourceIds: match[2].split(","),
  }));
  for (const citation of claimCitations) {
    if (!claimsById.has(citation.claimId)) fail(`guide cites unknown claim: ${citation.claimId}`);
  }
  for (const [claimId, claim] of claimsById) {
    const matchingCitations = claimCitations.filter((citation) => citation.claimId === claimId);
    if (matchingCitations.length !== 1) {
      fail(`guide must document claim exactly once: ${claimId}`);
    } else if (matchingCitations[0].sourceIds.join(",") !== claim.sourceIds.join(",")) {
      fail(`guide claim source mapping does not match manifest: ${claimId}`);
    }
  }

  return errors;
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const guide = readFileSync(guidePath, "utf8");
const errors = validate(manifest, guide);

if (errors.length > 0) {
  console.error(errors.map((error) => `MCP source validation failed: ${error}`).join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Validated ${manifest.sources.length} MCP source pins and ${requiredIds.size} required guide citations.`);
}
