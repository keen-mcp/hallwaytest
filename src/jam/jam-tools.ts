import { z } from "zod";

const jamId = z.string().min(1).describe("The Jam recording ID from a jam.dev/c URL.");
const limit = z.number().int().min(1).max(500).optional();

export const JAM_TOOLS = {
  jam_get_details: {
    upstreamName: "getDetails",
    title: "Get Jam Details",
    description: "Use first for every Jam UX audit. Get the recording type, duration, microphone/transcript availability, and canonical share URL. Keep that URL: every reported video timecode must link back to this recording. Do not begin judging UX from Jam's auto-summary.",
    inputSchema: { jamId },
    readOnly: true,
  },
  jam_get_user_events: {
    upstreamName: "getUserEvents",
    title: "Get Jam User Events",
    description: "Call immediately after jam_get_details. This event log is the source of truth for a UX audit: use it to prove hesitation, wrong turns, repeated clicks, and unexercised defaults. Derive a video timestamp base from navigation timestamp minus elapsedMs; typed-event timestamps end a burst, and click events have no timestamp, so bound them between stamped events and mark the result approximate.",
    inputSchema: { jamId, limit },
    readOnly: true,
  },
  jam_get_video_transcript: {
    upstreamName: "getVideoTranscript",
    title: "Get Jam Video Transcript",
    description: "Call only after jam_get_details confirms a microphone transcript exists. Use the tester's words as strong corroborating evidence of confusion and its WebVTT timestamps as exact timing. A UX claim still needs event-log, transcript, or arithmetic support; never invent a finding from silence.",
    inputSchema: { jamId },
    readOnly: true,
  },
  jam_get_frames: {
    upstreamName: "getFrames",
    title: "Get Jam Video Frames",
    description: "Use after the event log identifies suspected friction. Start with overview: true to orient visually, then request a small time window or exact timestamps around the evidence. Frames corroborate what was visible but do not replace DOM events; if frames are unavailable or empty, continue from events alone and say visual confirmation was unavailable.",
    inputSchema: {
      jamId,
      overview: z.boolean().optional(),
      at: z.array(z.number().int().nonnegative()).optional(),
      fromMs: z.number().int().nonnegative().optional(),
      toMs: z.number().int().nonnegative().optional(),
      count: z.number().int().positive().optional(),
      size: z.enum(["small", "medium", "large"]).optional(),
    },
    readOnly: true,
  },
  jam_get_console_logs: {
    upstreamName: "getConsoleLogs",
    title: "Get Jam Console Logs",
    description: "Only use after events reveal a suspected technical cause, such as a stuck submit action. Filter to the smallest useful log level and limit. Use errors to explain an already-evidenced UX failure, not as a substitute for user-behavior evidence or as a source of speculative findings.",
    inputSchema: { jamId, logLevel: z.enum(["error", "warn", "info", "debug", "log"]).optional(), limit },
    readOnly: true,
  },
  jam_get_network_requests: {
    upstreamName: "getNetworkRequests",
    title: "Get Jam Network Requests",
    description: "Only use after events reveal a suspected technical cause, such as a failed page transition or submit action. Filter by status, host, or content type to minimize noise. Use a failed request to explain an already-evidenced UX failure; do not infer user hesitation from network data alone.",
    inputSchema: {
      jamId,
      statusCode: z.number().int().min(100).max(599).optional(),
      contentType: z.string().min(1).optional(),
      host: z.string().min(1).optional(),
      limit,
    },
    readOnly: true,
  },
} as const;

export type JamToolName = keyof typeof JAM_TOOLS;

export function listJamTools(): JamToolName[] {
  return Object.keys(JAM_TOOLS) as JamToolName[];
}

export function getJamTool(name: string) {
  return Object.hasOwn(JAM_TOOLS, name) ? JAM_TOOLS[name as JamToolName] : null;
}
