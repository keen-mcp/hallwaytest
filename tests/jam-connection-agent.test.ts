import { beforeEach, describe, expect, test, vi } from "vitest";

const agent = vi.hoisted(() => ({
  addMcpServer: vi.fn(),
  configureOAuthCallback: vi.fn(),
  removeMcpServer: vi.fn(),
  getMcpServers: vi.fn(),
  scheduleEvery: vi.fn(),
  storage: new Map<string, unknown>(),
}));

vi.mock("agents", () => ({
  Agent: class {
    mcp = { configureOAuthCallback: agent.configureOAuthCallback };
    addMcpServer = agent.addMcpServer;
    removeMcpServer = agent.removeMcpServer;
    getMcpServers = agent.getMcpServers;
    scheduleEvery = agent.scheduleEvery;
    ctx = {
      storage: {
        list: async () => new Map(agent.storage),
        get: async (key: string) => agent.storage.get(key),
        put: async (key: string, value: unknown) => void agent.storage.set(key, value),
        delete: async (key: string) => agent.storage.delete(key),
      },
    };
  },
}));

import { JamConnectionAgent } from "../src/jam/jam-connection-agent";

describe("Jam connection Agent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agent.storage.clear();
    agent.removeMcpServer.mockResolvedValue(undefined);
    agent.addMcpServer.mockResolvedValue({
      id: "jam",
      state: "authenticating",
      authUrl: "https://api.jam.dev/oauth/authorize?state=jam-state",
    });
  });

  test("starts every connector authorization with fresh Jam OAuth state", async () => {
    const connection = new (JamConnectionAgent as unknown as new () => JamConnectionAgent)();
    const response = await connection.onRequest(new Request("https://jam-connection/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        origin: "https://ux-audit-mcp.example.test",
        callbackId: "opaque-callback-id",
      }),
    }));

    expect(agent.configureOAuthCallback).toHaveBeenCalledWith({
      successRedirect: "https://ux-audit-mcp.example.test/jam/oauth/complete/opaque-callback-id",
      errorRedirect: "https://ux-audit-mcp.example.test/jam/oauth/failed/opaque-callback-id",
    });
    expect(agent.removeMcpServer).toHaveBeenCalledWith("jam");
    expect(agent.removeMcpServer.mock.invocationCallOrder[0]).toBeLessThan(
      agent.addMcpServer.mock.invocationCallOrder[0]!,
    );
    expect(agent.addMcpServer).toHaveBeenCalledWith(
      "Jam",
      "https://mcp.jam.dev/mcp",
      {
        id: "jam",
        callbackHost: "https://ux-audit-mcp.example.test",
        callbackPath: "/jam/oauth/callback/opaque-callback-id",
      },
    );
    await expect(response.json()).resolves.toEqual({
      id: "jam",
      state: "authenticating",
      authUrl: "https://api.jam.dev/oauth/authorize?state=jam-state",
    });
  });

  function newAgent() {
    return new (JamConnectionAgent as unknown as new () => JamConnectionAgent)();
  }

  function status(state?: string, tools = 0) {
    return {
      servers: state ? { jam: { state } } : {},
      tools: Object.fromEntries(Array.from({ length: tools }, (_, i) => [`tool-${i}`, {}])),
    };
  }

  test("reports a connection with discovered tools as connected", async () => {
    agent.getMcpServers.mockReturnValue(status("ready", 6));

    const response = await newAgent().onRequest(new Request("https://jam-connection/status"));

    await expect(response.json()).resolves.toEqual({ connected: true, state: "ready", oauth: [] });
  });

  test("reports a stale transport with no tools as not connected", async () => {
    // An expired token still shows the transport as "connected", but no tools are discovered and
    // every call returns Unauthorized, so it must read as not connected.
    agent.getMcpServers.mockReturnValue(status("connected", 0));

    const response = await newAgent().onRequest(new Request("https://jam-connection/status"));

    await expect(response.json()).resolves.toEqual({ connected: false, state: "connected", oauth: [] });
  });

  test("reports no connection without waiting", async () => {
    agent.getMcpServers.mockReturnValue(status());

    const response = await newAgent().onRequest(new Request("https://jam-connection/status"));

    await expect(response.json()).resolves.toEqual({ connected: false, state: "not-connected", oauth: [] });
  });

  test("waits for a coming-up connection to finish discovering tools", async () => {
    // A cold Durable Object can catch the restore still connecting before discovery completes.
    agent.getMcpServers
      .mockReturnValueOnce(status("connecting", 0))
      .mockReturnValueOnce(status("discovering", 0))
      .mockReturnValue(status("ready", 6));

    const response = await newAgent().onRequest(new Request("https://jam-connection/status"));

    await expect(response.json()).resolves.toEqual({ connected: true, state: "ready", oauth: [] });
    expect(agent.getMcpServers.mock.calls.length).toBeGreaterThan(1);
  });

  test("schedules the recurring token refresh on start", async () => {
    const connection = new (JamConnectionAgent as unknown as new () => JamConnectionAgent)();
    await connection.onStart();

    expect(agent.scheduleEvery).toHaveBeenCalledWith(45 * 60, "refreshJamTokens");
  });

  test("refreshes a stored token with its refresh grant and keeps the old refresh token", async () => {
    const tokenKey = "/shared-jam-connection/jam/client-1/token";
    agent.storage.set(tokenKey, { access_token: "old-access", refresh_token: "refresh-1", expires_in: 3600 });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes(".well-known")) return new Response("nope", { status: 404 });
      return Response.json({ access_token: "new-access", expires_in: 3600, token_type: "Bearer" });
    });

    try {
      const connection = new (JamConnectionAgent as unknown as new () => JamConnectionAgent)();
      await connection.refreshJamTokens();

      const tokenCall = fetchMock.mock.calls.find(([input]) => String(input).includes("oauth/token"));
      expect(tokenCall).toBeDefined();
      expect(String(tokenCall![1]?.body)).toContain("grant_type=refresh_token");
      expect(String(tokenCall![1]?.body)).toContain("client_id=client-1");
      expect(agent.storage.get(tokenKey)).toMatchObject({
        access_token: "new-access",
        refresh_token: "refresh-1",
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("leaves the stored token untouched when the refresh request fails", async () => {
    const tokenKey = "/shared-jam-connection/jam/client-2/token";
    const original = { access_token: "still-valid", refresh_token: "refresh-2", expires_in: 3600 };
    agent.storage.set(tokenKey, original);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 400 }));

    try {
      const connection = new (JamConnectionAgent as unknown as new () => JamConnectionAgent)();
      await connection.refreshJamTokens();

      expect(agent.storage.get(tokenKey)).toEqual(original);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
