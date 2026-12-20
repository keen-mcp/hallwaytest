import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { getPlatformProxy } from "wrangler";
import { formatVideoTime, tToVideoSeconds } from "../src/mobile/events";
import { createMcpServer } from "../src/mcp/server";
import { handleMobileIngest } from "../src/mobile/ingest";
import { frameworkOf } from "../src/mobile/mobile-tools";
import { DAILY_TRANSCRIPT_SECONDS, type MediaUsage } from "../src/mobile/media-usage";
import { d1, migratedSqlite } from "./support/sqlite-d1";

const OWNER = "00000000-0000-4000-8000-0000000000aa";
const STRANGER = "00000000-0000-4000-8000-0000000000dd";
const ADMIN = "00000000-0000-4000-8000-0000000000ee";
const HUB_OWNER = "00000000-0000-4000-8000-0000000000ff";
const APP_KEY = "ht_live_tools";
const ORIGIN = "https://mcp.hallwaytest.ai";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ MOBILE_FILES: R2Bucket }>>>;
let sqlite: DatabaseSync;

beforeAll(async () => {
  proxy = await getPlatformProxy<{ MOBILE_FILES: R2Bucket }>({ configPath: "wrangler.toml", persist: false, remoteBindings: false });
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

beforeEach(() => {
  sqlite = migratedSqlite();
  sqlite.prepare("INSERT INTO mobile_apps (app_key, owner_user_id, name, platform, created_at) VALUES (?, ?, 'Shop', 'ios', ?)").run(APP_KEY, OWNER, new Date().toISOString());
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// Video starts at t=1000 ms and pauses from 5000 to 8000 ms, so t=9000 is 5 s into the video.
const EVENTS = [
  { seq: 1, t: 0, type: "recording.start", data: { trigger: "button" } },
  { seq: 2, t: 1000, type: "recording.video_started", data: {} },
  { seq: 3, t: 2000, type: "gesture.tap", data: { x: 10, y: 20, view: { testId: "buy" } } },
  { seq: 4, t: 2100, type: "touch.move", data: { x: 11, y: 21 } },
  { seq: 5, t: 3000, type: "navigation.state", data: { route: { name: "Cart" } } },
  { seq: 6, t: 3500, type: "console", data: { level: "warn", args: ["slow cart"] } },
  { seq: 7, t: 3600, type: "console", data: { level: "debug", args: ["noise"] } },
  { seq: 8, t: 4000, type: "network.response", data: { method: "POST", url: "https://api.shop.example/checkout", status: 502, timings: { totalMs: 900 } } },
  { seq: 9, t: 4100, type: "network.response", data: { method: "GET", url: "https://cdn.other.example/a.png", status: 200 } },
  { seq: 10, t: 9000, type: "error.js", data: { name: "TypeError", message: "x is undefined", fatal: false } },
];

async function upload(appKey = APP_KEY, { durationMs = 9000, video = {} as Record<string, unknown>, events = EVENTS as Array<Record<string, unknown>>, manifest = {} as Record<string, unknown>, device = { os: "ios", model: "iPhone16,1" } as Record<string, unknown> } = {}) {
  const env = { DB: d1(sqlite) as unknown as D1Database, MOBILE_FILES: proxy.env.MOBILE_FILES };
  const call = (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
    handleMobileIngest(new Request(ORIGIN + path, { method, body, headers }), env);
  const sessionId = randomUUID();
  const create = { sessionId, schemaVersion: 1, sdkVersion: "0.1.0", startedAt: "2026-10-11T10:00:00.000Z", device, app: { id: "shop", version: "2.0" } };
  const { uploadToken } = (await (await call("POST", "/v1/sessions", JSON.stringify(create), { "x-ht-app-key": appKey })).json()) as { uploadToken: string };
  const auth = { authorization: `Bearer ${uploadToken}` };
  const files = {
    "events.ndjson.gz": new Uint8Array(gzipSync(events.map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n")),
    "manifest.json": new TextEncoder().encode(JSON.stringify({ sessionId, platform: "ios", durationMs, videoStartT: 1000, pauses: [{ startT: 5000, endT: 8000 }], audio: { enabled: true }, video, ...manifest })),
    "screen.mp4": new Uint8Array([0, 1, 2, 3]),
  };
  for (const [name, data] of Object.entries(files)) {
    await call("PUT", `/v1/sessions/${sessionId}/files/${name}/parts/1`, data, auth);
    await call("POST", `/v1/sessions/${sessionId}/files/${name}/complete`, JSON.stringify({ parts: 1, size: data.length, sha256: sha(data) }), auth);
  }
  await call("POST", `/v1/sessions/${sessionId}/complete`, JSON.stringify({
    endedAt: new Date().toISOString(), durationMs, crashed: false,
    files: Object.entries(files).map(([name, data]) => ({ name, size: data.length, sha256: sha(data) })),
  }), auth);
  return sessionId;
}

/**
 * Media Transformations and Workers AI stand-ins: a cut is text naming what was asked for, and
 * the transcriber hears that text back as one segment two seconds into the audio.
 */
function fakeMedia() {
  const cuts: string[] = [];
  const media = {
    input: (stream: ReadableStream) => {
      void stream.cancel();
      let width = 0;
      const output = (o: MediaTransformationOutputOptions) => ({
        media: async () => {
          const cut = `${o.mode}@${o.time}${o.duration ? `+${o.duration}` : ""}${width ? ` w${width}` : ""}`;
          cuts.push(cut);
          return new Response(cut).body!;
        },
      });
      return { transform: (t: { width?: number }) => ((width = t.width ?? 0), { output }), output };
    },
  };
  const heard: string[] = [];
  const ai = {
    run: async (_model: string, input: { audio: string }) => {
      const text = atob(input.audio);
      heard.push(text);
      return { text, transcription_info: { language: "en" }, segments: [{ start: 2, end: 4.5, text: ` said during ${text} ` }] };
    },
  };
  return { cuts, heard, MEDIA: media as unknown as MediaBinding, AI: ai as unknown as Ai };
}

async function tools(ownerKey = OWNER, scopes: string[] = ["runs:read"], media: { MEDIA?: MediaBinding; AI?: Ai } = {}, onMediaUsage?: (usage: MediaUsage) => void) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({
    ASSETS_URL: "https://ux-audit-mcp.keenmcp.workers.dev",
    DB: d1(sqlite),
    HUB_QA_SEED_ID: "seed",
    TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    MOBILE_FILES: proxy.env.MOBILE_FILES,
    ...media,
  }, { ownerKey, grantedScopes: scopes as never }, { publicOrigin: ORIGIN, onMediaUsage });
  const client = new Client({ name: "mobile-tools-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text: string; data?: string; mimeType?: string }> };
    return { isError: Boolean(result.isError), text: result.content[0].text, content: result.content, json: () => JSON.parse(result.content[0].text) };
  };
  return Object.assign(call, { client });
}

describe("mobile MCP tools", () => {
  test("convert event times to video seconds without paused time", () => {
    const pauses = [{ startT: 5000, endT: 8000 }];
    expect(tToVideoSeconds(2000, 1000, pauses)).toBe(1);
    expect(tToVideoSeconds(6000, 1000, pauses)).toBe(4);
    expect(tToVideoSeconds(9000, 1000, pauses)).toBe(5);
    expect(formatVideoTime(65.25)).toBe("1:05.3");
  });

  test("list the account's live app keys", async () => {
    sqlite.prepare("INSERT INTO mobile_apps (app_key, owner_user_id, name, created_at, revoked_at) VALUES ('ht_old', ?, 'Old', 'now', 'now')").run(OWNER);
    const call = await tools();
    expect((await call("list_mobile_apps")).json()).toEqual({ apps: [{ appKey: APP_KEY, name: "Shop", platforms: ["ios"], startLink: false }] });
  });

  test("describe a recording with its viewer link and event counts", async () => {
    const sessionId = await upload();
    const details = (await (await tools())("mobile_get_details", { sessionId })).json();
    expect(details).toMatchObject({
      sessionId,
      viewerUrl: `${ORIGIN}/sessions/${sessionId}`,
      platform: "ios",
      // No app.framework (an SDK before 0.3.0): the React Native SDK.
      framework: "react-native",
      crashed: false,
      screenVideo: true,
      microphoneAudio: true,
      pauses: 1,
      videoSeconds: 5,
      eventCounts: { session: 2, touch: 2, navigation: 1, console: 2, network: 2, error: 1 },
    });
  });

  test("microphone audio muxed into the video, as the SDKs write it (manifest.audio null)", async () => {
    const call = await tools();
    const withMic = await upload(APP_KEY, { manifest: { audio: null, video: { file: "screen.mp4", hasAudio: true } } });
    expect((await call("mobile_get_details", { sessionId: withMic })).json()).toMatchObject({ microphoneAudio: true });
    const noMic = await upload(APP_KEY, { manifest: { audio: null, video: { file: "screen.mp4", hasAudio: false } } });
    expect((await call("mobile_get_details", { sessionId: noMic })).json()).toMatchObject({ microphoneAudio: false });
    const noVideo = await upload(APP_KEY, { manifest: { audio: null, video: null } });
    expect((await call("mobile_get_details", { sessionId: noVideo })).json()).toMatchObject({ microphoneAudio: null });
  });

  test("name the framework a recording came from", () => {
    expect(frameworkOf({ id: "shop", framework: "native" })).toBe("native");
    expect(frameworkOf({ id: "shop", framework: "react-native" })).toBe("react-native");
    expect(frameworkOf({ id: "shop" })).toBe("react-native");
    expect(frameworkOf(null)).toBe("react-native");
  });

  test("carry the audit's table format to every audit, linked to this recording", async () => {
    const sessionId = await upload();
    const call = await tools();
    const { reportFormat } = (await call("mobile_get_details", { sessionId })).json();
    expect(reportFormat).toContain("# | Priority | Problem | Timecodes | Recommendation | How to verify");
    expect(reportFormat).toContain(`[m:ss](${ORIGIN}/sessions/${sessionId}?t=<seconds>)`);

    const planner = (await call.client.listTools()).tools.find(({ name }) => name === "plan_jam_ux_audit");
    expect(planner?.description).toContain("# | Priority | Problem | Timecodes | Recommendation | How to verify");
    expect(planner?.description).toContain("The precondition does not apply");
  });

  test("return user events with video timecodes, without raw touch moves", async () => {
    const sessionId = await upload();
    const call = await tools();
    const events = (await call("mobile_get_user_events", { sessionId })).json();
    expect(events.entries.map((e: any) => [e.at, e.type])).toEqual([
      ["0:00.0", "recording.start"],
      ["0:00.0", "recording.video_started"],
      ["0:01.0", "gesture.tap"],
      ["0:02.0", "navigation.state"],
    ]);
    expect(events.entries[2].view).toEqual({ testId: "buy" });

    const windowed = (await call("mobile_get_user_events", { sessionId, fromSeconds: 1.5, limit: 1 })).json();
    expect(windowed).toMatchObject({ total: 1, returned: 1, truncated: false, entries: [{ type: "navigation.state" }] });
  });

  test("filter errors, console levels and network requests", async () => {
    const sessionId = await upload();
    const call = await tools();

    expect((await call("mobile_get_errors", { sessionId })).json().entries).toEqual([
      { at: "0:05.0", seconds: 5, type: "error.js", name: "TypeError", message: "x is undefined", fatal: false },
    ]);
    expect((await call("mobile_get_console_logs", { sessionId, level: "warn" })).json().entries.map((e: any) => e.message)).toEqual(["slow cart"]);
    expect((await call("mobile_get_console_logs", { sessionId })).json().total).toBe(2);

    const failed = (await call("mobile_get_network_requests", { sessionId, statusCode: 500 })).json();
    expect(failed.entries).toEqual([{ at: "0:03.0", seconds: 3, type: "network.response", method: "POST", url: "https://api.shop.example/checkout", status: 502, durationMs: 900 }]);
    expect((await call("mobile_get_network_requests", { sessionId, host: "shop.example" })).json().total).toBe(1);
  });

  test("only read the caller's recordings, or ones attached to the caller's runs", async () => {
    const sessionId = await upload();

    const stranger = await tools(STRANGER);
    expect((await stranger("mobile_get_details", { sessionId })).isError).toBe(true);
    expect((await stranger("list_mobile_apps")).json()).toEqual({ apps: [] });

    sqlite.prepare("INSERT INTO mcp_tasks (task_id, owner_key, status, created_at, last_updated_at) VALUES ('run-1', ?, 'completed', 'now', 'now')").run(STRANGER);
    sqlite.prepare("UPDATE mobile_sessions SET run_id = 'run-1' WHERE session_id = ?").run(sessionId);
    expect((await stranger("mobile_get_details", { sessionId })).isError).toBe(false);

    const unscoped = await tools(OWNER, ["tests:dispatch"]);
    expect((await unscoped("mobile_get_details", { sessionId })).text).toContain("Insufficient scope");
  });

  test("read the apps and recordings an owner shared with the caller", async () => {
    const sessionId = await upload();
    sqlite.prepare("INSERT INTO hub_users (id, email, name, role, created_at, updated_at) VALUES (?, 'Guest@x.test', 'Guest', 'user', 'now', 'now')").run(STRANGER);
    sqlite.prepare("INSERT INTO mobile_app_members (app_key, email, invited_by, created_at) VALUES (?, 'guest@x.test', ?, 'now')").run(APP_KEY, OWNER);

    const guest = await tools(STRANGER);
    expect((await guest("list_mobile_apps")).json()).toEqual({ apps: [{ appKey: APP_KEY, name: "Shop", platforms: ["ios"], startLink: false, shared: true }] });
    expect((await guest("mobile_get_details", { sessionId })).isError).toBe(false);

    sqlite.prepare("DELETE FROM mobile_app_members").run();
    expect((await guest("mobile_get_details", { sessionId })).isError).toBe(true);
  });

  test("let administrators read any recording, judged by hub_users and not the legacy users table", async () => {
    const sessionId = await upload();
    const hubUser = sqlite.prepare("INSERT INTO hub_users (id, email, name, role, created_at, updated_at) VALUES (?, ?, 'Someone', ?, 'now', 'now')");
    hubUser.run(ADMIN, "admin@x.test", "admin");
    hubUser.run(HUB_OWNER, "owner@x.test", "owner");
    hubUser.run(STRANGER, "customer@x.test", "user");
    sqlite.prepare("INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, 'legacy@mcp.local', 'MCP Owner', 'owner', 'now', 'now')").run(STRANGER);

    expect((await (await tools(ADMIN))("mobile_get_details", { sessionId })).isError).toBe(false);
    expect((await (await tools(HUB_OWNER))("mobile_get_details", { sessionId })).isError).toBe(false);
    expect((await (await tools(STRANGER))("mobile_get_details", { sessionId })).isError).toBe(true);

    // A demotion takes effect on the connector that is already authorized.
    const admin = await tools(ADMIN);
    sqlite.prepare("UPDATE hub_users SET role = 'user' WHERE id = ?").run(ADMIN);
    expect((await admin("mobile_get_details", { sessionId })).isError).toBe(true);
  });
  test("transcribe the tester's speech a minute at a time, in video seconds, once", async () => {
    const id = await upload(APP_KEY, { durationMs: 130_000 });
    const media = fakeMedia();
    const call = await tools(OWNER, ["runs:read"], media);

    const transcript = (await call("mobile_get_video_transcript", { sessionId: id })).json();

    expect([...media.cuts].sort()).toEqual(["audio@0s+60s", "audio@120s+10s", "audio@60s+60s"]);
    expect(transcript.language).toBe("en");
    expect(transcript.entries).toEqual([
      { at: "0:02.0", seconds: 2, endSeconds: 4.5, text: "said during audio@0s+60s" },
      { at: "1:02.0", seconds: 62, endSeconds: 64.5, text: "said during audio@60s+60s" },
      { at: "2:02.0", seconds: 122, endSeconds: 124.5, text: "said during audio@120s+10s" },
    ]);
    expect((await call("mobile_get_video_transcript", { sessionId: id })).json()).toEqual(transcript);
    expect(media.heard).toHaveLength(3);
  });

  test("return frames as images: an overview, exact seconds, cached per size", async () => {
    const id = await upload();
    const media = fakeMedia();
    const call = await tools(OWNER, ["runs:read"], media);

    const overview = await call("mobile_get_frames", { sessionId: id, overview: true, count: 3, size: "small" });
    expect(overview.isError).toBe(false);
    expect(media.cuts).toEqual(["frame@0.0s w240", "frame@4.3s w240", "frame@8.5s w240"]);
    const images = overview.content.filter((c) => c.type === "image");
    expect(images).toHaveLength(3);
    expect(images[0]).toMatchObject({ mimeType: "image/jpeg", data: btoa("frame@0.0s w240") });
    expect(overview.content[1].text).toBe(`0:00.0 (0 s): ${ORIGIN}/sessions/${id}?t=0`);

    await call("mobile_get_frames", { sessionId: id, at: [4.3, 2.5] });
    await call("mobile_get_frames", { sessionId: id, at: [4.3], size: "small" });
    expect(media.cuts.slice(3)).toEqual(["frame@4.3s w480", "frame@2.5s w480"]);

    await call("mobile_get_frames", { sessionId: id, fromSeconds: 2, toSeconds: 4 });
    expect(media.cuts.slice(5)).toEqual(["frame@2.0s w480", "frame@2.5s w480", "frame@3.0s w480", "frame@3.5s w480", "frame@4.0s w480"].filter((c) => c !== "frame@2.5s w480"));
  });

  test("say what is unavailable instead of guessing", async () => {
    const id = await upload();
    const withoutMedia = await tools();
    const frames = await withoutMedia("mobile_get_frames", { sessionId: id, overview: true });
    expect(frames.isError).toBe(true);
    expect(frames.text).toContain("Visual confirmation is unavailable; continue from events alone");

    const silent = await upload(APP_KEY, { video: { hasAudio: false } });
    const media = fakeMedia();
    const transcript = await (await tools(OWNER, ["runs:read"], media))("mobile_get_video_transcript", { sessionId: silent });
    expect(transcript.isError).toBe(true);
    expect(transcript.text).toContain("no microphone audio");
    expect(media.cuts).toEqual([]);

    const stranger = await tools(STRANGER, ["runs:read"], fakeMedia());
    expect((await stranger("mobile_get_frames", { sessionId: id, overview: true })).isError).toBe(true);
  });
  test("record what costs money, not what comes from the cache, and report it", async () => {
    const id = await upload(APP_KEY, { durationMs: 90_000 });
    const reports: MediaUsage[] = [];
    const call = await tools(OWNER, ["runs:read"], fakeMedia(), (usage) => reports.push(usage));

    await call("mobile_get_video_transcript", { sessionId: id });
    await call("mobile_get_video_transcript", { sessionId: id });
    await call("mobile_get_frames", { sessionId: id, at: [1, 2] });
    await call("mobile_get_frames", { sessionId: id, at: [2, 3] });

    expect(reports.map((r) => [r.kind, r.seconds, r.frames])).toEqual([["transcript", 90, 0], ["frames", 0, 2], ["frames", 0, 1]]);
    expect(reports[0]).toMatchObject({ ownerKey: OWNER, sessionId: id, transcribedTodaySeconds: 90 });
    expect(reports[0].costUsd).toBeCloseTo(0.0007695, 7);
    expect(reports[0].costAfterBetaUsd).toBeCloseTo(0.0457695, 7);
    expect(reports[1]).toMatchObject({ costUsd: 0, costAfterBetaUsd: 0.001 });
    expect(sqlite.prepare("SELECT kind, seconds, frames FROM mobile_media_usage ORDER BY id").all())
      .toEqual([{ kind: "transcript", seconds: 90, frames: 0 }, { kind: "frames", seconds: 0, frames: 2 }, { kind: "frames", seconds: 0, frames: 1 }]);
  });

  test("refuse a transcript past the account's daily limit, which resets each UTC day", async () => {
    const insert = sqlite.prepare("INSERT INTO mobile_media_usage (owner_user_id, session_id, kind, seconds, frames, created_at) VALUES (?, 'old', 'transcript', ?, 0, ?)");
    insert.run(OWNER, DAILY_TRANSCRIPT_SECONDS - 5, new Date().toISOString());
    insert.run(OWNER, 600, "2020-01-01T10:00:00.000Z");
    insert.run(STRANGER, 600, new Date().toISOString());
    const id = await upload();
    const media = fakeMedia();
    const reports: MediaUsage[] = [];

    const refused = await (await tools(OWNER, ["runs:read"], media, (usage) => reports.push(usage)))("mobile_get_video_transcript", { sessionId: id });

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("used 29.9 min of its 30 min of transcription today");
    expect(refused.text).toContain("Spoken confirmation is unavailable");
    expect(media.heard).toEqual([]);
    expect(reports).toEqual([expect.objectContaining({ kind: "limit", seconds: 9, costUsd: 0, transcribedTodaySeconds: DAILY_TRANSCRIPT_SECONDS - 5 })]);
  });
});

describe("mobile MCP tools on Windows recorder sessions", () => {
  const WIN_KEY = "ht_live_win";
  // Video starts at t=1000 ms with no pauses, so t=3000 is 2 s into the video.
  const WIN_EVENTS = [
    { seq: 1, t: 0, type: "recording.start", data: { trigger: "button" } },
    { seq: 2, t: 1000, type: "recording.video_started", data: {} },
    { seq: 3, t: 1100, type: "window.focus", data: { processName: "Game.exe", title: "Game", isTarget: true } },
    { seq: 4, t: 2000, type: "mouse.down", data: { button: "left", x: 960, y: 540, videoX: 0.5, videoY: 0.5, processName: "Game.exe" } },
    { seq: 5, t: 2100, type: "mouse.move", data: { dx: 100, dy: -20, intervalMs: 100 } },
    { seq: 6, t: 2200, type: "mouse.move", data: { dx: -50, dy: 0, intervalMs: 100 } },
    { seq: 7, t: 2500, type: "key.down", data: { key: "W", modifiers: [], repeat: false } },
    { seq: 8, t: 2530, type: "key.down", data: { key: "W", modifiers: [], repeat: true } },
    { seq: 9, t: 3000, type: "key.up", data: { key: "W", heldMs: 500 } },
    { seq: 10, t: 3000, type: "metrics", data: { intervalMs: 1000, captureFps: 30, cpuPct: 20, gpuPct: 60, pid: 42, cpuCores: 16, processName: "Game.exe" } },
    { seq: 11, t: 4000, type: "metrics", data: { intervalMs: 1000, captureFps: 12, cpuPct: 25, gpuPct: 95, pid: 42, cpuCores: 16 } },
    { seq: 12, t: 9000, type: "window.not_responding", data: { pid: 42, processName: "Game.exe" } },
    { seq: 13, t: 12000, type: "window.responding", data: { pid: 42, processName: "Game.exe", durationMs: 8000 } },
    { seq: 14, t: 13000, type: "crash.process", data: { pid: 42, processName: "Game.exe", exitCodeHex: "0xC0000005", reason: "ACCESS_VIOLATION" } },
  ];

  function uploadWindows(capture: Record<string, unknown> = { microphone: true, systemAudio: true, keystrokes: "All" }) {
    return upload(WIN_KEY, {
      durationMs: 14000,
      events: WIN_EVENTS,
      device: { os: "windows", model: "Desktop" },
      manifest: {
        platform: "windows",
        pauses: [],
        audio: undefined,
        video: { file: "screen.mp4", hasAudio: true, captureMode: "window" },
        target: { kind: "window", pid: 42, processName: "Game.exe", title: "Game" },
        capture,
      },
    });
  }

  beforeEach(() => {
    sqlite.prepare("INSERT INTO mobile_apps (app_key, owner_user_id, name, platform, created_at) VALUES (?, ?, 'Game', 'windows', ?)").run(WIN_KEY, OWNER, new Date().toISOString());
  });

  test("describe what the recorder captured, without a mobile framework", async () => {
    const sessionId = await uploadWindows();
    const details = (await (await tools())("mobile_get_details", { sessionId })).json();
    expect(details).toMatchObject({
      platform: "windows",
      framework: null,
      microphoneAudio: true,
      windows: { target: { kind: "window", processName: "Game.exe", title: "Game" }, captureMode: "window", appAudio: true, keystrokes: "All" },
      videoSeconds: 12,
    });
  });

  test("list recordings newest first, filtered by platform and app", async () => {
    const mobile = await upload();
    const windows = await uploadWindows();
    const call = await tools();
    const all = (await call("list_mobile_recordings")).json().recordings.map((r: any) => r.sessionId);
    expect(all.sort()).toEqual([mobile, windows].sort());
    const onlyWindows = (await call("list_mobile_recordings", { platform: "windows" })).json();
    expect(onlyWindows.recordings).toEqual([expect.objectContaining({ sessionId: windows, platform: "windows", app: { appKey: WIN_KEY, name: "Game" }, durationSeconds: 14, crashed: false, viewerUrl: `${ORIGIN}/sessions/${windows}` })]);
    expect((await call("list_mobile_recordings", { appKey: APP_KEY })).json().recordings.map((r: any) => r.sessionId)).toEqual([mobile]);
    expect((await (await tools(STRANGER))("list_mobile_recordings")).json()).toMatchObject({ recordings: [], note: expect.any(String) });
  });

  test("give clicks, keys and window switches as user events, without mouse moves or key repeats", async () => {
    const sessionId = await uploadWindows();
    const events = (await (await tools())("mobile_get_user_events", { sessionId })).json();
    expect(events.entries.map((e: any) => [e.seconds, e.type])).toEqual([
      [0, "recording.start"],
      [0, "recording.video_started"],
      [0.1, "window.focus"],
      [1, "mouse.down"],
      [1.5, "key.down"],
      [2, "key.up"],
    ]);
  });

  test("summarize performance with the moments of the extremes, and sum mouse movement per sample", async () => {
    const sessionId = await uploadWindows();
    const metrics = (await (await tools())("mobile_get_metrics", { sessionId })).json();
    expect(metrics.summary.captureFps).toEqual({ min: 12, minAtSeconds: 3, avg: 21, max: 30, maxAtSeconds: 2, samples: 2 });
    expect(metrics.summary.gpuPct).toMatchObject({ max: 95, maxAtSeconds: 3 });
    expect(metrics.samples[0]).toEqual({ at: "0:02.0", seconds: 2, captureFps: 30, cpuPct: 20, gpuPct: 60, mouseDx: 150, mouseDy: 20 });
    expect(metrics.samples[1]).toMatchObject({ mouseDx: 0, mouseDy: 0 });
    expect(metrics.summary.pid).toBeUndefined();

    const windowed = (await (await tools())("mobile_get_metrics", { sessionId, fromSeconds: 2.5 })).json();
    expect(windowed.samples.map((s: any) => s.seconds)).toEqual([3]);
  });

  test("report crashes and frozen windows as errors, and say there are no console or network logs", async () => {
    const sessionId = await uploadWindows();
    const call = await tools();
    expect((await call("mobile_get_errors", { sessionId })).json().entries.map((e: any) => e.type)).toEqual(["window.not_responding", "window.responding", "crash.process"]);
    for (const tool of ["mobile_get_console_logs", "mobile_get_network_requests"]) {
      const result = (await call(tool, { sessionId })).json();
      expect(result).toMatchObject({ total: 0, entries: [] });
      expect(result.note).toContain("Windows recordings have no");
    }
  });

  test("refuse a transcript without the microphone, and warn that game sound is mixed in", async () => {
    const silent = await uploadWindows({ microphone: false, systemAudio: true, keystrokes: "All" });
    const media = fakeMedia();
    const call = await tools(OWNER, ["runs:read"], media);
    const refused = await call("mobile_get_video_transcript", { sessionId: silent });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("no microphone audio");
    expect(media.heard).toEqual([]);

    const mixed = await uploadWindows();
    const transcript = (await call("mobile_get_video_transcript", { sessionId: mixed })).json();
    expect(transcript.audio).toContain("mixes the tester's microphone with the app or game sound");
  });
});
