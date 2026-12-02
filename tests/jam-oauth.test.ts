import { describe, expect, test } from "vitest";
import { createJamCallbackUrls } from "../src/jam/jam-oauth";

describe("Jam OAuth callback URLs", () => {
  test("uses an opaque callback ID rather than an owner ID", () => {
    expect(createJamCallbackUrls("https://app.example.test", "opaque-callback-id")).toEqual({
      callbackUrl: "https://app.example.test/jam/oauth/callback/opaque-callback-id",
      successUrl: "https://app.example.test/jam/oauth/complete/opaque-callback-id",
      errorUrl: "https://app.example.test/jam/oauth/failed/opaque-callback-id",
    });
  });

  test("rejects a non-HTTPS application origin", () => {
    expect(() => createJamCallbackUrls("http://app.example.test", "opaque-callback-id")).toThrow("HTTPS");
  });
});
