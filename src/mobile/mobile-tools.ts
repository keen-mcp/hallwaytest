/**
 * MCP tools that let a customer's AI audit a mobile app recording the way the jam_* tools audit
 * a Jam capture. Every tool is read-only and scoped to the caller: a session is readable when
 * the caller's app uploaded it, when it is attached to a run the caller requested, or when the
 * caller is an administrator, who sees every recording in the hub anyway.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { MobileSessionRow } from "./ingest";
import { categoryOf, formatVideoTime, pausesOf, readEvents, tToVideoSeconds, type EventCategory, type MobileEvent } from "./events";
import { base64, cachedTranscript, frameAt, MediaUnavailable, transcribe, type FrameSize, type MobileMediaEnv } from "./media";
import { costOf, createMediaUsageStore, DAILY_TRANSCRIPT_SECONDS, type MediaUsage } from "./media-usage";
import { MOBILE_APP_ACCESS_SQL } from "../app/mobile-apps";
import { ADMIN_ROLES } from "./viewer-api";
import { createHubUserStore } from "../hub/user-store";

const sessionId = z.string().regex(/^[A-Za-z0-9-]{8,64}$/).describe("The mobileSessionId from get_usability_result or wait_for_usability_result, or the id at the end of a /sessions/<id> recording link.");
const limit = z.number().int().min(1).max(500).optional().describe("At most this many entries (default 200).");
const fromSeconds = z.number().nonnegative().optional().describe("Only entries at or after this video second.");
const toSeconds = z.number().nonnegative().optional().describe("Only entries at or before this video second.");

/**
 * The one shape every mobile audit is delivered in. It travels in the mobile_get_details result
 * as well as in plan_jam_ux_audit, because an audit started from a bare recording link never
 * calls the planner, while every audit starts with mobile_get_details.
 */
export function mobileReportFormat(viewerUrl: string): string {
  return `Deliver the audit as one Markdown table, in the user's language, with no summary, heading or other text before it. Columns, in this order: # | Priority | Problem | Timecodes | Recommendation | How to verify. Write one row per proven, distinct problem, sorted High, then Medium, then Low. Problem states what went wrong with the concrete values seen. Timecodes lists every moment that proves the row, comma-separated, each as a link [m:ss](${viewerUrl}?t=<seconds>); leave out any problem you cannot link to a moment. Recommendation is one concrete change, and when the cause is unknown it says what to check first. How to verify is an observable check. After the table, add at most two sentences, only to name rows that rest on an assumption or evidence that was unavailable. Recommend only: do not edit code.`;
}

