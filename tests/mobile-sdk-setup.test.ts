import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, test } from "vitest";
import { createMcpServer } from "../src/mcp/server";
import { IOS_SPM_REPO, latestAndroidSdk, latestIosSdk, latestSdk, mavenFileOf, sdkFileOf, spmTag, type SetupStep } from "../src/mobile/sdk-setup";
import { d1, migratedSqlite } from "./support/sqlite-d1";

const OWNER = "00000000-0000-4000-8000-0000000000aa";
const ORIGIN = "https://mcp.hallwaytest.ai";
const TARBALL = `${ORIGIN}/sdk/hallwaytest-react-native-0.1.0.tgz`;

let sqlite: DatabaseSync;

beforeEach(() => {
  sqlite = migratedSqlite();
});

function addApp(appKey: string, name: string, options: { revoked?: boolean; urlScheme?: string } = {}) {
  sqlite.prepare("INSERT INTO mobile_apps (app_key, owner_user_id, name, platform, url_scheme, created_at, revoked_at) VALUES (?, ?, ?, NULL, ?, ?, ?)")
    .run(appKey, OWNER, name, options.urlScheme ?? null, new Date().toISOString(), options.revoked ? new Date().toISOString() : null);
}

/** A bucket holding these keys, listed two per page so paging is exercised. */
function bucketWith(keys: string[]) {
  return {
    list: async ({ prefix = "", cursor }: { prefix?: string; cursor?: string } = {}) => {
      const matching = keys.filter((key) => key.startsWith(prefix));
      const start = Number(cursor ?? 0);
      const truncated = start + 2 < matching.length;
      return { objects: matching.slice(start, start + 2).map((key) => ({ key })), truncated, cursor: truncated ? String(start + 2) : undefined };
    },
  } as unknown as R2Bucket;
}

type Plan = {
  app: { appKey: string; name: string; created: boolean; urlScheme: string | null };
  sdk: { version: string; url: string };
  recordings: { count: number; lastAt: string | null };
  steps: SetupStep[];
};

async function tool(options: { scopes?: string[]; sdk?: string[]; origin?: string } = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({
    ASSETS_URL: "https://ux-audit-mcp.keenmcp.workers.dev",
    DB: d1(sqlite),
    HUB_QA_SEED_ID: "seed",
    TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    MOBILE_FILES: bucketWith(options.sdk ?? ["sdk/hallwaytest-react-native-0.1.0.tgz"]),
  }, { ownerKey: OWNER, grantedScopes: (options.scopes ?? ["runs:read", "tests:dispatch"]) as never }, { publicOrigin: options.origin ?? ORIGIN });
  const client = new Client({ name: "sdk-setup-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return async (args: Record<string, unknown>) => {
    const result = (await client.callTool({ name: "setup_mobile_sdk", arguments: args })) as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Plan };
    return { isError: Boolean(result.isError), text: result.content[0].text, plan: result.structuredContent! };
  };
}

const step = (plan: Plan, title: string) => plan.steps.find((s) => s.title === title);
const code = (s: SetupStep | undefined) => (s?.changes ?? []).map((c) => c.code).join("\n");
const testerBuild = (plan: Plan) => plan.steps.find((s) => s.title.startsWith("Build for testers"))!;
const checks = (plan: Plan, title: string) => step(plan, title)!.checks!.join("\n");
const LOCKFILE = "Check the lockfile against the CI's package manager";
const SDK_020 = ["sdk/hallwaytest-react-native-0.1.0.tgz", "sdk/hallwaytest-react-native-0.2.0.tgz"];

