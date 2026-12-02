import { describe, expect, test } from "vitest";
import { createMcpOwnerResolver } from "../src/mcp/owner-auth";

describe("MCP owner authentication boundary", () => {
  test("returns unavailable until an OAuth provider is configured", async () => {
    const resolver = createMcpOwnerResolver();
    await expect(resolver.resolve(new Request("https://example.test/mcp"))).resolves.toEqual({ kind: "unavailable" });
  });

  test("keeps identities supplied by the configured provider distinct", async () => {
    const resolver = createMcpOwnerResolver({
      authenticate: async (request) => request.headers.get("authorization") === "Bearer owner-a"
        ? { ownerKey: "11111111-1111-4111-8111-111111111111" }
        : null,
    });

    await expect(resolver.resolve(new Request("https://example.test/mcp", { headers: { authorization: "Bearer owner-a" } })))
      .resolves.toEqual({ kind: "authenticated", owner: { ownerKey: "11111111-1111-4111-8111-111111111111" } });
    await expect(resolver.resolve(new Request("https://example.test/mcp"))).resolves.toEqual({ kind: "unauthenticated" });
  });
});