export const MOBILE_TOOLS = {
  list_mobile_apps: {
    title: "List Mobile Apps",
    description: "Lists the mobile apps this account owns or that their owners shared with it, which can record tests with the Hallway Test SDK: name, platform, appKey, and shared: true for an app someone else owns. Call it before create_usability_task with platform ios or android, and pass one of these appKey values. If the list is empty, or the project does not have the SDK yet, call setup_mobile_sdk to add it.",
    inputSchema: {},
  },
  mobile_get_details: {
    title: "Get Mobile Recording Details",
    description: "Use first for every mobile app recording audit. Returns platform, framework (react-native, or native for a Swift app, which has no JavaScript events), device, app version, duration, whether the app crashed, whether screen video and microphone audio were recorded, event counts per category, and the viewer link. Keep the viewer link: every reported timecode must link back to it as <viewerUrl>?t=<seconds>. Times in all mobile_* tools are seconds into the screen video, with paused time removed, so they match the video. The reportFormat field is the required shape of the final audit: follow it exactly.",
    inputSchema: { sessionId },
  },
  mobile_get_user_events: {
    title: "Get Mobile User Events",
    description: "Call right after mobile_get_details. The source of truth for a mobile UX audit: taps, swipes, long presses, scrolls, text input, keyboard, screen and navigation changes, and markers, each with its video time and the tapped view's label or test ID. Use it to prove hesitation (long gaps), wrong turns (back navigation, reopened screens), repeated taps and dead taps. Narrow with fromSeconds/toSeconds once you know where the friction is. Keyboard taps are never recorded, only keyboard.show and keyboard.hide, so a gap while the keyboard is up is typing, not hesitation. In native Swift apps, UIKit screens are named by their view controller class, and SwiftUI screens appear only where the app named them (screen.view_controller with source swiftui).",
    inputSchema: { sessionId, limit, fromSeconds, toSeconds },
  },
  mobile_get_video_transcript: {
    title: "Get Mobile Video Transcript",
    description: "Call only after mobile_get_details shows microphoneAudio. What the tester said while recording, as timed entries in video seconds. Use the tester's words as strong corroborating evidence of confusion and their times as exact timing. A UX claim still needs event or transcript support; never invent a finding from silence. The first call on a recording transcribes it, which takes a few seconds per minute of video.",
    inputSchema: { sessionId },
  },
  mobile_get_frames: {
    title: "Get Mobile Video Frames",
    description: "Screenshots from the screen video. Use after the event log identifies suspected friction. Start with overview: true to orient visually, then request exact seconds (at) or a small window (fromSeconds/toSeconds) around the evidence. At most 12 frames per call. Frames corroborate what was visible but do not replace events; if frames are unavailable, continue from events alone and say visual confirmation was unavailable.",
    inputSchema: {
      sessionId,
      overview: z.boolean().optional().describe("Frames spread evenly over the whole video (default 8)."),
      at: z.array(z.number().nonnegative()).min(1).max(12).optional().describe("Exact video seconds, such as the seconds of events."),
      fromSeconds,
      toSeconds,
      count: z.number().int().min(1).max(12).optional().describe("How many frames, spread evenly over the overview or the window (default 8 for overview, 5 for a window)."),
      size: z.enum(["small", "medium", "large"]).optional().describe("Frame width: small 240 px, medium 480 px (default), large 720 px."),
    },
  },
  mobile_get_errors: {
    title: "Get Mobile Errors",
    description: "JavaScript errors, unhandled rejections, native crashes, error boundaries and main-thread stalls (with ANR flags) during the recording (native Swift apps have only native crashes and stalls), each with its video time. Use it to explain an already-evidenced UX failure, such as a frozen screen or a tap that did nothing, and to report crashes; do not infer user behaviour from it.",
    inputSchema: { sessionId, limit },
  },
  mobile_get_console_logs: {
    title: "Get Mobile Console Logs",
    description: "JavaScript console output and native logs (in native Swift apps: the unified log, Logger and os_log, plus stdout and stderr), each with its video time. Only use after events reveal a suspected technical cause. Filter to the smallest useful level and limit; native logs are noisy.",
    inputSchema: {
      sessionId,
      level: z.enum(["error", "warn", "info", "debug"]).optional().describe("Only entries at this level or more severe."),
      limit,
      fromSeconds,
      toSeconds,
    },
  },
  mobile_get_network_requests: {
    title: "Get Mobile Network Requests",
    description: "HTTP responses, failed requests and WebSocket traffic of the app, each with its video time, method, URL, status and duration. Only use after events reveal a suspected technical cause, such as a spinner that never ends or a submit that does nothing. Filter by statusCode or host to cut noise; do not infer user hesitation from network data alone.",
    inputSchema: {
      sessionId,
      statusCode: z.number().int().min(100).max(599).optional().describe("Only responses with this status; 400 and 500 also match their whole class."),
      host: z.string().min(1).optional().describe("Only requests to this host or its subdomains."),
      limit,
      fromSeconds,
      toSeconds,
    },
  },
} as const;

export type MobileToolName = keyof typeof MOBILE_TOOLS;

type Args = Record<string, any>;
type Loaded =
  | { found: true; session: MobileSessionRow; manifest: Record<string, any> | null; events: Array<MobileEvent & { at: number }> }
  | { found: false; result: CallToolResult };