describe("setup_mobile_sdk", () => {
  test("Expo with expo-router: install, plugin, layout, intent file, check, then ask to rebuild", async () => {
    const call = await tool();
    const result = await call({ framework: "expo", router: "expo-router", entryFile: "src/app/_layout.tsx", appName: "  Shop  ", urlScheme: "shop://", platforms: ["ios"] });

    expect(result.isError).toBe(false);
    const { plan } = result;
    expect(plan.app).toMatchObject({ name: "Shop", created: true, urlScheme: "shop" });
    expect(plan.app.appKey).toMatch(/^ht_live_/);
    const row = sqlite.prepare("SELECT owner_user_id, platform, url_scheme FROM mobile_apps WHERE app_key = ?").get(plan.app.appKey);
    expect(row).toEqual({ owner_user_id: OWNER, platform: "ios", url_scheme: "shop" });
    expect(plan.sdk).toMatchObject({ version: "0.1.0", url: TARBALL });
    expect(plan.recordings).toMatchObject({ count: 0, lastAt: null });

    expect(plan.steps.map((s) => `${s.action} ${s.file ?? s.run}`)).toEqual([
      `run npm install @hallwaytest/react-native@${TARBALL}`,
      expect.stringMatching(/^check /),
      "edit app.json",
      "edit src/app/_layout.tsx",
      "edit src/app/+native-intent.ts",
      "edit eas.json",
      "edit the Jest config",
      expect.stringMatching(/^check /),
      "ask_user npx expo run:ios --device",
      expect.stringMatching(/^ask_user # With EAS:\neas build --profile testers --platform ios\n# Or locally on a Mac:\nnpx expo prebuild -p ios\ncd ios && HALLWAYTEST_IN_RELEASE=1 pod install/),
      expect.stringMatching(/^check /),
    ]);
    const layout = step(plan, "Start the SDK and add the record button")!;
    expect(code(layout)).toContain(`endpoint: '${ORIGIN}'`);
    expect(code(layout)).toContain(`appKey: '${plan.app.appKey}'`);
    expect(code(layout)).toContain("trackNavigation(navigationRef, { router: 'expo-router' })");
    expect(layout.changes!.at(-1)!.where).toMatch(/Stack, Slot, Tabs, ThemeProvider/);
    expect(layout.keep).toMatch(/early returns/);
    expect(code(step(plan, "Add the config plugin"))).toBe('"@hallwaytest/react-native"');
    expect(step(plan, "Add the config plugin")!.note).toContain("app.config.ts");
    expect(step(plan, "Keep expo-router away from Hallway Test links")!.ifMissing).toContain("isHallwayTestUrl(path) ? null : path");
    expect(step(plan, "Check the setup")!.checks!.join("\n")).toContain("npx expo config --type public --json");
    expect(testerBuild(plan).title).toBe("Build for testers (TestFlight)");
    expect(plan.steps.at(-1)!.title).toBe("Check the first tester build");
    expect(step(plan, LOCKFILE)!.checks!.join("\n")).toContain("npx npm@<CI npm version> ci --dry-run");

    // The text content carries the same plan for clients that only read text, and for a human.
    expect(result.text).toContain(`npm install @hallwaytest/react-native@${TARBALL}`);
    expect(result.text).toContain("Rebuild the native app (ask the user first)");
    expect(result.text).toContain(`appKey: '${plan.app.appKey}'`);
  });

  test("Expo with React Navigation tracks the existing NavigationContainer", async () => {
    addApp("ht_live_one", "One", { urlScheme: "one" });
    const { plan } = await (await tool())({ framework: "expo", router: "react-navigation", appKey: "ht_live_one", packageManager: "yarn" });

    expect(plan.steps[0].run).toBe(`yarn add @hallwaytest/react-native@${TARBALL}`);
    const entry = step(plan, "Start the SDK and add the record button")!;
    expect(entry.file).toMatch(/^App\.tsx/);
    expect(code(entry)).toContain("import { useNavigationContainerRef } from '@react-navigation/native';");
    expect(code(entry)).toContain("ref={navigationRef}");
    expect(code(entry)).toContain("HallwayTest.trackNavigation(navigationRef)");
    expect(plan.steps.some((s) => s.file?.includes("+native-intent"))).toBe(false);
    expect(step(plan, "Rebuild the native app")!.run).toBe("npx expo run:ios --device\nnpx expo run:android");
    expect(testerBuild(plan).run).toContain("eas build --profile testers --platform all");
    expect(step(plan, LOCKFILE)!.checks!.join("\n")).toContain("install --frozen-lockfile");
  });

  test("bare React Native on iOS only: Info.plist, then pod install and the build behind ask_user", async () => {
    addApp("ht_live_old", "Old", { revoked: true });
    addApp("ht_live_one", "One");
    sqlite.prepare("INSERT INTO mobile_sessions (session_id, app_key, owner_user_id, status, create_json, upload_token, created_at, updated_at, completed_at) VALUES ('s1', 'ht_live_one', ?, 'completed', '{}', 'h', ?, ?, ?)")
      .run(OWNER, new Date().toISOString(), new Date().toISOString(), "2026-10-12T10:00:00.000Z");

    const { plan } = await (await tool())({ framework: "react-native", platforms: ["ios"], urlScheme: "one" });

    expect(plan.app).toMatchObject({ appKey: "ht_live_one", created: false, urlScheme: "one" });
    expect(plan.recordings).toMatchObject({ count: 1, lastAt: "2026-10-12T10:00:00.000Z" });
    expect(plan.steps.map((s) => s.action)).toEqual(["run", "check", "edit", "edit", "edit", "check", "ask_user", "ask_user", "check"]);
    expect(plan.steps[2]).toMatchObject({ title: "Add the microphone text on iOS", file: expect.stringContaining("Info.plist") });
    expect(plan.steps.some((s) => s.file === "app.json")).toBe(false);
    expect(step(plan, "Check the setup")!.checks!.join("\n")).toContain("NSMicrophoneUsageDescription");
    expect(step(plan, "Rebuild the native app")!.run).toBe("cd ios && pod install && cd ..\nnpx react-native run-ios --device");
    expect(testerBuild(plan).run).toBe("cd ios && HALLWAYTEST_IN_RELEASE=1 pod install && cd ..\n# then Product > Archive in Xcode and upload to TestFlight");
    expect(step(plan, "Check the setup")!.checks!.join("\n")).toContain('HALLWAYTEST_IN_RELEASE=1 npx react-native config: dependencies["@hallwaytest/react-native"].platforms.ios."configurations" lists "Release"');
    expect(JSON.stringify(plan)).not.toContain("android");
  });

  test("sets up tester builds by default for iOS, where testers install from TestFlight", async () => {
    addApp("ht_live_one", "One");
    const call = await tool();
    const testerSteps = (plan: Plan) => plan.steps.filter((s) => s.file === "eas.json" || s.title.startsWith("Build for testers") || s.title === "Check the first tester build");

    const ios = (await call({ framework: "expo", platforms: ["ios"], appKey: "ht_live_one" })).plan;
    const eas = step(ios, "Mark the tester build in eas.json")!;
    expect(eas).toMatchObject({ action: "edit", file: "eas.json", onlyIf: expect.stringContaining("builds with EAS") });
    expect(JSON.parse(eas.ifMissing!).build.testers.env).toEqual({ HALLWAYTEST_IN_RELEASE: "1" });
    expect(testerBuild(ios).run).toBe([
      "# With EAS:",
      "eas build --profile testers --platform ios",
      "# Or locally on a Mac:",
      "npx expo prebuild -p ios",
      "cd ios && HALLWAYTEST_IN_RELEASE=1 pod install && cd ..",
      "# then Product > Archive in Xcode and upload to TestFlight",
    ].join("\n"));
    expect(testerBuild(ios).note).toContain("run pod install again without the variable before archiving for the App Store");
    const checks = step(ios, "Check the setup")!.checks!.join("\n");
    expect(checks).toContain('HALLWAYTEST_IN_RELEASE=1 npx expo-modules-autolinking react-native-config --platform ios --json: dependencies["@hallwaytest/react-native"].platforms.ios."configurations" lists "Release"');
    expect(checks).toContain("its own react-native.config.js");
    expect(checks).toContain('add "Release" to ios.configurations');

    // Debug builds only, when the user says so for iOS, and by default for Android.
    const optedOut = (await call({ framework: "expo", platforms: ["ios"], appKey: "ht_live_one", testerBuilds: false })).plan;
    expect(testerSteps(optedOut)).toEqual([]);
    expect(step(optedOut, "Check the setup")!.checks!.join("\n")).not.toContain("HALLWAYTEST_IN_RELEASE");
    const androidOnly = (await call({ framework: "react-native", platforms: ["android"], appKey: "ht_live_one" })).plan;
    expect(testerSteps(androidOnly)).toEqual([]);

    const bare = (await call({ framework: "react-native", platforms: ["android"], appKey: "ht_live_one", testerBuilds: true })).plan;
    expect(testerBuild(bare)).toMatchObject({ title: "Build for testers (Play internal testing)", run: "cd android && HALLWAYTEST_IN_RELEASE=1 ./gradlew bundleRelease && cd .." });
    expect(bare.steps.some((s) => s.run?.includes("pod install"))).toBe(false);
    expect(step(bare, "Check the setup")!.checks!.join("\n")).toContain('platforms.android."buildTypes" lists "release"');
  });

  describe("tester builds with SDK 0.2.0", () => {
    const PLUGIN_ENTRY = '["@hallwaytest/react-native", { "release": { "bundleIds": ["com.acme.app.testers"] } }]';

    test("Expo + EAS with a separate tester app ID: plugin option, APP_VARIANT in the profile, artifact check", async () => {
      addApp("ht_live_one", "One");
      const result = await (await tool({ sdk: SDK_020 }))({
        framework: "expo", appKey: "ht_live_one", buildSystem: "eas", buildTargets: ["testers"],
        appId: "com.acme.app", testerAppId: "com.acme.app.testers",
      });
      const { plan } = result;
      expect(plan.sdk.version).toBe("0.2.0");

      // The ID already exists, so nothing is asked about it.
      expect(step(plan, "Choose an app ID for tester builds")).toBeUndefined();
      expect(code(step(plan, "Add the config plugin"))).toBe(PLUGIN_ENTRY);
      expect(step(plan, "Add the config plugin")!.changes![0].where).toContain("merge release.bundleIds into its options");
      expect(step(plan, "Add the config plugin")!.keep).toContain("microphone");

      const eas = step(plan, "Mark the tester build in eas.json")!;
      expect(eas.onlyIf).toBeUndefined();
      expect(eas.changes).toEqual([{ where: expect.stringContaining("build.testers.env"), code: '"APP_VARIANT": "testers"' }]);
      expect(JSON.parse(eas.ifMissing!).build.testers.env).toEqual({ APP_VARIANT: "testers" });
      expect(JSON.stringify(eas)).not.toContain('"HALLWAYTEST_IN_RELEASE": "1"');

      expect(testerBuild(plan).run).toBe("eas build --profile testers --platform all");
      expect(checks(plan, "Check the setup")).toContain("APP_VARIANT=testers npx expo config --type public --json: ios.bundleIdentifier and android.package is com.acme.app.testers");
      const built = checks(plan, "Check the first tester build");
      expect(built).toContain("apkanalyzer dex packages --defined-only app-release.apk | grep ai.hallwaytest");
      expect(built).toContain("unzip -p app-release.aab 'base/dex/*.dex' | grep -c 'Lai/hallwaytest/reactnative'");
      expect(built).toContain("nm -U ipa/Payload/<App>.app/<App> | grep -E 'OBJC_CLASS_\\$_(HTCore|HallwayTestModule)'");
      expect(built).toContain("[@hallwaytest/react-native] <platform>: com.acme.app.testers is in release.bundleIds");
      expect(built).toContain("HallwayTest pod");
      expect(built).toContain("store build print nothing");
      expect(result.text).toContain("its app ID is not in release.bundleIds");
    });

    test("Expo without a tester app ID asks for one, warning about App Store Connect and Play", async () => {
      addApp("ht_live_one", "One");
      const { plan } = await (await tool({ sdk: SDK_020 }))({ framework: "expo", appKey: "ht_live_one", appId: "com.acme.app" });
      const ask = step(plan, "Choose an app ID for tester builds")!;
      expect(ask.action).toBe("ask_user");
      expect(plan.steps.indexOf(ask)).toBe(plan.steps.indexOf(step(plan, "Add the config plugin")!) - 1);
      expect(code(ask)).toContain("process.env.APP_VARIANT === 'testers'");
      expect(code(ask)).toContain("bundleIdentifier: testers ? 'com.acme.app.testers' : 'com.acme.app'");
      expect(ask.note).toContain("App Store Connect");
      expect(ask.note).toContain("Firebase App Distribution");
      expect(ask.note).toContain("sameAppId: true");
      expect(code(step(plan, "Add the config plugin"))).toBe(PLUGIN_ENTRY);
      // buildSystem defaulted to eas: the profile step stays conditional and local commands are offered too.
      expect(step(plan, "Mark the tester build in eas.json")!.onlyIf).toContain("builds with EAS");
      expect(testerBuild(plan).run).toContain("APP_VARIANT=testers npx expo prebuild -p ios");
    });

    test("Expo + fastlane: APP_VARIANT in the tester lane before prebuild", async () => {
      addApp("ht_live_one", "One");
      const { plan } = await (await tool({ sdk: SDK_020 }))({
        framework: "expo", platforms: ["ios"], appKey: "ht_live_one", buildSystem: "fastlane", buildTargets: ["beta"], testerAppId: "com.acme.app.testers",
      });
      expect(plan.steps.some((s) => s.file === "eas.json")).toBe(false);
      const lane = step(plan, "Mark the tester build in the Fastfile")!;
      expect(lane).toMatchObject({ action: "edit", file: "fastlane/Fastfile" });
      expect(lane.changes).toEqual([{ where: expect.stringMatching(/lane :beta, before expo prebuild/), code: 'ENV["APP_VARIANT"] = "testers"' }]);
      expect(lane.note).toContain("buildspec.yml");
      expect(lane.note).toContain('ENV.delete("APP_VARIANT")');
      expect(lane.note).toContain("external TestFlight group");
      expect(testerBuild(plan).run).toBe("bundle exec fastlane beta");
    });

    test("Expo keeping the store app ID falls back to HALLWAYTEST_IN_RELEASE in the CI job", async () => {
      addApp("ht_live_one", "One");
      const { plan } = await (await tool({ sdk: SDK_020 }))({
        framework: "expo", appKey: "ht_live_one", buildSystem: "ci-custom", buildTargets: ["testers"], appId: "com.acme.app", sameAppId: true,
      });
      expect(step(plan, "Choose an app ID for tester builds")).toBeUndefined();
      expect(code(step(plan, "Add the config plugin"))).toBe('"@hallwaytest/react-native"');
      const ci = step(plan, "Mark the tester build in CI")!;
      expect(ci.file).toContain("the testers job");
      expect(ci.file).toContain("buildspec*.yml");
      expect(ci.changes).toEqual([{ where: expect.stringContaining("before pod install (cocoapods) and before Gradle"), code: 'HALLWAYTEST_IN_RELEASE: "1"' }]);
      expect(ci.example).toContain("variables:\n    HALLWAYTEST_IN_RELEASE: \"1\"");
      expect(checks(plan, "Check the setup")).toContain("HALLWAYTEST_IN_RELEASE=1 npx expo-modules-autolinking");
      expect(testerBuild(plan).run).toBe("# Start the testers job in CI (push to its branch or run it by hand)");
      expect(checks(plan, "Check the first tester build")).not.toContain("release.bundleIds");
    });

    test("bare React Native + fastlane: HALLWAYTEST_IN_RELEASE in each tester lane", async () => {
      addApp("ht_live_one", "One");
      const { plan } = await (await tool({ sdk: SDK_020 }))({ framework: "react-native", appKey: "ht_live_one", buildSystem: "fastlane", buildTargets: ["beta"] });
      expect(plan.steps.some((s) => s.file === "app.json")).toBe(false);
      const lane = step(plan, "Mark the tester build in the Fastfile")!;
      expect(lane.changes).toEqual([{ where: expect.stringContaining("lane :beta, before pod install (cocoapods) and before Gradle"), code: 'ENV["HALLWAYTEST_IN_RELEASE"] = "1"' }]);
      expect(lane.note).toContain("android/build/generated/autolinking");
      expect(testerBuild(plan).run).toBe("bundle exec fastlane <platform> beta");
      expect(JSON.stringify(plan)).not.toContain("bundleIds");
    });

    test("several build targets: ask which go to testers before marking them", async () => {
      addApp("ht_live_one", "One");
      const { plan } = await (await tool({ sdk: SDK_020 }))({
        framework: "expo", appKey: "ht_live_one", buildSystem: "eas", buildTargets: ["internal", "production", "apk_dev"], testerAppId: "com.acme.app.testers",
      });
      const ask = step(plan, "Ask which builds go to testers")!;
      expect(ask.action).toBe("ask_user");
      expect(ask.note).toContain('"Which of these go to testers?" internal, production, apk_dev');
      expect(ask.note).toContain("production or open testing track");
      const eas = step(plan, "Mark the tester build in eas.json")!;
      expect(plan.steps.indexOf(ask)).toBe(plan.steps.indexOf(eas) - 1);
      expect(eas.changes![0].where).toContain("each profile the user chose for testers");
      expect(testerBuild(plan).run).toBe("eas build --profile <the chosen one> --platform all");

      // One target needs no question.
      const one = (await (await tool({ sdk: SDK_020 }))({ framework: "expo", appKey: "ht_live_one", buildTargets: ["internal"] })).plan;
      expect(step(one, "Ask which builds go to testers")).toBeUndefined();
    });

    test("SDK 0.1.0 never gets release.bundleIds, whatever the arguments", async () => {
      addApp("ht_live_one", "One");
      const args = { framework: "expo", appKey: "ht_live_one", buildSystem: "eas", appId: "com.acme.app" };
      const old = await (await tool())(args);
      expect(old.plan.sdk.version).toBe("0.1.0");
      expect(old.text).not.toContain("bundleIds");
      expect(step(old.plan, "Choose an app ID for tester builds")).toBeUndefined();
      expect(code(step(old.plan, "Add the config plugin"))).toBe('"@hallwaytest/react-native"');
      expect(JSON.parse(step(old.plan, "Mark the tester build in eas.json")!.ifMissing!).build.testers.env).toEqual({ HALLWAYTEST_IN_RELEASE: "1" });

      const current = await (await tool({ sdk: SDK_020 }))(args);
      expect(code(step(current.plan, "Add the config plugin"))).toContain("bundleIds");
    });
  });

  test("fails without creating a key when no SDK tarball is in the bucket", async () => {
    const call = await tool({ sdk: ["sdk/other.txt"] });
    const result = await call({ framework: "expo", appName: "Shop" });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("not available on this server");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mobile_apps").get()).toEqual({ n: 0 });
  });

  test("offers the newest uploaded version", async () => {
    const keys = ["sdk/hallwaytest-react-native-0.2.0.tgz", "sdk/hallwaytest-react-native-0.10.0.tgz", "sdk/hallwaytest-react-native-0.9.3.tgz", "sdk/readme.txt"];
    expect(await latestSdk(bucketWith(keys))).toEqual({ file: "hallwaytest-react-native-0.10.0.tgz", version: "0.10.0" });
    expect(await latestSdk(bucketWith([]))).toBeNull();

    addApp("ht_live_one", "One");
    const { plan } = await (await tool({ sdk: keys }))({ framework: "expo", appKey: "ht_live_one" });
    expect(plan.steps[0].run).toBe(`npm install @hallwaytest/react-native@${ORIGIN}/sdk/hallwaytest-react-native-0.10.0.tgz`);
  });

  test("asks which app when there are several, or for a name when there are none", async () => {
    const call = await tool();
    const none = await call({ framework: "expo" });
    expect(none.isError).toBe(true);
    expect(none.text).toContain("appName");

    addApp("ht_live_a", "A");
    addApp("ht_live_b", "B");
    const several = await call({ framework: "expo" });
    expect(several.isError).toBe(true);
    expect(several.text).toContain("ht_live_a");
    expect(several.text).toContain("ht_live_b");
  });

  test("refuses a revoked or unknown key, and creating a key without the dispatch scope", async () => {
    addApp("ht_live_gone", "Gone", { revoked: true });
    const call = await tool();
    expect((await call({ framework: "expo", appKey: "ht_live_gone" })).isError).toBe(true);
    expect((await call({ framework: "expo", appKey: "ht_live_nobody" })).isError).toBe(true);

    const readOnly = await tool({ scopes: ["runs:read"] });
    const refused = await readOnly({ framework: "expo", appName: "Shop" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("tests:dispatch");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mobile_apps").get()).toEqual({ n: 1 });
  });

  describe("ios-native", () => {
    const IOS = ["sdk/hallwaytest-react-native-0.3.0.tgz", "sdk/HallwayTestKit-0.3.0.xcframework.zip", "sdk/HallwayTestKit-0.3.0.podspec"];
    const PODSPEC = `${ORIGIN}/sdk/HallwayTestKit-0.3.0.podspec`;

    test("SwiftUI with an Info.plist and a scheme, through CocoaPods: pod, plist, configure with onOpenURL, screens, tester build", async () => {
      const call = await tool({ sdk: IOS });
      const result = await call({ framework: "ios-native", iosInstall: "cocoapods", appName: "Shop", urlScheme: "shop", iosTarget: "Shop", iosDeploymentTarget: "16.0", uiFramework: "swiftui", entryFile: "Shop/ShopApp.swift", infoPlist: "Shop/Info.plist", appId: "com.acme.shop" });

      expect(result.isError).toBe(false);
      const { plan } = result;
      expect(plan.sdk).toMatchObject({ version: "0.3.0", url: PODSPEC });
      expect(sqlite.prepare("SELECT platform, url_scheme FROM mobile_apps WHERE app_key = ?").get(plan.app.appKey)).toEqual({ platform: "ios", url_scheme: "shop" });
      expect(plan.steps.map((s) => s.title)).toEqual([
        "Add the pod",
        "Install the pod",
        "Add the microphone text and the URL scheme to Info.plist",
        // No tester bundle ID to set up: release builds of the app record by default.
        "Start the SDK",
        "Name the main SwiftUI screens",
        "Check the setup",
        "Run on an iPhone",
        "Build for testers (TestFlight)",
        "Check the first tester build",
      ]);
      const podfile = step(plan, "Add the pod")!;
      expect(podfile.ifMissing).toContain("target 'Shop' do");
      expect(podfile.ifMissing).toContain("platform :ios, '16.0'");
      expect(step(plan, "Install the pod")!.note).toContain("creates Shop.xcworkspace");
      expect(checks(plan, "Check the setup")).toContain("Debug-iphonesimulator/Shop.app/Frameworks");
      expect(result.text).not.toContain("<App>");
      expect(code(podfile)).toBe(`pod 'HallwayTestKit', :podspec => '${PODSPEC}'`);
      expect(step(plan, "Install the pod")).toMatchObject({ action: "ask_user", run: "pod install" });
      expect(step(plan, "Add the microphone text and the URL scheme to Info.plist")!.file).toBe("Shop/Info.plist");
      expect(code(step(plan, "Add the microphone text and the URL scheme to Info.plist"))).toContain("<string>shop</string>");
      const start = code(step(plan, "Start the SDK"));
      expect(start).toContain("import HallwayTestKit");
      expect(start).toContain(`endpoint: URL(string: "${ORIGIN}")!`);
      expect(start).toContain(`appKey: "${plan.app.appKey}"`);
      expect(start).toContain('releaseBundleIds: [Bundle.main.bundleIdentifier ?? ""]');
      expect(start).toContain("Remove this line before an App Store release.");
      expect(start).toContain("if HallwayTest.handle(url) { return }");
      // The user is told once that App Store builds would record too.
      expect(step(plan, "Start the SDK")!.note).toContain("App Store builds record too");
      expect(testerBuild(plan).note).toContain("App Store builds record too");
      expect(checks(plan, "Check the setup")).toContain('xcodebuild -workspace Shop.xcworkspace -scheme "Shop"');
      expect(checks(plan, "Check the setup")).toContain("-derivedDataPath build");
      expect(testerBuild(plan).onlyIf).toBeUndefined();
      expect(testerBuild(plan).run).toBe('xcodebuild -workspace Shop.xcworkspace -scheme "Shop" -configuration Release archive -archivePath build/Shop.xcarchive');
      expect(checks(plan, "Check the first tester build")).toContain("build/Shop.xcarchive/Products/Applications/Shop.app/Frameworks/HallwayTestKit.framework exists");
      expect(checks(plan, "Check the first tester build")).not.toContain("PlistBuddy");
      expect(step(plan, "Install the pod")!.note).toContain("project.pbxproj");
      // SwiftUI screens go on the content view, with params for item screens.
      expect(step(plan, "Name the main SwiftUI screens")!.changes![0].where).toContain("not on the NavigationStack");
      expect(code(step(plan, "Name the main SwiftUI screens"))).toContain('params: ["id": order.id]');
      expect(checks(plan, "Check the setup")).toContain("HallwayTestKit (0.3.0)");
      // Nothing from the React Native plan.
      expect(result.text).not.toContain("@hallwaytest/react-native");
      expect(result.text).toContain("```swift");
      expect(result.text).toContain("```ruby");
      // Swift snippets of steps without a .swift file name are fenced as Swift too.
      expect(result.text).not.toContain("```tsx");
    });

    test("UIKit with scenes and a generated Info.plist: Xcode clicks for the plist, the scene delegate handles links", async () => {
      addApp("ht_live_uikit", "Bank", { urlScheme: "bank" });
      const call = await tool({ sdk: IOS });
      const { plan, isError } = await call({ framework: "ios-native", appKey: "ht_live_uikit", iosTarget: "Bank", iosScheme: "Bank (Debug)", uiFramework: "uikit", entryFile: "Bank/AppDelegate.swift", sceneDelegateFile: "Bank/SceneDelegate.swift", infoPlist: "generated", testerAppId: "com.acme.bank.qa" });

      expect(isError).toBe(false);
      const plistStep = step(plan, "Add the microphone text and the URL scheme in Xcode")!;
      expect(plistStep.action).toBe("ask_user");
      expect(plistStep.note).toContain("Privacy - Microphone Usage Description");
      expect(plistStep.note).toContain("bank");
      expect(step(plan, "Start the SDK")!.file).toBe("Bank/AppDelegate.swift");
      expect(code(step(plan, "Start the SDK"))).toContain('releaseBundleIds: ["com.acme.bank.qa"]');
      expect(code(step(plan, "Start the SDK"))).not.toContain("application(_:open:options:)");
      const links = code(step(plan, "Pass Hallway Test links to the SDK"));
      expect(links).toContain("connectionOptions.urlContexts");
      expect(links).toContain("URLContexts");
      // A tester bundle ID of its own keeps the App Store build inert, and the first tester build is checked for it.
      expect(step(plan, "Start the SDK")!.note).toContain("the App Store build stays inert");
      expect(testerBuild(plan).note).not.toContain("App Store builds record too");
      expect(checks(plan, "Check the first tester build")).toContain("prints com.acme.bank.qa");
      // UIKit: no SwiftUI screen names.
      expect(step(plan, "Name the main SwiftUI screens")).toBeUndefined();
      expect(checks(plan, "Check the setup")).toContain('-scheme "Bank (Debug)"');
    });

    test("no tester builds: no releaseBundleIds, the SDK stays in debug builds", async () => {
      const call = await tool({ sdk: IOS });
      const { plan } = await call({ framework: "ios-native", iosInstall: "cocoapods", appName: "Notes", testerBuilds: false, iosDeploymentTarget: "14.0" });
      // Never below the SDK's own minimum.
      expect(step(plan, "Add the pod")!.ifMissing).toContain("platform :ios, '15.1'");
      expect(code(step(plan, "Start the SDK"))).not.toContain("releaseBundleIds");
      expect(plan.steps.some((s) => s.title.startsWith("Build for testers"))).toBe(false);
      // No scheme: no link handling.
      expect(code(step(plan, "Start the SDK"))).not.toContain("onOpenURL");
    });

    test("by default a Swift package: added in Xcode at the exact version, no Podfile, built from the .xcodeproj", async () => {
      const call = await tool({ sdk: IOS });
      const result = await call({ framework: "ios-native", appName: "Shop", urlScheme: "shop", iosTarget: "Shop", uiFramework: "swiftui", entryFile: "Shop/ShopApp.swift", infoPlist: "Shop/Info.plist", appId: "com.acme.shop" });

      expect(result.isError).toBe(false);
      const { plan, text } = result;
      expect(plan.sdk).toMatchObject({ version: "0.3.0", url: IOS_SPM_REPO });
      expect(plan.steps.map((s) => s.title).slice(0, 2)).toEqual(["Add the Swift package in Xcode", "Add the microphone text and the URL scheme to Info.plist"]);
      const add = step(plan, "Add the Swift package in Xcode")!;
      expect(add.action).toBe("ask_user");
      expect(add.note).toContain(`paste ${IOS_SPM_REPO}`);
      expect(add.note).toContain("Exact Version 0.3.0");
      expect(add.note).toContain("Add to Target to Shop for the HallwayTestKit library");
      expect(add.note).toContain("Package.resolved");
      // Nothing of CocoaPods anywhere in the plan.
      expect(text).not.toMatch(/pod install|Podfile\.lock|Pods\/|\.xcworkspace \(not/);
      expect(text).not.toContain("CocoaPods (pod --version");
      expect(checks(plan, "Check the setup")).toContain("lists hallwaytest-ios at version 0.3.0");
      expect(checks(plan, "Check the setup")).toContain('xcodebuild -project Shop.xcodeproj -scheme "Shop"');
      expect(step(plan, "Run on an iPhone")!.note).toContain("open Shop.xcodeproj");
      expect(testerBuild(plan).run).toBe('xcodebuild -project Shop.xcodeproj -scheme "Shop" -configuration Release archive -archivePath build/Shop.xcarchive');
      expect(text).toContain("Frameworks, Libraries, and Embedded Content");
      // The same configure call as with the pod.
      expect(code(step(plan, "Start the SDK"))).toContain("import HallwayTestKit");
    });

    test("stage offers the prerelease tag whose Package.swift points at the stage zip", async () => {
      const stage = "https://ux-audit-mcp-stage.sage-stone.workers.dev";
      const { plan } = await (await tool({ sdk: IOS, origin: stage }))({ framework: "ios-native", appName: "Shop", iosTarget: "Shop" });
      expect(plan.sdk).toMatchObject({ version: "0.3.0-stage", url: IOS_SPM_REPO });
      expect(step(plan, "Add the Swift package in Xcode")!.note).toContain("Exact Version 0.3.0-stage");
      expect(spmTag("0.5.0", ORIGIN)).toBe("0.5.0");
      expect(spmTag("0.5.0", stage)).toBe("0.5.0-stage");
    });

    test("fails without a podspec on the server or with Android, and creates no key", async () => {
      const noPod = await tool({ sdk: ["sdk/hallwaytest-react-native-0.3.0.tgz", "sdk/HallwayTestKit-0.3.0.xcframework.zip"] });
      const missing = await noPod({ framework: "ios-native", appName: "Shop" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain("iOS SDK is not available");
      const android = await (await tool({ sdk: IOS }))({ framework: "ios-native", appName: "Shop", platforms: ["ios", "android"] });
      expect(android.isError).toBe(true);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mobile_apps").get()).toEqual({ n: 0 });
    });

    test("offers the newest podspec", async () => {
      const bucket = bucketWith(["sdk/HallwayTestKit-0.3.0.podspec", "sdk/HallwayTestKit-0.10.0.podspec", "sdk/HallwayTestKit-0.10.0.xcframework.zip", "sdk/HallwayTestKit-0.9.1.podspec"]);
      expect(await latestIosSdk(bucket)).toEqual({ file: "HallwayTestKit-0.10.0.podspec", version: "0.10.0" });
      expect(await latestSdk(bucket)).toBeNull();
    });
  });

  describe("SDK 0.5.0: release builds include the SDK", () => {
    const pom = (v: string) => `sdk/maven/ai/hallwaytest/hallwaytest-android/${v}/hallwaytest-android-${v}.pom`;
    const SDK_050 = [
      "sdk/hallwaytest-react-native-0.5.0.tgz",
      "sdk/HallwayTestKit-0.5.0.xcframework.zip", "sdk/HallwayTestKit-0.5.0.podspec",
      "sdk/maven/ai/hallwaytest/hallwaytest-android/0.5.0/hallwaytest-android-0.5.0.aar", pom("0.5.0"),
    ];
    const TESTER_TITLES = /tester|App ID for tester/i;

    test("Expo with tester-build inputs: no tester steps, no release.bundleIds, the store warning", async () => {
      addApp("ht_live_one", "One");
      const { plan, text } = await (await tool({ sdk: SDK_050 }))({
        framework: "expo", appKey: "ht_live_one", buildSystem: "eas", buildTargets: ["testers"], appId: "com.acme.app", testerBuilds: true,
      });
      expect(plan.sdk.version).toBe("0.5.0");
      expect(plan.steps.filter((s) => TESTER_TITLES.test(s.title))).toEqual([]);
      expect(text).not.toContain("release.bundleIds");
      expect(text).not.toContain("HALLWAYTEST_IN_RELEASE");
      const install = step(plan, "Install the package")!.note!;
      expect(install).toContain("The SDK also runs in release builds");
      expect(install).toContain('platforms.android.buildTypes ["debug"]');
      const rebuild = step(plan, "Rebuild the native app")!.note!;
      expect(rebuild).not.toContain("debug builds only");
      expect(rebuild).toContain("Release builds (TestFlight, Play testing tracks, the store build) include the SDK too");
    });

    test("ios-native: configure without releaseBundleIds, no TestFlight steps", async () => {
      const { plan, text } = await (await tool({ sdk: SDK_050 }))({ framework: "ios-native", appName: "Shop", iosTarget: "Shop", entryFile: "Shop/ShopApp.swift", infoPlist: "Shop/Info.plist", appId: "com.acme.shop" });
      expect(plan.sdk.version).toBe("0.5.0");
      expect(plan.steps.filter((s) => TESTER_TITLES.test(s.title))).toEqual([]);
      expect(code(step(plan, "Start the SDK"))).not.toContain("releaseBundleIds");
      expect(step(plan, "Start the SDK")!.note).toContain("enabled: false");
      expect(step(plan, "Start the SDK")!.note).toContain("a TestFlight or Ad Hoc build records");
      expect(text).not.toContain("Play testing track");
      expect(text).not.toContain("not in releaseBundleIds");
    });

    test("android-native with testerBuilds: configure without releaseApplicationIds, no tester check", async () => {
      const { plan, text } = await (await tool({ sdk: SDK_050 }))({ framework: "android-native", appName: "Shop", entryFile: "app/src/main/java/com/acme/shop/ShopApp.kt", testerBuilds: true, appId: "com.acme.shop" });
      expect(plan.sdk.version).toBe("0.5.0");
      expect(plan.steps.filter((s) => TESTER_TITLES.test(s.title))).toEqual([]);
      expect(code(step(plan, "Start the SDK"))).not.toContain("releaseApplicationIds");
      expect(step(plan, "Add the SDK")!.note).toContain("enabled = false");
      expect(text).not.toContain("TestFlight");
      expect(text).not.toContain("releaseApplicationIds");
    });
  });

  describe("android-native", () => {
    const pom = (v: string) => `sdk/maven/ai/hallwaytest/hallwaytest-android/${v}/hallwaytest-android-${v}.pom`;
    const ANDROID = ["sdk/hallwaytest-react-native-0.4.0.tgz", `sdk/maven/ai/hallwaytest/hallwaytest-android/0.4.0/hallwaytest-android-0.4.0.aar`, pom("0.4.0")];

    test("Compose with navigation, OkHttp and a scheme: repository, dependencies, configure, links, screens, network", async () => {
      const call = await tool({ sdk: ANDROID });
      const result = await call({ framework: "android-native", appName: "Shop", urlScheme: "shop", entryFile: "app/src/main/java/com/acme/shop/ShopApp.kt", mainActivityFile: "app/src/main/java/com/acme/shop/MainActivity.kt", router: "androidx-navigation", usesOkHttp: true, appId: "com.acme.shop" });

      expect(result.isError).toBe(false);
      const { plan } = result;
      expect(plan.sdk).toMatchObject({ version: "0.4.0", url: `${ORIGIN}/sdk/maven` });
      expect(sqlite.prepare("SELECT platform, url_scheme FROM mobile_apps WHERE app_key = ?").get(plan.app.appKey)).toEqual({ platform: "android", url_scheme: "shop" });
      expect(plan.steps.map((s) => s.title)).toEqual([
        "Add Hallway Test's Maven repository",
        "Add the SDK",
        "Start the SDK",
        "Let Hallway Test links open the app",
        "Pass links that arrive while the app runs",
        "Name screens from navigation",
        "Record network requests",
        "Check the setup",
        "Run on a device or emulator",
      ]);
      expect(step(plan, "Add Hallway Test's Maven repository")!.file).toBe("settings.gradle.kts");
      expect(code(step(plan, "Add Hallway Test's Maven repository"))).toBe(`maven { url = uri("${ORIGIN}/sdk/maven") }`);
      const deps = code(step(plan, "Add the SDK"));
      expect(deps).toContain('implementation("ai.hallwaytest:hallwaytest-android:0.4.0")');
      expect(deps).toContain('implementation("ai.hallwaytest:hallwaytest-navigation:0.4.0")');
      const start = code(step(plan, "Start the SDK"));
      expect(start).toContain(`endpoint = "${ORIGIN}"`);
      expect(start).toContain(`appKey = "${plan.app.appKey}"`);
      // Testers install debug builds by default: release builds stay inert.
      expect(start).not.toContain("releaseApplicationIds");
      expect(code(step(plan, "Let Hallway Test links open the app"))).toContain('<data android:scheme="shop" android:host="hallwaytest" />');
      expect(code(step(plan, "Pass links that arrive while the app runs"))).toContain("HallwayTest.handleIntent(intent)");
      expect(code(step(plan, "Name screens from navigation"))).toContain("HallwayTest.trackNavigation(navController)");
      expect(code(step(plan, "Record network requests"))).toContain("HallwayTest.okHttpInterceptor()");
      expect(checks(plan, "Check the setup")).toContain("./gradlew :app:assembleDebug");
      expect(result.text).toContain("```kotlin");
      expect(result.text).toContain("```xml");
      expect(result.text).not.toContain("@hallwaytest/react-native");
      expect(result.text).not.toContain("```tsx");
    });

    test("Groovy without an Application class, tester builds with their own applicationId", async () => {
      const call = await tool({ sdk: ANDROID });
      const { plan } = await call({ framework: "android-native", appName: "Bank", gradleDsl: "groovy", androidModule: ":mobile", testerBuilds: true, testerAppId: "com.acme.bank.qa" });

      expect(step(plan, "Add Hallway Test's Maven repository")!.file).toBe("settings.gradle");
      expect(code(step(plan, "Add Hallway Test's Maven repository"))).toBe(`maven { url '${ORIGIN}/sdk/maven' }`);
      expect(step(plan, "Add the SDK")!.file).toBe("mobile/build.gradle");
      expect(code(step(plan, "Add the SDK"))).toBe("implementation 'ai.hallwaytest:hallwaytest-android:0.4.0'");
      const app = step(plan, "Add an Application class that starts the SDK")!;
      expect(app.ifMissing).toContain('releaseApplicationIds = listOf("com.acme.bank.qa")');
      expect(step(plan, "Register the Application class")!.file).toBe("mobile/src/main/AndroidManifest.xml");
      // No scheme, no navigation, no OkHttp: none of those steps.
      expect(step(plan, "Let Hallway Test links open the app")).toBeUndefined();
      expect(step(plan, "Name screens from navigation")).toBeUndefined();
      expect(step(plan, "Record network requests")).toBeUndefined();
      expect(checks(plan, "Check a tester build")).toContain("com.acme.bank.qa");
      expect(checks(plan, "Check the setup")).toContain("./gradlew :mobile:assembleDebug");
    });

    test("tester builds keeping the store applicationId: the app's own ID is listed, with the store warning", async () => {
      const call = await tool({ sdk: ANDROID });
      const { plan } = await call({ framework: "android-native", appName: "Notes", testerBuilds: true, entryFile: "app/src/main/java/App.kt" });
      expect(code(step(plan, "Start the SDK"))).toContain("releaseApplicationIds = listOf(BuildConfig.APPLICATION_ID)");
      expect(checks(plan, "Check a tester build")).toContain("Play Store builds included");
    });

    test("fails without the Android SDK on the server or with iOS, and creates no key", async () => {
      const missing = await (await tool({ sdk: ["sdk/hallwaytest-react-native-0.4.0.tgz"] }))({ framework: "android-native", appName: "Shop" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain("Android SDK is not available");
      const ios = await (await tool({ sdk: ANDROID }))({ framework: "android-native", appName: "Shop", platforms: ["ios"] });
      expect(ios.isError).toBe(true);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mobile_apps").get()).toEqual({ n: 0 });
    });

    test("offers the newest version that has a POM, and serves only Maven files", async () => {
      const bucket = bucketWith([pom("0.4.0"), pom("0.10.0"), pom("0.9.1"), "sdk/maven/ai/hallwaytest/hallwaytest-android/0.11.0/hallwaytest-android-0.11.0.aar"]);
      expect(await latestAndroidSdk(bucket)).toEqual({ file: "maven/ai/hallwaytest/hallwaytest-android/0.10.0/hallwaytest-android-0.10.0.pom", version: "0.10.0" });
      expect(sdkFileOf("/sdk/maven/ai/hallwaytest/hallwaytest-android/0.4.0/hallwaytest-android-0.4.0.aar")).toEqual({ file: "maven/ai/hallwaytest/hallwaytest-android/0.4.0/hallwaytest-android-0.4.0.aar", contentType: "application/java-archive" });
      expect(sdkFileOf("/sdk/maven/ai/hallwaytest/hallwaytest-navigation/0.4.0/hallwaytest-navigation-0.4.0-sources.jar.sha256")?.contentType).toBe("text/plain; charset=utf-8");
      expect(sdkFileOf("/sdk/maven/ai/hallwaytest/hallwaytest-android/0.4.0/hallwaytest-android-0.4.0.pom")?.contentType).toBe("application/xml");
      // Another version's name in the folder, other groups, metadata and traversal are not served.
      expect(sdkFileOf("/sdk/maven/ai/hallwaytest/hallwaytest-android/0.4.0/hallwaytest-android-0.3.0.aar")).toBeNull();
      expect(sdkFileOf("/sdk/maven/com/other/lib/1.0.0/lib-1.0.0.aar")).toBeNull();
      expect(sdkFileOf("/sdk/maven/ai/hallwaytest/hallwaytest-android/maven-metadata.xml")).toBeNull();
      expect(sdkFileOf("/sdk/maven/ai/hallwaytest/../../hallwaytest-react-native-0.4.0.tgz")).toBeNull();
      expect(mavenFileOf("ai/hallwaytest/hallwaytest-android/0.4.0/hallwaytest-android-0.4.0.module")).toMatchObject({ artifact: "hallwaytest-android", version: "0.4.0", contentType: "application/json" });
    });
  });
  describe("kotlin-multiplatform", () => {
    const androidFiles = (v: string) => [`sdk/maven/ai/hallwaytest/hallwaytest-android/${v}/hallwaytest-android-${v}.aar`, `sdk/maven/ai/hallwaytest/hallwaytest-android/${v}/hallwaytest-android-${v}.pom`];
    const KMP = [...androidFiles("0.5.0"), "sdk/HallwayTestKit-0.5.1.podspec", "sdk/HallwayTestKit-0.5.1.xcframework.zip"];
    const ARGS = {
      framework: "kotlin-multiplatform", appName: "Museum", urlScheme: "museum", router: "androidx-navigation", usesKtor: true,
      mainActivityFile: "androidApp/src/main/kotlin/com/acme/museum/MainActivity.kt", iosEntryFile: "iosApp/iosApp/iOSApp.swift", infoPlist: "iosApp/iosApp/Info.plist",
    };

    test("Compose Multiplatform with Navigation and Ktor: Android app, shared bridge, iOS app with the Swift package", async () => {
      const call = await tool({ sdk: KMP });
      const result = await call(ARGS);

      expect(result.isError).toBe(false);
      const { plan } = result;
      const full = plan as Plan & { iosSdk?: { version: string; url: string } };
      expect(full.sdk).toMatchObject({ package: "ai.hallwaytest:hallwaytest-android", version: "0.5.0", url: `${ORIGIN}/sdk/maven` });
      expect(full.iosSdk).toMatchObject({ package: "HallwayTestKit", version: "0.5.1", url: IOS_SPM_REPO });
      // One app key for both apps.
      expect(sqlite.prepare("SELECT platform, url_scheme FROM mobile_apps WHERE app_key = ?").get(plan.app.appKey)).toEqual({ platform: null, url_scheme: "museum" });
      expect(plan.steps.map((s) => s.title)).toEqual([
        "Android: Add Hallway Test's Maven repository",
        "Android: Add the SDK",
        "Android: Add an Application class that starts the SDK",
        "Android: Register the Application class",
        "Android: Let Hallway Test links open the app",
        "Android: Pass links that arrive while the app runs",
        "Add the SDK to the shared module's Android code",
        "Add the screen bridge to the shared code",
        "Android side of the bridge",
        "iOS side of the bridge",
        "Name screens from the shared navigation",
        "Record Ktor requests",
        "Android: Check the setup",
        "Android: Run on a device or emulator",
        "iOS: Add the Swift package in Xcode",
        "iOS: Add the microphone text and the URL scheme to Info.plist",
        "iOS: Start the SDK",
        "iOS: Pass screens of the shared UI to the iOS SDK",
        "iOS: Check the setup",
        "iOS: Run on an iPhone",
      ]);
      // The Android app module of the wizard's template.
      expect(step(plan, "Android: Add the SDK")!.file).toBe("androidApp/build.gradle.kts");
      expect(step(plan, "Android: Register the Application class")!.file).toBe("androidApp/src/main/AndroidManifest.xml");
      expect(checks(plan, "Android: Check the setup")).toContain("./gradlew :androidApp:assembleDebug");
      const sharedDeps = step(plan, "Add the SDK to the shared module's Android code")!;
      expect(sharedDeps.file).toBe("shared/build.gradle.kts");
      expect(code(sharedDeps)).toBe('implementation("ai.hallwaytest:hallwaytest-android:0.5.0")\nimplementation("ai.hallwaytest:hallwaytest-navigation:0.5.0")');
      const bridge = step(plan, "Add the screen bridge to the shared code")!;
      expect(bridge.file).toMatch(/^shared\/src\/commonMain\/kotlin\//);
      expect(bridge.ifMissing).toContain("object HallwayTestScreens");
      expect(bridge.ifMissing).toContain("expect fun TrackScreens(nav: NavHostController)");
      expect(bridge.ifMissing).toContain("expect fun hallwayTestHttpEngine(): HttpClientEngine");
      // commonMain has no Hallway Test dependency.
      expect(bridge.ifMissing).not.toContain("ai.hallwaytest");
      const androidActual = step(plan, "Android side of the bridge")!.ifMissing!;
      expect(androidActual).toContain("HallwayTest.trackNavigation(nav)");
      expect(androidActual).toContain("OkHttp.create {\n  addInterceptor(HallwayTest.okHttpInterceptor())\n}");
      const iosActual = step(plan, "iOS side of the bridge")!.ifMissing!;
      expect(iosActual).toContain("nav.currentBackStackEntryFlow.collect");
      expect(iosActual).toContain("HallwayTestScreens.track(route, params)");
      expect(iosActual).toContain("Darwin.create()");
      expect(code(step(plan, "Name screens from the shared navigation"))).toBe("TrackScreens(navController)");
      expect(code(step(plan, "Record Ktor requests"))).toContain("HttpClient(hallwayTestHttpEngine())");
      // iOS: the Swift package at the production tag, configure, and the tracker.
      expect(step(plan, "iOS: Add the Swift package in Xcode")!.note).toContain("Exact Version 0.5.1");
      expect(step(plan, "iOS: Add the Swift package in Xcode")!.note).toContain("iosApp target");
      expect(code(step(plan, "iOS: Start the SDK"))).toContain(`appKey: "${plan.app.appKey}"`);
      const tracker = step(plan, "iOS: Pass screens of the shared UI to the iOS SDK")!;
      expect(tracker.file).toBe("iosApp/iosApp/iOSApp.swift");
      expect(code(tracker)).toContain("import Shared");
      expect(code(tracker)).toContain("HallwayTestScreens.shared.tracker = { name, params in");
      expect(checks(plan, "iOS: Check the setup")).toContain("-project iosApp.xcodeproj");
      expect(plan.steps.some((s) => s.title.includes("SwiftUI screens"))).toBe(false);
      expect(result.text).toContain("```kotlin");
      expect(result.text).toContain("# Hallway Test SDK 0.5.0 (Android) and 0.5.1 (iOS) for Museum");
    });

    test("one module for the Android app (composeApp), no navigation library, no Ktor, stage", async () => {
      const call = await tool({ sdk: KMP, origin: "https://ux-audit-mcp-stage.sage-stone.workers.dev" });
      const { plan, isError } = await call({
        framework: "kotlin-multiplatform", appName: "Notes", sharedModule: "composeApp", androidModule: "composeApp", iosFramework: "ComposeApp",
        entryFile: "composeApp/src/androidMain/kotlin/com/acme/notes/NotesApp.kt",
      });

      expect(isError).toBe(false);
      const full = plan as Plan & { iosSdk?: { version: string } };
      expect(full.iosSdk!.version).toBe("0.5.1-stage");
      const deps = step(plan, "Android: Add the SDK")!;
      expect(deps.file).toBe("composeApp/build.gradle.kts");
      expect(deps.changes![0].where).toContain("androidMain.dependencies");
      // Nothing in the shared module calls the SDK on Android: no second dependency step, no actuals.
      expect(step(plan, "Add the SDK to the shared module's Android code")).toBeUndefined();
      expect(step(plan, "Android side of the bridge")).toBeUndefined();
      expect(step(plan, "Record Ktor requests")).toBeUndefined();
      expect(step(plan, "Add the screen bridge to the shared code")!.file).toMatch(/^composeApp\/src\/commonMain\//);
      expect(code(step(plan, "Name the main screens"))).toContain('HallwayTestScreens.track("Checkout")');
      const androidTracker = step(plan, "Android: pass screen names to the SDK")!;
      expect(androidTracker.file).toBe("composeApp/src/androidMain/kotlin/com/acme/notes/NotesApp.kt");
      expect(code(androidTracker)).toContain("HallwayTest.trackScreen(name, params)");
      expect(code(step(plan, "iOS: Pass screens of the shared UI to the iOS SDK"))).toContain("import ComposeApp");
      expect(checks(plan, "Android: Check the setup")).toContain("./gradlew :composeApp:assembleDebug");
    });

    test("only the iOS app, and a missing SDK fails before creating a key", async () => {
      const iosOnly = await (await tool({ sdk: KMP }))({ ...ARGS, platforms: ["ios"] });
      expect(iosOnly.isError).toBe(false);
      expect(iosOnly.plan.sdk).toMatchObject({ package: "HallwayTestKit", version: "0.5.1" });
      expect(iosOnly.plan.steps.some((s) => s.title.startsWith("Android:"))).toBe(false);
      // The Kotlin targets still need actuals for Android: they do without the SDK there.
      const androidActual = step(iosOnly.plan, "Android side of the bridge")!.ifMissing!;
      expect(androidActual).not.toContain("ai.hallwaytest");
      expect(androidActual).toContain("actual fun hallwayTestHttpEngine(): HttpClientEngine = OkHttp.create()");

      const missing = await (await tool({ sdk: androidFiles("0.5.0") }))({ ...ARGS, appName: "Missing" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain("iOS SDK is not available");
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mobile_apps WHERE name = 'Missing'").get()).toEqual({ n: 0 });
    });
  });
});
