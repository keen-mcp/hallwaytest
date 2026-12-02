import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";

const manifestPath = resolve("docs/mcp/source-manifest.json");
const validatorPath = resolve("docs/mcp/validate-sources.mjs");
const driftCheckerPath = resolve("docs/mcp/check-source-drift.mjs");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("the manifest contains one direct, immutable MCP Apps source", () => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const sourceIds = manifest.sources.map((source: { id: string }) => source.id);
  const appsSource = manifest.sources.find(
    (source: { id: string }) => source.id === "mcp-apps-migration",
  );

  expect(sourceIds).toEqual([
    "mcp-spec-2025-11-25",
    "mcp-schema-2025-11-25",
    "mcp-apps-migration",
    "cloudflare-remote-mcp-server",
    "cloudflare-oauth-client",
    "cloudflare-mcp-authorization",
    "cloudflare-code-mode",
    "openai-mcp-apps-compatibility",
    "cursor-mcp-install-links",
    "vscode-mcp-install-url",
    "claude-code-mcp",
  ]);
  expect(appsSource).toMatchObject({
    publisher: "Model Context Protocol",
    pinnedVersion: "2026-01-26@298e884ec3f02daba085acdb02042d73bd00b355",
    url: "https://github.com/modelcontextprotocol/ext-apps/blob/298e884ec3f02daba085acdb02042d73bd00b355/specification/2026-01-26/apps.mdx",
  });
});

test("mutable vendor sources record fetched-content evidence and claims declare provenance", () => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const mutableVendorSources = manifest.sources.filter(
    (source: { publisher: string }) => ["Cloudflare", "OpenAI"].includes(source.publisher),
  );

  expect(mutableVendorSources).toHaveLength(5);
  for (const source of mutableVendorSources) {
    expect(source.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(source.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  }
  for (const source of manifest.sources) {
    for (const claim of source.claims) {
      expect(claim).toMatchObject({
        id: expect.stringMatching(/^[a-z][a-z0-9-]*$/),
        text: expect.any(String),
        sourceIds: expect.arrayContaining([source.id]),
      });
    }
  }
});

test("the drift checker exposes a read-only command interface", () => {
  const result = spawnSync(process.execPath, [driftCheckerPath, "--help"], {
    encoding: "utf8",
  });

  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Checks mutable source content against source-manifest.json without writing files.");
});

test("the validator rejects malformed source metadata and citations", () => {
  const directory = mkdtempSync(join(tmpdir(), "mcp-source-manifest-"));
  temporaryDirectories.push(directory);
  const invalidManifestPath = join(directory, "manifest.json");
  const invalidGuidePath = join(directory, "guide.md");

  writeFileSync(
    invalidManifestPath,
    JSON.stringify({
      manifestVersion: 1,
      sources: [
        {
          id: "Bad_ID",
          scope: "platform",
          publisher: "Cloudflare",
          title: "Example source",
          url: "http://example.com",
          pinnedVersion: "accessed-2026-07-15",
          claims: [{ id: "bad-claim", text: "", sourceIds: [] }],
        },
        {
          id: "invalid-pin-source",
          scope: "core",
          publisher: "Example",
          title: "Invalid pin source",
          url: "https://example.com",
          pinnedVersion: "latest",
          claims: [{ id: "invalid-pin-claim", text: "Example.", sourceIds: ["invalid-pin-source"] }],
        },
      ],
    }),
  );
  writeFileSync(invalidGuidePath, "<!-- source:unknown-source -->\n");

  const result = spawnSync(process.execPath, [
    validatorPath,
    invalidManifestPath,
    invalidGuidePath,
  ], { encoding: "utf8" });

  expect(result.status).toBe(1);
  expect(result.stderr).toContain("invalid source id: Bad_ID");
  expect(result.stderr).toContain("invalid scope for Bad_ID");
  expect(result.stderr).toContain("source URL must use HTTPS: Bad_ID");
  expect(result.stderr).toContain("invalid pinnedVersion for invalid-pin-source");
  expect(result.stderr).toContain("claims must have unique IDs, non-empty text, and sourceIds: Bad_ID");
  expect(result.stderr).toContain("mutable vendor source must include contentSha256: Bad_ID");
  expect(result.stderr).toContain("mutable vendor source must include retrievedAt: Bad_ID");
  expect(result.stderr).toContain("guide cites unknown source: unknown-source");
});