/** `onMediaUsage` hears about every transcript and frame cut that cost money, and every refusal by the limit. */
export function createMobileTools(env: MobileMediaEnv, ownerKey: string, viewerOrigin: string, options: { onMediaUsage?(usage: MediaUsage): void } = {}) {
  const usage = createMediaUsageStore(env.DB);

  async function spent(kind: MediaUsage["kind"], sessionId: string, seconds: number, frames: number) {
    if (kind !== "limit") await usage.record(ownerKey, sessionId, kind, seconds, frames);
    const transcribedTodaySeconds = await usage.transcribedToday(ownerKey);
    options.onMediaUsage?.({ kind, ownerKey, sessionId, seconds, frames, transcribedTodaySeconds, ...costOf(kind, seconds, frames) });
  }

  // The role comes from hub_users on every call, so a demotion applies to connectors that are
  // already authorized. The legacy users table will not do: it calls every MCP customer an owner.
  async function isAdmin(): Promise<boolean> {
    const account = await createHubUserStore(env.DB).findById(ownerKey);
    return account !== null && ADMIN_ROLES.has(account.role);
  }

  async function readableSession(id: string): Promise<MobileSessionRow | null> {
    if (await isAdmin()) {
      return env.DB.prepare(`-- mobile-tools:session-admin
        SELECT session.* FROM mobile_sessions AS session
        WHERE session.session_id = ? AND session.status = 'completed'`)
        .bind(id)
        .first<MobileSessionRow>();
    }
    return env.DB.prepare(`-- mobile-tools:session
      SELECT session.* FROM mobile_sessions AS session
      WHERE session.session_id = ? AND session.status = 'completed'
        AND (EXISTS (SELECT 1 FROM mobile_apps AS app WHERE app.app_key = session.app_key AND ${MOBILE_APP_ACCESS_SQL})
          OR EXISTS (SELECT 1 FROM mcp_tasks WHERE task_id = session.run_id AND owner_key = ?))`)
      .bind(id, ownerKey, ownerKey, ownerKey)
      .first<MobileSessionRow>();
  }

  async function load(id: string): Promise<Loaded> {
    const session = await readableSession(id);
    if (!session) return { found: false, result: failure(`No finished recording ${id} for this account. Use the mobileSessionId from get_usability_result.`) };
    const manifest = session.manifest_json ? (JSON.parse(session.manifest_json) as Record<string, any>) : null;
    const raw = await readEvents(env, id);
    if (!raw) return { found: false, result: failure("This recording has no event stream.") };
    const hasVideo = Boolean(await env.DB.prepare(`SELECT 1 AS ok FROM mobile_files WHERE session_id = ? AND name = 'screen.mp4' AND status = 'completed'`).bind(id).first());
    const pauses = pausesOf(manifest, raw);
    const videoStartT = hasVideo ? Number(manifest?.videoStartT ?? 0) : 0;
    return { found: true, session, manifest, events: raw.map((e) => ({ ...e, at: tToVideoSeconds(e.t, videoStartT, pauses) })) };
  }

  const viewerUrl = (id: string) => `${viewerOrigin}/sessions/${id}`;

  const handlers: Record<MobileToolName, (args: Args) => Promise<CallToolResult>> = {
    async list_mobile_apps() {
      const { results } = await env.DB.prepare(`-- mobile-tools:apps
        SELECT app.app_key, app.name, app.platform, app.url_scheme, app.owner_user_id FROM mobile_apps AS app
        WHERE app.revoked_at IS NULL AND ${MOBILE_APP_ACCESS_SQL}
        ORDER BY app.owner_user_id <> ?, app.created_at DESC`)
        .bind(ownerKey, ownerKey, ownerKey)
        .all<{ app_key: string; name: string; platform: string | null; url_scheme: string | null; owner_user_id: string }>();
      return ok({
        apps: results.map((row) => ({
          appKey: row.app_key,
          name: row.name,
          platforms: row.platform ? [row.platform] : ["ios", "android"],
          startLink: Boolean(row.url_scheme),
          ...(row.owner_user_id !== ownerKey ? { shared: true } : {}),
        })),
      });
    },

    async mobile_get_details({ sessionId: id }) {
      const loaded = await load(id);
      if (!loaded.found) return loaded.result;
      const { session, manifest, events } = loaded;
      const files = (await env.DB.prepare(`SELECT name, size FROM mobile_files WHERE session_id = ? AND status = 'completed'`).bind(id).all<{ name: string; size: number }>()).results;
      const counts: Partial<Record<EventCategory, number>> = {};
      for (const e of events) counts[categoryOf(e.type)] = (counts[categoryOf(e.type)] ?? 0) + 1;
      const create = JSON.parse(session.create_json) as Record<string, any>;
      return ok({
        sessionId: id,
        viewerUrl: viewerUrl(id),
        platform: session.platform,
        // SDK 0.3.0+ sends app.framework; sessions before that all come from the React Native SDK.
        framework: frameworkOf(manifest?.app ?? create.app),
        device: manifest?.device ?? create.device ?? session.device,
        app: manifest?.app ?? create.app ?? session.app,
        startedAt: session.started_at,
        durationSeconds: session.duration_ms === null ? null : Math.round(session.duration_ms / 100) / 10,
        videoSeconds: events.length ? Math.round(events[events.length - 1].at * 10) / 10 : null,
        crashed: session.crashed === 1,
        screenVideo: files.some((f) => f.name === "screen.mp4"),
        microphoneAudio: manifest?.audio ? Boolean(manifest.audio.enabled ?? manifest.audio.file ?? true) : null,
        pauses: pausesOf(manifest, events).length,
        eventCounts: counts,
        runId: session.run_id,
        taskId: session.task_id,
        reportFormat: mobileReportFormat(viewerUrl(id)),
      });
    },

    async mobile_get_user_events({ sessionId: id, limit: max, fromSeconds: from, toSeconds: to }) {
      const loaded = await load(id);
      if (!loaded.found) return loaded.result;
      const picked = inRange(loaded.events, from, to).filter((e) => {
        const cat = categoryOf(e.type);
        // touch.move floods the log; the gestures carry the meaning.
        return (cat === "touch" && e.type !== "touch.move") || cat === "navigation" || e.type === "marker" || e.type.startsWith("recording.");
      });
      return page(picked, max, (e) => ({ at: formatVideoTime(e.at), seconds: round(e.at), type: e.type, ...compact(e.data) }));
    },

    async mobile_get_video_transcript({ sessionId: id }) {
      const loaded = await load(id);
      if (!loaded.found) return loaded.result;
      if (loaded.manifest?.video?.hasAudio === false) return failure("This recording has no microphone audio: the tester denied the microphone or it was turned off. Continue from events alone.");
      try {
        let transcript = await cachedTranscript(env, id);
        if (!transcript) {
          const seconds = videoSecondsOf(loaded);
          const used = await usage.transcribedToday(ownerKey);
          if (used + seconds > DAILY_TRANSCRIPT_SECONDS) {
            await spent("limit", id, seconds, 0);
            return failure(`This account has used ${minutes(used)} of its ${minutes(DAILY_TRANSCRIPT_SECONDS)} of transcription today, and this recording needs ${minutes(seconds)}. The limit resets at 00:00 UTC. Spoken confirmation is unavailable; continue from events alone.`);
          }
          transcript = await transcribe(env, id, seconds);
          await spent("transcript", id, seconds, 0);
        }
        return ok({
          language: transcript.language,
          entries: transcript.entries.map((e) => ({ at: formatVideoTime(e.seconds), seconds: e.seconds, endSeconds: e.endSeconds, text: e.text })),
          ...(transcript.entries.length ? {} : { note: "No speech was heard in the recording." }),
        });
      } catch (error) {
        return mediaFailure(error, "Spoken confirmation is unavailable");
      }
    },

    async mobile_get_frames({ sessionId: id, overview, at, fromSeconds: from, toSeconds: to, count, size }) {
      const loaded = await load(id);
      if (!loaded.found) return loaded.result;
      const end = Math.max(0, videoSecondsOf(loaded) - 0.5);
      const times = at
        ? at.map((s: number) => Math.min(s, end))
        : spread(Math.min(from ?? 0, end), Math.min(to ?? end, end), count ?? (overview || (from === undefined && to === undefined) ? 8 : 5));
      try {
        const frameSize: FrameSize = size ?? "medium";
        const frames: Array<{ seconds: number; bytes: Uint8Array }> = [];
        let cut = 0;
        try {
          for (const seconds of times) {
            const frame = await frameAt(env, id, seconds, frameSize);
            if (frame.fresh) cut += 1;
            frames.push({ seconds, bytes: frame.bytes });
          }
        } finally {
          if (cut) await spent("frames", id, 0, cut);
        }
        return {
          content: [
            { type: "text", text: `${frames.length} frames from ${viewerUrl(id)}. Each image follows its video time.` },
            ...frames.flatMap(({ seconds, bytes }) => [
              { type: "text" as const, text: `${formatVideoTime(seconds)} (${round(seconds)} s): ${viewerUrl(id)}?t=${round(seconds)}` },
              { type: "image" as const, data: base64(bytes), mimeType: "image/jpeg" },
            ]),
          ],
        };
      } catch (error) {
        return mediaFailure(error, "Visual confirmation is unavailable");
      }
    },

    async mobile_get_errors({ sessionId: id, limit: max }) {
      const loaded = await load(id);
      if (!loaded.found) return loaded.result;
      const picked = loaded.events.filter((e) => categoryOf(e.type) === "error");
      return page(picked, max, (e) => ({ at: formatVideoTime(e.at), seconds: round(e.at), type: e.type, ...compact(e.data, 1500) }));
    },

    async mobile_get_console_logs({ sessionId: id, level, limit: max, fromSeconds: from, toSeconds: to }) {
      const loaded = await load(id);
      if (!loaded.found) return loaded.result;
      const floor = level ? LEVELS.indexOf(level) : LEVELS.length - 1;
      const picked = inRange(loaded.events, from, to).filter((e) => categoryOf(e.type) === "console" && LEVELS.indexOf(levelOf(e)) <= floor);
      return page(picked, max, (e) => ({
        at: formatVideoTime(e.at),
        seconds: round(e.at),
        type: e.type,
        level: levelOf(e),
        message: clip(e.type === "console" ? (e.data?.args ?? []).map(argText).join(" ") : `${e.data?.tag ?? e.data?.subsystem ?? e.data?.stream ?? ""} ${e.data?.message ?? ""}`.trim(), 600),
      }));
    },

    async mobile_get_network_requests({ sessionId: id, statusCode, host, limit: max, fromSeconds: from, toSeconds: to }) {
      const loaded = await load(id);
      if (!loaded.found) return loaded.result;
      const picked = inRange(loaded.events, from, to).filter((e) => {
        if (!(e.type === "network.response" || e.type === "network.error" || e.type.startsWith("ws."))) return false;
        if (statusCode !== undefined) {
          const status = Number(e.data?.status);
          const matches = statusCode % 100 === 0 ? Math.floor(status / 100) === statusCode / 100 : status === statusCode;
          if (!matches) return false;
        }
        if (host) {
          const requestHost = hostOf(e.data?.url);
          if (!requestHost || (requestHost !== host && !requestHost.endsWith(`.${host}`))) return false;
        }
        return true;
      });
      return page(picked, max, (e) => ({
        at: formatVideoTime(e.at),
        seconds: round(e.at),
        type: e.type,
        method: e.data?.method,
        url: clip(String(e.data?.url ?? ""), 400),
        status: e.data?.status,
        durationMs: e.data?.timings?.totalMs,
        ...(e.type === "network.error" ? { error: e.data?.kind ?? e.data?.message } : {}),
        ...(e.type.startsWith("ws.") ? { direction: e.data?.direction, size: e.data?.size } : {}),
      }));
    },
  };

  return {
    async call(name: MobileToolName, args: Args): Promise<CallToolResult> {
      try {
        return await handlers[name](args);
      } catch (error) {
        console.error("mobile tool failed", name, error);
        return failure("Reading the recording failed. Try again.");
      }
    },
  };
}

