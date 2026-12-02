import { Agent } from "agents";
import { createJamCallbackUrls } from "./jam-oauth";
import { JAM_TOOLS } from "./jam-tools";

const JAM_MCP_URL = "https://mcp.jam.dev/mcp";
const JAM_SERVER_ID = "jam";
const JAM_OAUTH_DISCOVERY_URL = "https://mcp.jam.dev/.well-known/oauth-authorization-server";
const JAM_TOKEN_ENDPOINT_FALLBACK = "https://api.jam.dev/oauth/token";

// Jam access tokens live 60 minutes, and neither the agents SDK nor the MCP transport refreshes
// an established session on its own — the stored refresh token just sits unused while the
// connection dies. Refresh proactively, comfortably inside the one-hour TTL.
const TOKEN_REFRESH_INTERVAL_SECONDS = 45 * 60;

type StoredOAuthTokens = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
};

// States that will never yield a working connection on their own, so status must not wait on
// them: OAuth is needed, the transport failed, or nothing is connected. Everything else is a
// coming-up state worth a brief wait for tool discovery to complete.
const DEAD_STATES = new Set(["authenticating", "failed", "not-connected"]);

type ConnectRequest = {
  origin?: unknown;
  callbackId?: unknown;
};

type ToolRequest = {
  upstreamName?: unknown;
  arguments?: unknown;
};

// This Durable Object owns the upstream OAuth tokens and MCP session for one local owner.
export class JamConnectionAgent extends Agent<Env> {
  async onStart(): Promise<void> {
    // Idempotent: one schedule row no matter how often the Durable Object wakes.
    await this.scheduleEvery(TOKEN_REFRESH_INTERVAL_SECONDS, "refreshJamTokens");
  }

  // Invoked by the scheduler; public because agents calls schedule callbacks by name.
  async refreshJamTokens(): Promise<void> {
    const entries = await this.ctx.storage.list<StoredOAuthTokens>();
    for (const [key, tokens] of entries) {
      if (!key.endsWith("/token")) continue;
      const outcome = await this.refreshOneToken(key, tokens);
      console.log(`[jam-refresh] ${outcome} client=${clientIdFromTokenKey(key)}`);
    }
  }

