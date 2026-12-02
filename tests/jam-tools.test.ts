import { describe, expect, test } from "vitest";
import { getJamTool, listJamTools } from "../src/jam/jam-tools";

describe("Jam MCP proxy tool contract", () => {
  test("exposes only the approved read-only Jam tools", () => {
    expect(listJamTools()).toEqual([
      "jam_get_details",
      "jam_get_user_events",
      "jam_get_video_transcript",
      "jam_get_frames",
      "jam_get_console_logs",
      "jam_get_network_requests",
    ]);
  });

  test("maps a local proxy tool to its fixed upstream Jam tool", () => {
    expect(getJamTool("jam_get_console_logs")).toMatchObject({
      upstreamName: "getConsoleLogs",
      readOnly: true,
    });
  });

  test("does not proxy unapproved upstream Jam tools", () => {
    expect(getJamTool("jam_analyze_video")).toBeNull();
    expect(getJamTool("getConsoleLogs")).toBeNull();
  });

  test("guides the model through evidence-first UX audit forensics", () => {
    expect(getJamTool("jam_get_details")?.description).toContain("Use first");
    expect(getJamTool("jam_get_user_events")?.description).toContain("source of truth");
    expect(getJamTool("jam_get_user_events")?.description).toContain("timestamp");
    expect(getJamTool("jam_get_video_transcript")?.description).toContain("only after");
    expect(getJamTool("jam_get_frames")?.description).toContain("overview");
    expect(getJamTool("jam_get_console_logs")?.description).toContain("Only use");
    expect(getJamTool("jam_get_network_requests")?.description).toContain("technical cause");
  });
});