/** Seconds of screen video: the active duration, or the last event's time when it is unknown. */
function videoSecondsOf(loaded: { session: MobileSessionRow; events: Array<{ at: number }> }): number {
  if (loaded.session.duration_ms) return loaded.session.duration_ms / 1000;
  return loaded.events.length ? loaded.events[loaded.events.length - 1].at : 0;
}

/** `count` times spread evenly from `from` to `to`, both included. */
function spread(from: number, to: number, count: number): number[] {
  if (count === 1 || to <= from) return [round((from + to) / 2)];
  return Array.from({ length: count }, (_, i) => round(from + ((to - from) * i) / (count - 1)));
}

function mediaFailure(error: unknown, consequence: string): CallToolResult {
  if (error instanceof MediaUnavailable) return failure(`${error.message} ${consequence}; continue from events alone.`);
  console.error("mobile media failed", error);
  return failure(`Reading the video failed. ${consequence}; continue from events alone.`);
}

const minutes = (seconds: number) => `${Math.round((seconds / 60) * 10) / 10} min`;

const LEVELS = ["error", "warn", "info", "debug"] as const;
type Level = (typeof LEVELS)[number];

function levelOf(e: MobileEvent): Level {
  const raw = String(e.data?.level ?? (e.type === "log.stdio" && e.data?.stream === "stderr" ? "error" : "info")).toLowerCase();
  if (["error", "fatal", "fault", "assert"].includes(raw)) return "error";
  if (["warn", "warning"].includes(raw)) return "warn";
  if (["debug", "verbose", "trace"].includes(raw)) return "debug";
  return "info";
}