  private async refreshOneToken(tokenKey: string, tokens: StoredOAuthTokens): Promise<string> {
    if (!tokens?.refresh_token) return "skipped-no-refresh-token";
    const clientId = clientIdFromTokenKey(tokenKey);
    if (!clientId) return "skipped-no-client-id";

    try {
      const response = await fetch(await jamTokenEndpoint(), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: clientId,
        }),
      });
      if (!response.ok) return `failed-${response.status}`;

      const fresh = await response.json() as StoredOAuthTokens;
      if (typeof fresh.access_token !== "string" || fresh.access_token.length === 0) return "failed-empty-token";
      // The transport reads tokens from storage on every request, so saving is all it takes for
      // the live connection to pick the new access token up. Keep the old refresh token unless
      // the server rotated it.
      await this.ctx.storage.put(tokenKey, {
        ...tokens,
        ...fresh,
        refresh_token: fresh.refresh_token ?? tokens.refresh_token,
      });
      return "refreshed";
    } catch {
      return "failed-network";
    }
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/connect") return this.startConnection(request);
    if (request.method === "POST" && url.pathname === "/tool") return this.callTool(request);
    if (request.method === "GET" && url.pathname === "/status") return this.reportStatus();
    return new Response("Not found", { status: 404 });
  }

  private async startConnection(request: Request): Promise<Response> {
    const body = await request.json<ConnectRequest>().catch(() => null);
    if (!body || typeof body.origin !== "string" || typeof body.callbackId !== "string") {
      return new Response("Invalid Jam connection request", { status: 400 });
    }

    let callbackUrls;
    try {
      callbackUrls = createJamCallbackUrls(body.origin, body.callbackId);
    } catch {
      return new Response("Invalid Jam callback", { status: 400 });
    }

    this.mcp.configureOAuthCallback({
      successRedirect: callbackUrls.successUrl,
      errorRedirect: callbackUrls.errorUrl,
    });
    await this.removeMcpServer(JAM_SERVER_ID);
    const result = await this.addMcpServer("Jam", JAM_MCP_URL, {
      id: JAM_SERVER_ID,
      callbackHost: body.origin,
      callbackPath: new URL(callbackUrls.callbackUrl).pathname,
    });

    return Response.json(result);
  }

  private async reportStatus(): Promise<Response> {
    // A cold Durable Object restores the saved Jam connection asynchronously (in the SDK's
    // onStart), so the first status read after waking can catch it mid-handshake and wrongly
    // report a connected account as disconnected. Give an in-progress restore a brief window to
    // settle. Ready and genuinely-disconnected states fall through immediately, so the warm path
    // pays no latency.
    // "Connected" is measured by discovered tools, not transport state: a stale/expired token
    // still shows the transport as "connected" but every call returns Unauthorized and no tools
    // are discovered. Wait briefly while a coming-up connection finishes discovery.
    const snapshot = () => {
      const mcp = this.getMcpServers();
      return { state: mcp.servers[JAM_SERVER_ID]?.state, tools: Object.keys(mcp.tools ?? {}).length };
    };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const { state, tools } = snapshot();
      if (tools > 0 || !state || DEAD_STATES.has(state)) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const { state, tools } = snapshot();
    const oauth = await this.describeStoredTokens();
    console.log(`[jam-status] state=${state ?? "not-connected"} tools=${tools} oauth=${JSON.stringify(oauth)}`);
    return Response.json({ connected: tools > 0, state: state ?? "not-connected", oauth });
  }

  // TEMPORARY DIAGNOSTIC for the ~2.5h disconnects: reports whether Jam issued a refresh token
  // and the advertised access-token lifetime. Never exposes token values, only their presence.
  private async describeStoredTokens(): Promise<Array<{ hasRefreshToken: boolean; expiresInSeconds: number | null; scope: string | null }>> {
    try {
      const entries = await this.ctx.storage.list();
      const found: Array<{ hasRefreshToken: boolean; expiresInSeconds: number | null; scope: string | null }> = [];
      for (const [key, value] of entries) {
        if (!key.endsWith("/token")) continue;
        const tokens = value as { refresh_token?: unknown; expires_in?: unknown; scope?: unknown };
        found.push({
          hasRefreshToken: typeof tokens.refresh_token === "string" && tokens.refresh_token.length > 0,
          expiresInSeconds: typeof tokens.expires_in === "number" ? tokens.expires_in : null,
          scope: typeof tokens.scope === "string" ? tokens.scope : null,
        });
      }
      return found;
    } catch {
      return [];
    }
  }

  private async callTool(request: Request): Promise<Response> {
    const body = await request.json<ToolRequest>().catch(() => null);
    if (!body || typeof body.upstreamName !== "string" || !isAllowedUpstreamTool(body.upstreamName)) {
      return new Response("Unknown Jam tool", { status: 400 });
    }
    if (!body.arguments || typeof body.arguments !== "object" || Array.isArray(body.arguments)) {
      return new Response("Invalid Jam tool arguments", { status: 400 });
    }

    try {
      return Response.json(await this.mcp.callTool({
        serverId: JAM_SERVER_ID,
        name: body.upstreamName,
        arguments: body.arguments as Record<string, unknown>,
      }));
    } catch {
      return new Response("Jam connection is not ready", { status: 409 });
    }
  }
}

function isAllowedUpstreamTool(name: string): boolean {
  return Object.values(JAM_TOOLS).some((tool) => tool.upstreamName === name);
}

// Token keys look like /<agent-name>/<server-id>/<client-id>/token (see the SDK's
// DurableObjectOAuthClientProvider.keyPrefix).
function clientIdFromTokenKey(tokenKey: string): string | null {
  const segments = tokenKey.split("/");
  return segments.length >= 2 ? segments[segments.length - 2] || null : null;
}

let cachedTokenEndpoint: string | null = null;
async function jamTokenEndpoint(): Promise<string> {
  if (cachedTokenEndpoint) return cachedTokenEndpoint;
  try {
    const response = await fetch(JAM_OAUTH_DISCOVERY_URL);
    if (response.ok) {
      const metadata = await response.json() as { token_endpoint?: unknown };
      if (typeof metadata.token_endpoint === "string" && metadata.token_endpoint.startsWith("https://")) {
        cachedTokenEndpoint = metadata.token_endpoint;
        return cachedTokenEndpoint;
      }
    }
  } catch {
    // fall through to the fixed endpoint
  }
  return JAM_TOKEN_ENDPOINT_FALLBACK;
}
