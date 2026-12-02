import type { AuthenticatedTaskOwner } from "./task-store";

export type McpOwnerAuthenticationProvider = {
  authenticate(request: Request): Promise<McpAuthenticatedOwner | null>;
};

export const MCP_SCOPES = ["tests:dispatch", "runs:read", "runs:cancel", "jam:read"] as const;
export type McpScope = typeof MCP_SCOPES[number];
export type McpAuthenticatedOwner = AuthenticatedTaskOwner & { grantedScopes: McpScope[] };

export type McpOwnerResolution =
  | { kind: "authenticated"; owner: McpAuthenticatedOwner }
  | { kind: "unauthenticated" }
  | { kind: "unavailable" };

/** OAuth integration belongs behind this boundary; no transport identity is an owner. */
export function createMcpOwnerResolver(provider?: McpOwnerAuthenticationProvider) {
  return {
    async resolve(request: Request): Promise<McpOwnerResolution> {
      if (!provider) return { kind: "unavailable" };
      try {
        const owner = await provider.authenticate(request);
        return owner ? { kind: "authenticated", owner } : { kind: "unauthenticated" };
      } catch {
        return { kind: "unavailable" };
      }
    },
  };
}

export function ownerFromOAuthProps(props: unknown): McpAuthenticatedOwner | null {
  if (!props || typeof props !== "object") return null;
  const value = props as { ownerKey?: unknown; grantedScopes?: unknown };
  if (typeof value.ownerKey !== "string" || !Array.isArray(value.grantedScopes)) return null;
  const grantedScopes = value.grantedScopes.filter((scope): scope is McpScope =>
    typeof scope === "string" && (MCP_SCOPES as readonly string[]).includes(scope),
  );
  return grantedScopes.length === value.grantedScopes.length ? { ownerKey: value.ownerKey, grantedScopes } : null;
}