function inRange<T extends { at: number }>(events: T[], from?: number, to?: number): T[] {
  return events.filter((e) => (from === undefined || e.at >= from) && (to === undefined || e.at <= to));
}

function page<T>(events: T[], max: number | undefined, shape: (e: T) => Record<string, unknown>): CallToolResult {
  const size = max ?? 200;
  return ok({ total: events.length, returned: Math.min(size, events.length), truncated: events.length > size, entries: events.slice(0, size).map(shape) });
}

/** An event's data with long values cut, so one event cannot flood the context. */
function compact(data: Record<string, any> | undefined, budget = 600): Record<string, unknown> {
  if (!data) return {};
  const text = JSON.stringify(data);
  return text.length <= budget ? data : { data: `${text.slice(0, budget)}…` };
}

function argText(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object" && (arg as Record<string, unknown>).$type === "Error") {
    return `${(arg as Record<string, unknown>).name}: ${(arg as Record<string, unknown>).message}`;
  }
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function hostOf(url: unknown): string | null {
  try {
    return typeof url === "string" ? new URL(url).hostname : null;
  } catch {
    return null;
  }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
const round = (seconds: number) => Math.round(seconds * 10) / 10;

function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function failure(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** "native" or "react-native": app.framework as the SDK sent it, react-native when it is missing (SDKs before 0.3.0). */
export function frameworkOf(app: unknown): string {
  const framework = app && typeof app === "object" ? (app as Record<string, unknown>).framework : undefined;
  return typeof framework === "string" && framework ? framework : "react-native";
}
