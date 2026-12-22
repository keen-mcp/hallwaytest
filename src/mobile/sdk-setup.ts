/**
 * The setup_mobile_sdk MCP tool: adds the Hallway Test SDK to the customer's React Native app through their coding
 * assistant. The assistant has the project open, so the tool returns a plan it can execute step by step (commands to
 * run, files to create or merge into, a self-check, and the native rebuild it must ask about), with the endpoint and
 * app key filled in. An assistant without file access relays the same plan to the user as instructions.
 *
 * The SDK is installed from the tarball this Worker serves at /sdk/<file>; the newest one in MOBILE_FILES under
 * sdk/ is the version offered (scripts/upload-sdk.mts puts it there). Called again with the app key, the tool
 * reports whether a recording has arrived, which is how the assistant confirms the setup.
 *
 * framework "ios-native" is a Swift (or Objective-C) app without React Native: it gets the native iOS SDK,
 * HallwayTestKit, the XCFramework zip this Worker serves (upload-sdk --ios). By default it comes as a Swift package
 * from the public repository IOS_SPM_REPO, whose tag per uploaded version (scripts/publish-spm.mts) holds a
 * Package.swift with a binaryTarget on that zip; iosInstall cocoapods uses the podspec served next to the zip instead.
 * The assistant edits Info.plist and Swift files (and the Podfile); it never edits project.pbxproj, so anything that
 * lives there (adding the package, a generated Info.plist's keys, a tester build configuration) is an ask_user step
 * with the clicks in Xcode.
 *
 * framework "android-native" is a Kotlin (or Java) app without React Native: it gets ai.hallwaytest:hallwaytest-android
 * (and hallwaytest-navigation) from the Maven repository this Worker serves at /sdk/maven (upload-sdk --android).
 *
 * framework "kotlin-multiplatform" is a Kotlin Multiplatform app (shared Kotlin code, usually a Compose Multiplatform
 * UI, with an Android app and an iOS app): the Android app gets the Android SDK as above and the iOS app (iosApp) the
 * Swift package, both with the same app key. The shared code gets a small bridge (HallwayTestScreens) so screens of
 * the shared navigation are named on iOS too, where the whole Compose UI is one UIViewController, and Ktor's
 * OkHttp engine gets the SDK's interceptor on Android (Ktor's Darwin engine uses NSURLSession, which the iOS SDK
 * records as it is).
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createMobileAppStore, validateMobileApp, type MobileApp, type MobilePlatform } from "../app/mobile-apps";
import type { D1DatabaseLike } from "../mcp/task-store";

export const SDK_PACKAGE = "@hallwaytest/react-native";
export const IOS_SDK_POD = "HallwayTestKit";
/** The public git repository Xcode resolves the Swift package from (SwiftPM fetches packages only from git). */
export const IOS_SPM_REPO = "https://github.com/keen-mcp/hallwaytest-ios";
const PRODUCTION_ORIGIN = "https://mcp.hallwaytest.ai";
/**
 * The Swift package's tag for an SDK version served at this origin: production tags the version itself; any other
 * origin (stage) a prerelease of it, whose Package.swift points at that origin's zip. Prerelease tags are never picked
 * by a version range, so customers on production never get a stage build.
 */
export const spmTag = (version: string, origin: string) => (origin === PRODUCTION_ORIGIN ? version : `${version}-stage`);
const SDK_FILE = /^sdk\/(hallwaytest-react-native-(\d+)\.(\d+)\.(\d+)\.tgz)$/;
const IOS_SDK_FILE = /^sdk\/(HallwayTestKit-(\d+)\.(\d+)\.(\d+)\.podspec)$/;
export const ANDROID_SDK_GROUP = "ai.hallwaytest";
export const ANDROID_SDK_ARTIFACT = "hallwaytest-android";
const ANDROID_SDK_FILE = /^sdk\/(maven\/ai\/hallwaytest\/hallwaytest-android\/\d+\.\d+\.\d+\/hallwaytest-android-(\d+)\.(\d+)\.(\d+)\.pom)$/;
/** Where an SDK file lives in MOBILE_FILES; GET /sdk/<file> serves it. */
export const sdkObjectKey = (file: string) => `sdk/${file}`;

/**
 * A file of the native Android SDK's Maven repository (upload-sdk --android puts it under sdk/maven/), by its path in
 * the repository: ai/hallwaytest/<artifact>/<version>/<artifact>-<version>[-sources].<aar|jar|pom|module>[.<checksum>].
 */
export function mavenFileOf(repoPath: string): { artifact: string; version: string; contentType: string } | null {
  const m = /^ai\/hallwaytest\/(hallwaytest-[a-z]+)\/(\d+\.\d+\.\d+)\/\1-\2(?:-sources)?\.(aar|jar|pom|module)(\.(?:md5|sha1|sha256|sha512))?$/.exec(repoPath);
  if (!m) return null;
  const contentType = m[4] ? "text/plain; charset=utf-8" : { aar: "application/java-archive", jar: "application/java-archive", pom: "application/xml", module: "application/json" }[m[3]]!;
  return { artifact: m[1], version: m[2], contentType };
}

/** The SDK files GET /sdk/<file> serves, with their content type; null for any other path. */
export function sdkFileOf(pathname: string): { file: string; contentType: string } | null {
  if (pathname.startsWith("/sdk/maven/")) {
    const repoPath = pathname.slice("/sdk/maven/".length);
    const maven = mavenFileOf(repoPath);
    return maven && { file: `maven/${repoPath}`, contentType: maven.contentType };
  }
  const m = /^\/sdk\/(hallwaytest-[a-z-]+-\d+\.\d+\.\d+\.tgz|HallwayTestKit-\d+\.\d+\.\d+\.(?:xcframework\.zip|podspec))$/.exec(pathname);
  if (!m) return null;
  const file = m[1];
  const contentType = file.endsWith(".tgz") ? "application/gzip" : file.endsWith(".zip") ? "application/zip" : "text/plain; charset=utf-8";
  return { file, contentType };
}

const stepSchema = z.object({
  action: z.enum(["run", "edit", "check", "ask_user"]).describe("run: a command in the project root. edit: create or change a file. check: verify the result without a device. ask_user: stop and ask before doing it."),
  title: z.string(),
  onlyIf: z.string().optional().describe("Skip the step unless this holds."),
  run: z.string().optional(),
  file: z.string().optional(),
  ifMissing: z.string().optional().describe("The whole file to create when it does not exist yet."),
  changes: z.array(z.object({ where: z.string(), code: z.string() })).optional().describe("Merges into the existing file, in order."),
  keep: z.string().optional().describe("What must stay as it is in the existing file."),
  example: z.string().optional().describe("How the file can look afterwards, for reference."),
  checks: z.array(z.string()).optional(),
  note: z.string().optional(),
});
export type SetupStep = z.infer<typeof stepSchema>;

export const setupResultSchema = {
  app: z.object({ appKey: z.string(), name: z.string(), created: z.boolean(), urlScheme: z.string().nullable() }),
  endpoint: z.string(),
  sdk: z.object({ package: z.string(), version: z.string(), url: z.string() }),
  iosSdk: z.object({ package: z.string(), version: z.string(), url: z.string() }).optional().describe("kotlin-multiplatform: the iOS app's Swift package (sdk is the Android app's)."),
  recordings: z.object({ count: z.number(), lastAt: z.string().nullable(), page: z.string() }),
  instructions: z.string(),
  requirements: z.array(z.string()),
  steps: z.array(stepSchema),
  afterFirstRecording: z.array(z.string()),
};

export const SETUP_MOBILE_SDK_TOOL = {
  title: "Set Up Mobile SDK",
  description: `Installs the Hallway Test SDK in the user's React Native, Expo, native iOS (Swift), native Android (Kotlin) or Kotlin Multiplatform app, so the user and their team can record sessions of the app themselves and Hallway Test's testers can record usability tests of it (screen video, voice, taps, screens, network, logs, crashes), for audits with the mobile_* tools. Use when the user asks to set up Hallway Test, to record or audit their own mobile app, or to test a mobile app and the project does not have the SDK yet (${SDK_PACKAGE} in package.json, the ${IOS_SDK_POD} pod or Swift package, or ${ANDROID_SDK_GROUP}:${ANDROID_SDK_ARTIFACT} in Gradle), when list_mobile_apps is empty, or when create_usability_task needs an appKey the user does not have.

A native iOS app (an .xcodeproj or .xcworkspace and no react-native in package.json) is framework ios-native. Before calling, find the app target's name (the .xcodeproj's name is usually the same), whether the app is SwiftUI (an @main struct conforming to App) or UIKit (an AppDelegate, with a SceneDelegate when it uses scenes), the target's Info.plist (or that it has none because Xcode generates it), the URL scheme (CFBundleURLTypes) and the bundle ID (PRODUCT_BUNDLE_IDENTIFIER), and pass them as iosTarget (and iosScheme when the scheme that builds the app has another name), iosDeploymentTarget, uiFramework, entryFile (the App struct's file or AppDelegate.swift), sceneDelegateFile, infoPlist, urlScheme and appId (testerAppId when a tester configuration already exists). The SDK is added as a Swift package (Xcode's Add Package Dependencies; no Podfile, no workspace); pass iosInstall cocoapods instead only when the project already has a Podfile and the user wants the SDK there. For ios-native leave out platforms (always iOS), router, packageManager, buildSystem and buildTargets: those are for React Native and Expo.

A native Android app (Gradle with com.android.application and no react-native in package.json) is framework android-native. Before calling, find the app module (androidModule, usually app), whether its build files are Kotlin (.kts) or Groovy (gradleDsl), the Application subclass named by android:name in AndroidManifest.xml (entryFile; leave out when there is none), the launcher Activity's file (mainActivityFile), whether it depends on androidx.navigation (router androidx-navigation), whether it builds OkHttp clients (usesOkHttp), the applicationId of the release build (appId; testerAppId when a build type or flavor with its own applicationId already exists for testers), and the URL scheme of an existing intent filter (urlScheme). The SDK comes from Hallway Test's Maven repository. For android-native leave out platforms (always Android), packageManager, buildSystem and buildTargets.

A Kotlin Multiplatform app (a Gradle build with the org.jetbrains.kotlin.multiplatform plugin and an iosApp Xcode project, usually a Compose Multiplatform UI) is framework kotlin-multiplatform, even though it has an Android app module and an Xcode project. Before calling, find the shared module with the common code (sharedModule: shared, or composeApp in older templates), the module that builds the Android app (androidModule: androidApp, or the same composeApp when one module has both androidTarget() and com.android.application), the iOS framework's baseName in the shared module's binaries.framework { } (iosFramework, e.g. Shared or ComposeApp), whether the shared UI uses Navigation Compose (org.jetbrains.androidx.navigation: router androidx-navigation), whether the shared code makes requests with Ktor (usesKtor), and on the iOS side the same facts as for ios-native: iosTarget (usually iosApp), the SwiftUI App struct's file (iosEntryFile, often iosApp/iosApp/iOSApp.swift), infoPlist, iosDeploymentTarget; on the Android side the Application subclass (entryFile; leave out when there is none), mainActivityFile and gradleDsl. Pass urlScheme when either app has one (use the same scheme in both). One app key serves both apps; platforms limits the setup to one of them.

Before calling, read the project's package.json (an expo dependency means framework expo; expo-router or @react-navigation/native sets router; the lockfile sets packageManager), the Expo config (app.json or app.config.ts/js: scheme) and the root component file (for expo-router the root _layout.tsx, which may be under src/app), and pass it as entryFile.

The result is a plan with the endpoint and app key filled in. If you can edit files and run commands, apply it right away in order, without pasting it to the user first: run the run steps, make the edit steps (merge into existing files, keep what the step says to keep), then run the check step and fix what fails. Ask the user before every ask_user step (adding the package in Xcode, pod install, native builds). If you cannot edit the user's files, give the user the steps as instructions.

With an SDK older than 0.5.0, tester builds (TestFlight, Play testing tracks) need the SDK switched on in release builds; from 0.5.0 release builds include it and the plan has no tester-build steps. For those older SDKs, also read how the project builds releases and pass buildSystem: eas when eas.json builds them, fastlane when fastlane/Fastfile does (also when CI only runs a fastlane lane), ci-custom for another CI script (buildspec*.yml, .github/workflows/*, bitrise.yml, codemagic.yaml), local when they are built by hand. Pass the EAS profiles, fastlane lanes or CI jobs that build releases as buildTargets. For Expo, pass appId (ios.bundleIdentifier or android.package from the Expo config), and testerAppId when the config already picks a separate ID for tester builds.

Pass appKey to set up an existing app from list_mobile_apps, or appName to create a new app key. Without either, the account's only app is used. After the user records a test, call again with the same appKey: recordings.count shows whether the upload arrived.`,
  inputSchema: {
    framework: z.enum(["expo", "react-native", "ios-native", "android-native", "kotlin-multiplatform"]).describe("expo when package.json depends on expo, react-native for a bare React Native app, ios-native for a Swift or Objective-C iOS app without React Native, android-native for a Kotlin or Java Android app without React Native, kotlin-multiplatform for a Kotlin Multiplatform app (shared Kotlin code with an Android app and an iOS app, usually Compose Multiplatform)."),
    router: z.enum(["expo-router", "react-navigation", "androidx-navigation", "none"]).optional().describe("The app's navigation library, so recordings name each screen. expo-router when package.json has expo-router, react-navigation for @react-navigation/native. android-native: androidx-navigation when the app module depends on androidx.navigation (navigation-compose or navigation-fragment). kotlin-multiplatform: androidx-navigation when the shared code uses Navigation Compose (org.jetbrains.androidx.navigation:navigation-compose)."),
    entryFile: z.string().min(1).max(200).optional().describe("Path from the project root to the file that renders the app's root: the root _layout.tsx for expo-router (app/_layout.tsx or src/app/_layout.tsx), otherwise the root component (usually App.tsx). ios-native: the file with the @main App struct (SwiftUI) or AppDelegate.swift (UIKit). android-native: the app's Application subclass (android:name of <application> in AndroidManifest.xml); leave out when it has none."),
    androidModule: z.string().regex(/^[A-Za-z0-9_:-]+$/).max(80).optional().describe("android-native: the Gradle module that builds the app (com.android.application), default app. kotlin-multiplatform: the module that builds the Android app, default androidApp (composeApp when one module has both androidTarget() and com.android.application)."),
    sharedModule: z.string().regex(/^[A-Za-z0-9_:-]+$/).max(80).optional().describe("kotlin-multiplatform: the Gradle module with the shared Kotlin code (commonMain), default shared."),
    iosFramework: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(80).optional().describe("kotlin-multiplatform: baseName of the shared module's iOS framework (binaries.framework { baseName = … }), what Swift imports; default Shared."),
    iosEntryFile: z.string().min(1).max(200).optional().describe("kotlin-multiplatform: the iOS app's file with the @main App struct (often iosApp/iosApp/iOSApp.swift)."),
    usesKtor: z.boolean().optional().describe("kotlin-multiplatform: whether the shared code makes requests with Ktor (io.ktor:ktor-client-core)."),
    mainActivityFile: z.string().min(1).max(200).optional().describe("android-native: the launcher Activity's file (the <activity> with the MAIN/LAUNCHER intent filter)."),
    gradleDsl: z.enum(["kotlin", "groovy"]).optional().describe("android-native: kotlin when the build files are build.gradle.kts / settings.gradle.kts, groovy for build.gradle (default kotlin)."),
    usesOkHttp: z.boolean().optional().describe("android-native: whether the app builds OkHttp clients (OkHttpClient.Builder, Retrofit, Coil). Network requests are recorded only through OkHttp."),
    iosTarget: z.string().min(1).max(100).optional().describe("ios-native: the app target's name in Xcode (usually the .xcodeproj's name). The package's target, the Podfile's target block and the build check use it."),
    uiFramework: z.enum(["swiftui", "uikit"]).optional().describe("ios-native: swiftui when the app starts from an @main struct conforming to App, uikit when it starts from an AppDelegate (default swiftui)."),
    sceneDelegateFile: z.string().min(1).max(200).optional().describe("ios-native, UIKit: the SceneDelegate's file when the app uses scenes (UIApplicationSceneManifest in Info.plist)."),
    infoPlist: z.string().min(1).max(200).optional().describe("ios-native: path to the app target's Info.plist file (its INFOPLIST_FILE build setting), also when Xcode generates the rest (GENERATE_INFOPLIST_FILE together with INFOPLIST_FILE: the file's keys are merged in). generated only when the target has no INFOPLIST_FILE at all."),
    iosDeploymentTarget: z.string().regex(/^\d+(\.\d+)?$/).optional().describe("ios-native: the app target's deployment target (IPHONEOS_DEPLOYMENT_TARGET, e.g. 16.0); a new Podfile uses it when it is above 15.1."),
    iosScheme: z.string().min(1).max(100).optional().describe("ios-native: the Xcode scheme that builds the app, when it is not named like iosTarget (xcodebuild -list shows the schemes)."),
    iosInstall: z.enum(["spm", "cocoapods"]).optional().describe("ios-native: how the SDK is added. spm (default): a Swift package added in Xcode, no Podfile or workspace. cocoapods: a pod from Hallway Test's podspec, only when the project already uses CocoaPods (a Podfile next to the .xcodeproj) and the user wants the SDK there."),
    platforms: z.array(z.enum(["ios", "android"])).min(1).optional().describe("Platforms to set up (default both). kotlin-multiplatform: both unless the user wants only one of the two apps."),
    appKey: z.string().min(1).optional().describe("An existing app key from list_mobile_apps."),
    appName: z.string().min(1).max(80).optional().describe("Creates a new app key with this name when appKey is not given. Use the app's display name from app.json or the user."),
    urlScheme: z.string().min(1).max(64).optional().describe("The app's URL scheme without ://, from scheme in the Expo config or the iOS/Android config. Lets testers start a recording for a task from a link."),
    packageManager: z.enum(["npm", "yarn", "pnpm", "bun"]).optional().describe("From the project's lockfile (default npm)."),
    testerBuilds: z.boolean().optional().describe("Ignored from SDK 0.5.0, whose release builds include the SDK. Whether testers install a release build (TestFlight, Play internal testing), which needs the SDK linked into release. Default: true when platforms include ios, because Hallway Test's iOS testers always install from TestFlight; otherwise false. Pass false only when the user says every tester installs a debug build from the developer's machine."),
    buildSystem: z.enum(["eas", "fastlane", "ci-custom", "local"]).optional().describe("How release builds are made: eas (eas.json), fastlane (fastlane/Fastfile, also when CI runs a lane), ci-custom (buildspec*.yml, .github/workflows/*, bitrise.yml, codemagic.yaml without fastlane), local (by hand). Default eas for Expo, local for bare React Native."),
    buildTargets: z.array(z.string().min(1).max(80)).max(20).optional().describe("The EAS profiles, fastlane lanes or CI jobs that build releases, as named in the project (e.g. internal, production, apk_dev)."),
    appId: z.string().min(1).max(155).optional().describe("Expo: the store build's ios.bundleIdentifier (or android.package), used to propose a tester app ID. ios-native: the app's bundle ID (PRODUCT_BUNDLE_IDENTIFIER of the Release configuration). android-native: applicationId of the release build."),
    testerAppId: z.string().min(1).max(155).optional().describe("Only for SDKs older than 0.5.0 (from 0.5.0 every release build records and this is ignored). Expo: the bundle ID / application ID tester builds already use, when the app config picks a separate one for them. ios-native: the bundle ID of a build configuration that already exists for tester builds. android-native: the applicationId tester builds already use (a build type or flavor with its own applicationId or applicationIdSuffix)."),
    sameAppId: z.boolean().optional().describe("Only for SDKs older than 0.5.0, ignored from 0.5.0. Expo: true when the user decided tester builds keep the store app ID. The SDK is then switched on with HALLWAYTEST_IN_RELEASE=1 instead of release.bundleIds. Pass it only after the user said so. Not used for ios-native."),
  },
  outputSchema: setupResultSchema,
} as const;

type Framework = "expo" | "react-native" | "ios-native" | "android-native" | "kotlin-multiplatform";
type Router = "expo-router" | "react-navigation" | "androidx-navigation" | "none";

export type SetupArgs = {
  framework: Framework;
  router?: Router;
  entryFile?: string;
  platforms?: MobilePlatform[];
  appKey?: string;
  appName?: string;
  urlScheme?: string;
  packageManager?: "npm" | "yarn" | "pnpm" | "bun";
  testerBuilds?: boolean;
  buildSystem?: BuildSystem;
  buildTargets?: string[];
  appId?: string;
  testerAppId?: string;
  sameAppId?: boolean;
  iosTarget?: string;
  iosScheme?: string;
  iosInstall?: "spm" | "cocoapods";
  iosDeploymentTarget?: string;
  uiFramework?: "swiftui" | "uikit";
  sceneDelegateFile?: string;
  infoPlist?: string;
  androidModule?: string;
  mainActivityFile?: string;
  gradleDsl?: "kotlin" | "groovy";
  usesOkHttp?: boolean;
  sharedModule?: string;
  iosFramework?: string;
  iosEntryFile?: string;
  usesKtor?: boolean;
};

type BuildSystem = "eas" | "fastlane" | "ci-custom" | "local";

/** The first SDK version whose Expo plugin takes release.bundleIds. */
const RELEASE_BY_APP_ID = [0, 2, 0];
/** The first SDK version that runs in release builds by default, so tester builds need no setup of their own. */
const RELEASE_BY_DEFAULT = [0, 5, 0];
const atLeast = (version: string, minimum: number[]) => {
  const parts = version.split(".").map(Number);
  const i = minimum.findIndex((part, j) => part !== parts[j]);
  return i < 0 || parts[i] > minimum[i];
};
export const releaseByDefault = (sdkVersion: string) => atLeast(sdkVersion, RELEASE_BY_DEFAULT);

/** What a plan for SDK 0.5.0+ tells the user about release builds, with the way to keep the store build without it. */
function releaseNote(builds: string, optOut: string): string {
  return `The SDK also runs in release builds: ${builds} records with no extra setup, so testers can install any of them. Every user of a build with the SDK sees the ● Rec button (recording still needs the user to start it and confirm the system's screen-capture dialog). Tell the user once; if the store build must not record, ${optOut}`;
}
const RN_RELEASE_BUILDS = "a TestFlight, Play testing track or release APK build";
const RN_OPT_OUT = `add an entry for "${SDK_PACKAGE}" to the app's react-native.config.js with platforms.android.buildTypes ["debug"] and platforms.ios.configurations ["Debug"] for that build (it then has none of the SDK's code), or pass enabled: false to configure() in it.`;
const IOS_OPT_OUT = "pass enabled: false to HallwayTest.configure in that build, for example behind a compile flag of its configuration.";
const ANDROID_OPT_OUT = "pass enabled = false to HallwayTestConfig in that build, for example from a BuildConfig field of the store flavor.";

export type SetupEnv = { DB: D1DatabaseLike; MOBILE_FILES?: Pick<R2Bucket, "list"> };

/** The newest SDK tarball in the bucket, or null when none has been uploaded. */
export async function latestSdk(bucket: Pick<R2Bucket, "list">): Promise<{ file: string; version: string } | null> {
  return newest(bucket, "sdk/hallwaytest-react-native-", SDK_FILE);
}

/** The newest native iOS SDK podspec in the bucket, or null when none has been uploaded. */
export async function latestIosSdk(bucket: Pick<R2Bucket, "list">): Promise<{ file: string; version: string } | null> {
  return newest(bucket, "sdk/HallwayTestKit-", IOS_SDK_FILE);
}

/** The newest native Android SDK version in the bucket (by its hallwaytest-android POM), or null when none has been uploaded. */
export async function latestAndroidSdk(bucket: Pick<R2Bucket, "list">): Promise<{ file: string; version: string } | null> {
  return newest(bucket, "sdk/maven/ai/hallwaytest/hallwaytest-android/", ANDROID_SDK_FILE);
}

async function newest(bucket: Pick<R2Bucket, "list">, prefix: string, pattern: RegExp): Promise<{ file: string; version: string } | null> {
  let best: { file: string; version: string; parts: number[] } | null = null;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    for (const object of page.objects) {
      const match = pattern.exec(object.key);
      if (!match) continue;
      const parts = match.slice(2).map(Number);
      const newer = !best || (() => {
        const i = parts.findIndex((part, j) => part !== best!.parts[j]);
        return i >= 0 && parts[i] > best!.parts[i];
      })();
      if (newer) best = { file: match[1], version: parts.join("."), parts };
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return best && { file: best.file, version: best.version };
}

/**
 * `canCreate` is false when the caller's grant does not cover creating an app key; then only an
 * existing key can be set up.
 */
export async function setupMobileSdk(env: SetupEnv, ownerKey: string, origin: string, args: SetupArgs, canCreate: boolean): Promise<CallToolResult> {
  if (args.framework === "kotlin-multiplatform") return setupKotlinMultiplatform(env, ownerKey, origin, args, canCreate);
  const native = args.framework === "ios-native";
  const androidNative = args.framework === "android-native";
  if (native && args.platforms?.some((p) => p !== "ios")) return failure("framework ios-native is an iOS app: pass platforms [\"ios\"] or leave platforms out. An Android app needs its own setup.");
  if (androidNative && args.platforms?.some((p) => p !== "android")) return failure("framework android-native is an Android app: pass platforms [\"android\"] or leave platforms out. An iOS app needs its own setup.");
  // Before touching the app key: without a package to install there is nothing to set up.
  const latest = native ? latestIosSdk : androidNative ? latestAndroidSdk : latestSdk;
  const sdk = env.MOBILE_FILES ? await latest(env.MOBILE_FILES).catch(() => null) : null;
  if (!sdk) return failure(`The Hallway Test ${native ? "iOS SDK" : androidNative ? "Android SDK" : "SDK package"} is not available on this server yet, so it cannot be installed. Nothing was changed. Tell the user to contact Hallway Test support; do not install the SDK from another source.`);

  const platforms = native ? (["ios"] as MobilePlatform[]) : androidNative ? (["android"] as MobilePlatform[]) : args.platforms?.length ? [...new Set(args.platforms)] : (["ios", "android"] as MobilePlatform[]);
  const found = await appFor(env, ownerKey, args, platforms, canCreate);
  if ("error" in found) return found.error;
  const { app, created } = found;

  if (native) {
    const podspecUrl = `${origin}/sdk/${sdk.file}`;
    const spm = (args.iosInstall ?? "spm") === "spm";
    const tag = spmTag(sdk.version, origin);
    const notBuiltIn = spm
      ? "the HallwayTestKit library is not added to the app target (General ▸ Frameworks, Libraries, and Embedded Content)"
      : "the app was built from the .xcodeproj instead of the .xcworkspace (so without the pod)";
    const plan = {
      app: { appKey: app.appKey, name: app.name, created, urlScheme: app.urlScheme },
      endpoint: origin,
      sdk: spm ? { package: IOS_SDK_POD, version: tag, url: IOS_SPM_REPO } : { package: IOS_SDK_POD, version: sdk.version, url: podspecUrl },
      recordings: { count: app.sessionCount, lastAt: app.lastSessionAt, page: `${origin}/app?view=apps` },
      instructions: `Apply the steps in order in the user's project now: run steps are commands for the project root (the folder with the .xcodeproj), edit steps change one file (create it from ifMissing, or apply changes and keep what keep names), check verifies the result without a device. Ask the user before each ask_user step. Never edit project.pbxproj yourself: what lives there is an ask_user step (${spm ? "adding the package in Xcode" : "pod install"} changes it, which is expected). Without access to the user's files, give the user these steps as instructions.`,
      requirements: [
        spm
          ? "iOS 15.1 or newer as the deployment target and Xcode 26 or newer (Swift Package Manager is built into Xcode; no CocoaPods)."
          : "iOS 15.1 or newer as the deployment target, Xcode 26 or newer, and CocoaPods (pod --version; install with brew install cocoapods or gem install cocoapods).",
        "Video and microphone record on a real iPhone only; on the Simulator a session records everything else.",
      ],
      steps: iosNativeSteps({ ...args, origin, appKey: app.appKey, urlScheme: app.urlScheme ?? undefined, podspecUrl, sdkVersion: sdk.version, spmTag: spm ? tag : undefined }),
      afterFirstRecording: [
        "On the iPhone: tap ● Rec, allow screen recording (and the microphone), use the app, then tap ■.",
        `Call setup_mobile_sdk again with appKey ${app.appKey}: recordings.count goes up once the upload finishes. The recording opens at ${origin}/sessions/<id>.`,
        releaseByDefault(sdk.version)
          ? `No ● Rec button means HallwayTest.configure did not run, it ran with enabled: false, or ${notBuiltIn}.`
          : `No ● Rec button means HallwayTest.configure did not run, ${notBuiltIn}, or it is a release build whose bundle ID is not in releaseBundleIds.`,
      ],
    };
    return { content: [{ type: "text", text: renderPlan(plan, "swift") }], structuredContent: plan };
  }

  if (androidNative) {
    const mavenUrl = `${origin}/sdk/maven`;
    const plan = {
      app: { appKey: app.appKey, name: app.name, created, urlScheme: app.urlScheme },
      endpoint: origin,
      sdk: { package: `${ANDROID_SDK_GROUP}:${ANDROID_SDK_ARTIFACT}`, version: sdk.version, url: mavenUrl },
      recordings: { count: app.sessionCount, lastAt: app.lastSessionAt, page: `${origin}/app?view=apps` },
      instructions: "Apply the steps in order in the user's project now: run steps are commands for the project root (the folder with settings.gradle(.kts) and gradlew), edit steps change one file (create it from ifMissing, or apply changes and keep what keep names), check verifies the result without a device. Ask the user before each ask_user step. Without access to the user's files, give the user these steps as instructions.",
      requirements: [
        "minSdk 24 or higher, compileSdk 36, Android Gradle Plugin 8 and Kotlin 2.1 or newer (Java apps work too).",
        "Screen video and microphone record on a device or an emulator; the tester confirms screen sharing at every start.",
      ],
      steps: androidNativeSteps({ ...args, origin, appKey: app.appKey, urlScheme: app.urlScheme ?? undefined, mavenUrl, sdkVersion: sdk.version }),
      afterFirstRecording: [
        "On the device: tap ● Rec, allow screen sharing (and the microphone), use the app, then tap ■.",
        `Call setup_mobile_sdk again with appKey ${app.appKey}: recordings.count goes up once the upload finishes. The recording opens at ${origin}/sessions/<id>.`,
        releaseByDefault(sdk.version)
          ? "No ● Rec button means HallwayTest.configure did not run (the Application class is not registered in the manifest) or ran with enabled = false (logcat tag HallwayTest says which)."
          : "No ● Rec button means HallwayTest.configure did not run (the Application class is not registered in the manifest), or it is a release build whose applicationId is not in releaseApplicationIds (logcat tag HallwayTest says which).",
      ],
    };
    return { content: [{ type: "text", text: renderPlan(plan, "kotlin") }], structuredContent: plan };
  }

  const tarballUrl = `${origin}/sdk/${sdk.file}`;
  const plan = {
    app: { appKey: app.appKey, name: app.name, created, urlScheme: app.urlScheme },
    endpoint: origin,
    sdk: { package: SDK_PACKAGE, version: sdk.version, url: tarballUrl },
    recordings: { count: app.sessionCount, lastAt: app.lastSessionAt, page: `${origin}/app?view=apps` },
    instructions: "Apply the steps in order in the user's project now: run steps are commands for the project root, edit steps change one file (create it from ifMissing, or apply changes and keep what keep names), check verifies the result without a device. Ask the user before each ask_user step. Without access to the user's files, give the user these steps as instructions.",
    requirements: [
      "React Native 0.79 or newer with the New Architecture (the default since 0.76; check that newArchEnabled is not false).",
      ...(args.framework === "expo" ? ["Expo SDK 53 or newer, run as a development build. Expo Go cannot load the SDK."] : []),
      ...(platforms.includes("ios") ? ["iOS 15.1 or newer and a Mac with Xcode to build; video records on a real iPhone only, not the Simulator."] : []),
      ...(platforms.includes("android") ? ["Android minSdk 24; screen video needs Android 8.0 or newer."] : []),
    ],
    steps: setupSteps({ ...args, platforms, origin, appKey: app.appKey, tarballUrl, sdkVersion: sdk.version }),
    afterFirstRecording: [
      "On a device: tap ● Rec, allow screen recording (and the microphone), use the app, then tap ■.",
      `Call setup_mobile_sdk again with appKey ${app.appKey}: recordings.count goes up once the upload finishes. The recording opens at ${origin}/sessions/<id>.`,
      releaseByDefault(sdk.version)
        ? "No ● Rec button means the native app was not rebuilt after installing, the app's own react-native.config.js leaves this build out, or the app runs in Expo Go."
        : `No ● Rec button means the native app was not rebuilt after installing, the build is a release build without the SDK (for a tester build: ${args.framework === "expo" && atLeast(sdk.version, RELEASE_BY_APP_ID) ? "its app ID is not in release.bundleIds, or " : ""}HALLWAYTEST_IN_RELEASE was not set where pod install and Gradle ran), or the app runs in Expo Go.`,
    ],
  };
  return { content: [{ type: "text", text: renderPlan(plan) }], structuredContent: plan };
}

/** The app key to set up: the one passed, a new one (appName), or the account's only app. */
async function appFor(env: SetupEnv, ownerKey: string, args: SetupArgs, platforms: MobilePlatform[], canCreate: boolean): Promise<{ app: MobileApp; created: boolean } | { error: CallToolResult }> {
  const apps = createMobileAppStore(env.DB);
  let app: MobileApp | null;
  let created = false;
  if (args.appKey) {
    app = await apps.get(ownerKey, args.appKey);
    if (!app || app.revokedAt) return { error: failure("appKey is not one of this account's live app keys. Call list_mobile_apps, or pass appName instead to create a new key.") };
  } else if (args.appName) {
    if (!canCreate) return { error: failure("Creating an app key needs the tests:dispatch scope. Ask the user to create one on the Mobile apps page and pass it as appKey.") };
    const fields = validateMobileApp({ name: args.appName, platform: platforms.length === 1 ? platforms[0] : null, urlScheme: args.urlScheme ?? null });
    if ("error" in fields) return { error: failure(`${fields.error}. No app key was created.`) };
    app = await apps.create(ownerKey, { name: fields.name!, platform: fields.platform ?? null, urlScheme: fields.urlScheme ?? null });
    created = true;
  } else {
    const live = (await apps.list(ownerKey)).filter((a) => !a.revokedAt);
    if (live.length !== 1) {
      return { error: failure(live.length
        ? `This account has ${live.length} apps: ${live.map((a) => `${a.name} (${a.appKey})`).join(", ")}. Ask the user which one this project is and call again with its appKey, or pass appName for a new one.`
        : "This account has no app key yet. Call again with appName set to the app's name to create one.") };
    }
    app = live[0];
  }

  // A scheme given now fills in a key that was created without one, so tasks get start links.
  if (!created && args.urlScheme && !app.urlScheme) {
    const fields = validateMobileApp({ urlScheme: args.urlScheme }, true);
    if (!("error" in fields)) app = (await apps.update(ownerKey, app.appKey, { urlScheme: fields.urlScheme ?? null })) ?? app;
  }
  return { app, created };
}

/** framework kotlin-multiplatform: the Android app gets the Android SDK, iosApp the Swift package, the shared code a bridge. */
async function setupKotlinMultiplatform(env: SetupEnv, ownerKey: string, origin: string, args: SetupArgs, canCreate: boolean): Promise<CallToolResult> {
  const platforms = args.platforms?.length ? [...new Set(args.platforms)] : (["ios", "android"] as MobilePlatform[]);
  const android = platforms.includes("android");
  const ios = platforms.includes("ios");
  const androidSdk = android && env.MOBILE_FILES ? await latestAndroidSdk(env.MOBILE_FILES).catch(() => null) : null;
  const iosSdk = ios && env.MOBILE_FILES ? await latestIosSdk(env.MOBILE_FILES).catch(() => null) : null;
  if ((android && !androidSdk) || (ios && !iosSdk)) {
    return failure(`The Hallway Test ${android && !androidSdk ? "Android SDK" : "iOS SDK"} is not available on this server yet, so it cannot be installed. Nothing was changed. Tell the user to contact Hallway Test support; do not install the SDK from another source.`);
  }

  const found = await appFor(env, ownerKey, args, platforms, canCreate);
  if ("error" in found) return found.error;
  const { app, created } = found;

  const mavenUrl = `${origin}/sdk/maven`;
  const tag = iosSdk ? spmTag(iosSdk.version, origin) : undefined;
  const androidPlan = androidSdk ? { package: `${ANDROID_SDK_GROUP}:${ANDROID_SDK_ARTIFACT}`, version: androidSdk.version, url: mavenUrl } : null;
  const iosPlan = iosSdk ? { package: IOS_SDK_POD, version: tag!, url: IOS_SPM_REPO } : null;
  const iosTarget = args.iosTarget ?? "iosApp";
  const plan = {
    app: { appKey: app.appKey, name: app.name, created, urlScheme: app.urlScheme },
    endpoint: origin,
    sdk: (androidPlan ?? iosPlan)!,
    ...(androidPlan && iosPlan ? { iosSdk: iosPlan } : {}),
    recordings: { count: app.sessionCount, lastAt: app.lastSessionAt, page: `${origin}/app?view=apps` },
    instructions: `Apply the steps in order in the user's project now: Gradle commands run in the project root (the folder with settings.gradle.kts and gradlew)${ios ? `, xcodebuild in the folder with ${iosTarget}.xcodeproj (usually ${iosTarget}/)` : ""}; edit steps change one file (create it from ifMissing, or apply changes and keep what keep names), check verifies the result without a device. Ask the user before each ask_user step.${ios ? " Never edit project.pbxproj yourself: adding the Swift package is an ask_user step in Xcode." : ""} Without access to the user's files, give the user these steps as instructions.`,
    requirements: [
      ...(android ? ["Android: minSdk 24 or higher, compileSdk 36, Android Gradle Plugin 8 or 9, Kotlin 2.1 or newer."] : []),
      ...(ios ? ["iOS: deployment target 15.1 or newer and Xcode 26 or newer on a Mac; the SDK comes as a Swift package (no CocoaPods). Video and microphone record on a real iPhone only."] : []),
      "Kotlin Multiplatform with Compose Multiplatform or native UI per platform; the shared code needs no Hallway Test dependency in commonMain.",
    ],
    steps: kotlinMultiplatformSteps({ ...args, platforms, origin, appKey: app.appKey, urlScheme: app.urlScheme ?? undefined, mavenUrl, androidSdkVersion: androidSdk?.version, iosSdkVersion: iosSdk?.version, spmTag: tag, podspecUrl: iosSdk ? `${origin}/sdk/${iosSdk.file}` : "" }),
    afterFirstRecording: [
      `On a device: tap ● Rec, allow screen ${android ? "sharing" : "recording"} (and the microphone), use the app, then tap ■.${android && ios ? " Try both apps: they share the app key." : ""}`,
      `Call setup_mobile_sdk again with appKey ${app.appKey}: recordings.count goes up once the upload finishes. The recording opens at ${origin}/sessions/<id>.`,
      "No ● Rec button means HallwayTest.configure did not run: on Android the Application class is not registered in the manifest (logcat tag HallwayTest says why), on iOS the App struct's init() does not call it or the HallwayTestKit library is not added to the app target.",
      ios ? "Screens on iOS come from HallwayTestScreens.tracker: if an iOS recording shows only one screen, the Swift side did not set the tracker, or the shared navigation does not call TrackScreens / HallwayTestScreens.track." : "",
    ].filter(Boolean),
  };
  return { content: [{ type: "text", text: renderPlan(plan, "kotlin") }], structuredContent: plan };
}

/**
 * The Kotlin Multiplatform plan: the Android app's steps (android-native, in the Android app module), then the bridge
 * in the shared module, then the iOS app's steps (ios-native with a Swift package) and the Swift side of the bridge.
 */
export function kotlinMultiplatformSteps(input: SetupArgs & { platforms: MobilePlatform[]; origin: string; appKey: string; urlScheme?: string; mavenUrl: string; androidSdkVersion?: string; iosSdkVersion?: string; spmTag?: string; podspecUrl: string }): SetupStep[] {
  const android = input.platforms.includes("android") && !!input.androidSdkVersion;
  const ios = input.platforms.includes("ios") && !!input.iosSdkVersion;
  const shared = (input.sharedModule ?? "shared").replace(/^:/, "");
  const sharedPath = shared.replace(/:/g, "/");
  const androidModule = (input.androidModule ?? "androidApp").replace(/^:/, "");
  const oneModule = androidModule === shared;
  const navigation = input.router === "androidx-navigation";
  const ktor = !!input.usesKtor;
  const framework = input.iosFramework ?? "Shared";
  const sharedBuild = `${sharedPath}/build.gradle.kts`;
  const pkgDir = "<package path>";
  const steps: SetupStep[] = [];

  // Android app: the android-native plan in the Android app module (screens and Ktor come from the shared steps).
  let androidTail: SetupStep[] = [];
  if (android) {
    const androidSteps = androidNativeSteps({ ...input, framework: "android-native", androidModule, router: "none", usesOkHttp: input.usesOkHttp, sdkVersion: input.androidSdkVersion!, androidSourceSet: oneModule ? "androidMain" : "main" });
    const tailAt = androidSteps.findIndex((step) => step.action === "check");
    const labelled = androidSteps.map((step) => ({ ...step, title: `Android: ${step.title}` }));
    androidTail = labelled.slice(tailAt);
    steps.push(...labelled.slice(0, tailAt));
  }

  // Shared module: the Android SDK where shared Android code calls it, and the bridge.
  const dep = (artifact: string) => `implementation("${ANDROID_SDK_GROUP}:${artifact}:${input.androidSdkVersion}")`;
  const sharedDeps = android ? [
    ...(!oneModule && (navigation || ktor) ? [dep(ANDROID_SDK_ARTIFACT)] : []),
    ...(navigation ? [dep("hallwaytest-navigation")] : []),
  ] : [];
  if (sharedDeps.length) {
    steps.push({
      action: "edit",
      title: "Add the SDK to the shared module's Android code",
      file: sharedBuild,
      changes: [{ where: "kotlin { sourceSets { androidMain.dependencies { … } } } (create androidMain.dependencies { } if missing)", code: sharedDeps.join("\n") }],
      keep: "The other source sets and dependencies. commonMain and iosMain get nothing from Hallway Test. If the project keeps every dependency in gradle/libs.versions.toml, add hallwaytest there and reference it.",
      note: navigation
        ? "Compose Multiplatform's Navigation Compose is androidx.navigation on Android, so the Android SDK follows the NavController with hallwaytest-navigation."
        : "The shared module's Android code adds the SDK's interceptor to Ktor's OkHttp engine.",
    });
  }

  const bridgeLines = [
    "/**",
    " * Hallway Test screen names from shared code. On iOS the Compose UI is one UIViewController, so the iOS app sets",
    " * tracker to HallwayTest.trackScreen and every screen of the shared navigation is passed to it.",
    " */",
    "object HallwayTestScreens {",
    "  var tracker: ((name: String, params: Map<String, String>) -> Unit)? = null",
    "",
    "  fun track(name: String, params: Map<String, String> = emptyMap()) {",
    "    tracker?.invoke(name, params)",
    "  }",
    "}",
    ...(navigation ? ["", "/** Names each destination of nav as a screen in Hallway Test recordings. */", "@Composable", "expect fun TrackScreens(nav: NavHostController)"] : []),
    ...(ktor ? ["", "/** Ktor engine whose requests Hallway Test records: OkHttp with the SDK's interceptor on Android, Darwin on iOS. */", "expect fun hallwayTestHttpEngine(): HttpClientEngine"] : []),
  ];
  const imports = (...names: string[]) => names.map((n) => `import ${n}`).join("\n");
  steps.push({
    action: "edit",
    title: "Add the screen bridge to the shared code",
    file: `${sharedPath}/src/commonMain/kotlin/${pkgDir}/HallwayTestScreens.kt`,
    ifMissing: [
      "package <the shared module's package>",
      "",
      ...(navigation || ktor ? [imports(...(navigation ? ["androidx.compose.runtime.Composable", "androidx.navigation.NavHostController"] : []), ...(ktor ? ["io.ktor.client.engine.HttpClientEngine"] : [])), ""] : []),
      ...bridgeLines,
      "",
    ].join("\n"),
    note: "Use the package of the shared module's other commonMain code and the matching folder. It has no Hallway Test dependency: the platform apps plug the SDK in.",
  });

  if (navigation || ktor) {
    const androidActual = android ? [
      "package <the shared module's package>",
      "",
      imports(...[
        "ai.hallwaytest.android.HallwayTest",
        ...(navigation ? ["ai.hallwaytest.android.navigation.trackNavigation", "androidx.compose.runtime.Composable", "androidx.compose.runtime.LaunchedEffect", "androidx.navigation.NavHostController"] : []),
        ...(ktor ? ["io.ktor.client.engine.HttpClientEngine", "io.ktor.client.engine.okhttp.OkHttp"] : []),
      ]),
      ...(navigation ? ["", "@Composable", "actual fun TrackScreens(nav: NavHostController) {", "  LaunchedEffect(nav) { HallwayTest.trackNavigation(nav) }", "}"] : []),
      ...(ktor ? ["", "actual fun hallwayTestHttpEngine(): HttpClientEngine = OkHttp.create {", "  addInterceptor(HallwayTest.okHttpInterceptor())", "}"] : []),
      "",
    ] : [
      "package <the shared module's package>",
      "",
      imports(...(navigation ? ["androidx.compose.runtime.Composable", "androidx.navigation.NavHostController"] : []), ...(ktor ? ["io.ktor.client.engine.HttpClientEngine", "io.ktor.client.engine.okhttp.OkHttp"] : [])),
      ...(navigation ? ["", "@Composable", "actual fun TrackScreens(nav: NavHostController) {}"] : []),
      ...(ktor ? ["", "actual fun hallwayTestHttpEngine(): HttpClientEngine = OkHttp.create()"] : []),
      "",
    ];
    steps.push({
      action: "edit",
      title: "Android side of the bridge",
      file: `${sharedPath}/src/androidMain/kotlin/${pkgDir}/HallwayTestScreens.android.kt`,
      ifMissing: androidActual.join("\n"),
      note: [
        ktor ? "androidMain needs io.ktor:ktor-client-okhttp (same version as ktor-client-core) in androidMain.dependencies; add it if it is missing." : "",
        navigation && android ? "Each destination is recorded as a screen with its route and arguments." : "",
      ].filter(Boolean).join(" ") || undefined,
    });
    const iosActual = [
      "package <the shared module's package>",
      "",
      imports(...(navigation ? ["androidx.compose.runtime.Composable", "androidx.compose.runtime.LaunchedEffect", "androidx.navigation.NavHostController"] : []), ...(ktor ? ["io.ktor.client.engine.HttpClientEngine", "io.ktor.client.engine.darwin.Darwin"] : [])),
      ...(navigation ? [
        "",
        "@Composable",
        "actual fun TrackScreens(nav: NavHostController) {",
        "  LaunchedEffect(nav) {",
        "    nav.currentBackStackEntryFlow.collect { entry ->",
        "      val route = entry.destination.route ?: return@collect",
        "      val params = entry.destination.arguments.keys",
        "        .mapNotNull { key -> entry.savedStateHandle.get<Any>(key)?.let { key to it.toString() } }",
        "        .toMap()",
        "      HallwayTestScreens.track(route, params)",
        "    }",
        "  }",
        "}",
      ] : []),
      ...(ktor ? ["", "/** NSURLSession underneath, which HallwayTestKit records. */", "actual fun hallwayTestHttpEngine(): HttpClientEngine = Darwin.create()"] : []),
      "",
    ];
    steps.push({
      action: "edit",
      title: "iOS side of the bridge",
      file: `${sharedPath}/src/iosMain/kotlin/${pkgDir}/HallwayTestScreens.ios.kt`,
      ifMissing: iosActual.join("\n"),
      note: [
        ktor ? "iosMain needs io.ktor:ktor-client-darwin in iosMain.dependencies; add it if it is missing." : "",
        "If the project has other Kotlin targets (jvm, js, wasmJs), give each the same actuals: TrackScreens can do nothing there, and the engine is the one that target already uses.",
      ].filter(Boolean).join(" "),
    });
  }

  if (navigation) {
    steps.push({
      action: "edit",
      title: "Name screens from the shared navigation",
      file: "the shared composable that creates the NavController (rememberNavController(), usually App.kt in commonMain)",
      changes: [{ where: "right after val navController = rememberNavController()", code: "TrackScreens(navController)" }],
      keep: "The NavHost and its routes.",
      note: "Screens are named by route (with type-safe routes, the route class's name) and their arguments.",
    });
  } else {
    steps.push({
      action: "edit",
      title: "Name the main screens",
      file: "the shared code that switches screens (the navigation library's screen change callback, or each screen's composable)",
      changes: [{ where: "when a screen is shown (for a composable: LaunchedEffect(Unit) { … } at its top)", code: "HallwayTestScreens.track(\"Checkout\")" }],
      note: "Optional but recommended: recordings then show the screens of the shared UI by name on both platforms.",
    });
    if (android) {
      steps.push({
        action: "edit",
        title: "Android: pass screen names to the SDK",
        file: input.entryFile ?? "the Application class that calls HallwayTest.configure",
        changes: [{ where: "onCreate(), right after HallwayTest.configure(…)", code: "HallwayTestScreens.tracker = { name, params -> HallwayTest.trackScreen(name, params) }" }],
        keep: "The configure call.",
      });
    }
  }

  if (ktor) {
    steps.push({
      action: "edit",
      title: "Record Ktor requests",
      file: "where the shared code creates its HttpClient",
      changes: [{ where: "HttpClient { … } (or HttpClient(SomeEngine) { … }): pass the engine first, keep the configuration block", code: "HttpClient(hallwayTestHttpEngine()) {\n  // the client's existing configuration\n}" }],
      keep: "The client's plugins and settings. If the app already picks an engine per platform with its own expect/actual, use that instead: add .addInterceptor(HallwayTest.okHttpInterceptor()) in its Android OkHttp engine block (engine { addInterceptor(…) }) and change nothing on iOS.",
      note: "Requests are recorded with redacted secrets (authorization and cookie headers).",
    });
  }

  if (android) steps.push(...androidTail);

  if (ios) {
    const iosSteps = iosNativeSteps({
      ...input,
      framework: "ios-native",
      iosTarget: input.iosTarget ?? "iosApp",
      uiFramework: "swiftui",
      entryFile: input.iosEntryFile,
      iosInstall: "spm",
      sdkVersion: input.iosSdkVersion!,
      spmTag: input.spmTag,
    }).filter((step) => step.title !== "Name the main SwiftUI screens");
    const startAt = iosSteps.findIndex((step) => step.title === "Start the SDK");
    iosSteps.splice(startAt + 1, 0, {
      action: "edit",
      title: "Pass screens of the shared UI to the iOS SDK",
      file: input.iosEntryFile ?? "the file with the @main App struct (often iosApp/iosApp/iOSApp.swift)",
      changes: [
        { where: "imports at the top (unless the file already imports it)", code: `import ${framework}` },
        { where: "the App struct's init(), right after HallwayTest.configure(…)", code: "HallwayTestScreens.shared.tracker = { name, params in\n  HallwayTest.trackScreen(name, params: params)\n}" },
      ],
      keep: "The configure call and the rest of init().",
      note: `${framework} is the shared module's iOS framework (binaries.framework { baseName }). Kotlin's object HallwayTestScreens is HallwayTestScreens.shared in Swift.`,
    });
    steps.push(...iosSteps.map((step) => ({ ...step, title: `iOS: ${step.title}` })));
  }
  return steps;
}

/** The plan itself, separate from the key lookup so it can be tested on its own. */
export function setupSteps(input: SetupArgs & { platforms: MobilePlatform[]; origin: string; appKey: string; tarballUrl: string; sdkVersion: string }): SetupStep[] {
  const { framework, platforms, origin, appKey } = input;
  const expo = framework === "expo";
  const router: Router = input.router ?? "none";
  const ios = platforms.includes("ios");
  const android = platforms.includes("android");
  const packageManager = input.packageManager ?? "npm";
  const add = { npm: "npm install", yarn: "yarn add", pnpm: "pnpm add", bun: "bun add" }[packageManager];
  const steps: SetupStep[] = [];

  // Tester builds. With SDK 0.2.0+ an Expo app switches the SDK on by app ID (release.bundleIds), decided at
  // prebuild; older SDKs, bare apps and tester builds that keep the store ID use HALLWAYTEST_IN_RELEASE=1.
  // SDK 0.5.0+ runs in release builds by default: no tester-build steps.
  const inRelease = releaseByDefault(input.sdkVersion);
  const testerBuilds = !inRelease && (input.testerBuilds ?? ios);
  const buildSystem: BuildSystem = input.buildSystem ?? (expo ? "eas" : "local");
  const byAppId = testerBuilds && expo && !input.sameAppId && atLeast(input.sdkVersion, RELEASE_BY_APP_ID);
  const testerId = input.testerAppId ?? (input.appId ? `${input.appId}.testers` : "<tester app ID>");
  const targets = [...new Set(input.buildTargets ?? [])];
  const tester: Tester = {
    buildSystem,
    // Without an explicit buildSystem the EAS steps are conditional and local commands are offered too.
    guessed: !input.buildSystem,
    variable: byAppId ? { name: "APP_VARIANT", value: "testers" } : { name: "HALLWAYTEST_IN_RELEASE", value: "1" },
    byAppId,
    testerId,
    target: targets.length === 1 ? targets[0] : undefined,
    chosen: targets.length > 1,
    expo,
    ios,
    android,
  };

  steps.push({
    action: "run",
    title: "Install the package",
    // name@url works the same in npm, yarn (classic and berry), pnpm and bun.
    run: `${add} ${SDK_PACKAGE}@${input.tarballUrl}`,
    note: `The SDK is installed from Hallway Test's server, not from the npm registry. The URL goes into package.json and the lockfile, so CI and other machines install the same version.${inRelease ? ` ${releaseNote(RN_RELEASE_BUILDS, RN_OPT_OUT)}` : ""}`,
  });

  // A lockfile written by a newer package manager than the CI's can fail its frozen install (a customer's local
  // npm 11 wrote one that EAS's npm ci rejected), and that only shows up in the first CI build.
  const frozen = {
    npm: "npx npm@<CI npm version> ci --dry-run",
    yarn: "npx yarn@<CI yarn version> install --frozen-lockfile (Yarn 1) or yarn install --immutable (Yarn 2+, version from packageManager in package.json)",
    pnpm: "npx pnpm@<CI pnpm version> install --frozen-lockfile",
    bun: "bun install --frozen-lockfile (with the CI's bun version)",
  }[packageManager];
  const reinstall = { npm: "npx npm@<CI npm version> install", yarn: "yarn install with that yarn version", pnpm: "npx pnpm@<CI pnpm version> install", bun: "bun install with that bun version" }[packageManager];
  steps.push({
    action: "check",
    title: "Check the lockfile against the CI's package manager",
    onlyIf: "the project is built in CI or on EAS, which install with a frozen lockfile (npm ci, --frozen-lockfile, --immutable)",
    checks: [
      `Find the version CI uses. EAS: the npm that comes with the profile's node in eas.json (build.<profile>.node), otherwise the build image's default; a yarn / pnpm / bun field in the profile pins those. Other CI: .nvmrc or .node-version, engines in package.json, packageManager in package.json, or the Node / runtime version in the CI config (buildspec runtime-versions, actions/setup-node).`,
      `Run ${frozen}. It must pass.`,
      `If it reports the lockfile out of sync with package.json, reinstall with that version (${reinstall}) and commit the lockfile.`,
    ],
  });

  // Native config.
  if (expo) {
    if (byAppId && !input.testerAppId) {
      steps.push({
        action: "ask_user",
        title: "Choose an app ID for tester builds",
        file: "app.config.js (create it next to app.json if the project has only app.json; a dynamic config gets app.json's contents as config)",
        changes: [{
          where: "the config the file returns: pick the IDs from an env variable",
          code: `const testers = process.env.APP_VARIANT === 'testers';\n// ios.bundleIdentifier and android.package:\nbundleIdentifier: testers ? '${testerId}' : '${input.appId ?? "<store app ID>"}',\npackage: testers ? '${testerId}' : '${input.appId ?? "<store app ID>"}',`,
        }],
        keep: "The store build's IDs exactly as they are when APP_VARIANT is not set, and the rest of the config.",
        example: `module.exports = ({ config }) => {\n  const testers = process.env.APP_VARIANT === 'testers';\n  return {\n    ...config,\n    ios: { ...config.ios, bundleIdentifier: testers ? '${testerId}' : config.ios.bundleIdentifier },\n    android: { ...config.android, package: testers ? '${testerId}' : config.android.package },\n  };\n};`,
        note: [
          `Ask the user before changing anything: propose ${testerId} as the ID of the builds testers install, chosen in app.config.js from APP_VARIANT. The SDK is then linked into release builds with that ID only, so a store build cannot contain it.`,
          ios ? "A new iOS bundle ID needs its own app in App Store Connect (and its own TestFlight), plus signing for it." : "",
          android ? "A new Android application ID needs its own Play Console app (internal testing track) or Firebase App Distribution." : "",
          "If iOS and Android use different store IDs, give each its own tester ID and list both in release.bundleIds.",
          "If the user wants tester builds to keep the store app ID, call setup_mobile_sdk again with sameAppId: true; the plan then uses HALLWAYTEST_IN_RELEASE=1 instead.",
        ].filter(Boolean).join(" "),
      });
    }
    const entry = byAppId
      ? `["${SDK_PACKAGE}", { "release": { "bundleIds": ["${testerId}"] } }]`
      : `"${SDK_PACKAGE}"`;
    steps.push({
      action: "edit",
      title: "Add the config plugin",
      file: "app.json",
      changes: [{
        where: byAppId
          ? `expo.plugins: append as the last entry (create the array if there is none). If an entry for "${SDK_PACKAGE}" exists, merge release.bundleIds into its options instead`
          : "expo.plugins: append as the last entry (create the array if there is none)",
        code: entry,
      }],
      keep: byAppId
        ? "Every existing plugin with its options, the SDK entry's own options (microphone, ios) and the rest of the config."
        : "Every existing plugin with its options, and the rest of the config.",
      note: [
        "When the project has app.config.ts or app.config.js, add the entry to the plugins array that file returns instead (app.json is enough only when that file passes config.plugins through).",
        byAppId ? `Use the tester app ID the user agreed to. At expo prebuild the plugin compares ios.bundleIdentifier and android.package with release.bundleIds and links the SDK into release builds only on a match; the prebuild log prints one line per platform saying which way it went.` : "",
        `To record without the microphone, add "microphone": false to the options (["${SDK_PACKAGE}", { "microphone": false }]). The plugin adds the iOS microphone text; Android needs nothing.`,
      ].filter(Boolean).join(" "),
    });
  } else if (ios) {
    steps.push({
      action: "edit",
      title: "Add the microphone text on iOS",
      file: "ios/<AppName>/Info.plist (the folder with AppDelegate)",
      changes: [{ where: "inside the top-level <dict>, unless NSMicrophoneUsageDescription is already there", code: "<key>NSMicrophoneUsageDescription</key>\n<string>Test sessions record the microphone together with the screen, so your comments while testing can be heard.</string>" }],
      keep: "Every other key. An existing NSMicrophoneUsageDescription stays as it is.",
      note: "Autolinking does the rest: nothing goes into AppDelegate, Podfile, Gradle files or MainApplication.",
    });
  }

  // Code.
  const entry = input.entryFile ?? (router === "expo-router" ? "app/_layout.tsx (or src/app/_layout.tsx)" : expo ? "App.tsx (the root component the entry point registers)" : "App.tsx (the component index.js registers)");
  const configure = `HallwayTest.configure({\n  endpoint: '${origin}',\n  appKey: '${appKey}',\n});`;
  const track = router === "expo-router"
    ? "const navigationRef = useNavigationContainerRef();\nuseEffect(() => HallwayTest.trackNavigation(navigationRef, { router: 'expo-router' }), [navigationRef]);"
    : "const navigationRef = useNavigationContainerRef();\nuseEffect(() => HallwayTest.trackNavigation(navigationRef), [navigationRef]);";
  const imports = [
    `import { HallwayTest, HallwayTestButton, HallwayTestProvider } from '${SDK_PACKAGE}';`,
    ...(router === "none" ? [] : ["import { useEffect } from 'react';"]),
    ...(router === "expo-router" ? ["import { useNavigationContainerRef } from 'expo-router';"] : []),
    ...(router === "react-navigation" ? ["import { useNavigationContainerRef } from '@react-navigation/native';"] : []),
  ];
  const existing = router === "expo-router" ? "<Stack />" : router === "react-navigation" ? "<NavigationContainer ref={navigationRef}>…</NavigationContainer>" : "<Main />";
  steps.push({
    action: "edit",
    title: "Start the SDK and add the record button",
    file: entry,
    changes: [
      { where: "imports at the top (merge names into an existing import from the same module)", code: imports.join("\n") },
      { where: "file level, right after the imports and outside any component, so it runs once before the first render", code: configure },
      ...(router === "none" ? [] : [{
        where: router === "expo-router"
          ? "first lines of the default-exported layout component, before any early return"
          : "first lines of the component that renders NavigationContainer, before any early return",
        code: track,
      }]),
      ...(router === "react-navigation" ? [{
        where: "the existing NavigationContainer (or the component createStaticNavigation made): give it this ref. If it already has a ref, pass that ref to trackNavigation instead of creating one",
        code: "ref={navigationRef}",
      }] : []),
      {
        where: "the JSX the component finally returns: wrap all of it, whatever it is (Stack, Slot, Tabs, ThemeProvider, other providers)",
        code: "<HallwayTestProvider>\n  {/* the JSX that was returned before */}\n  <HallwayTestButton />\n</HallwayTestProvider>",
      },
    ],
    keep: "The component's name, its existing providers and navigators, hooks and early returns (such as return null while fonts load). Do not replace the file with the example.",
    example: `${imports.join("\n")}

${configure}

export default function App() {${router === "none" ? "" : `\n  ${track.replace("\n", "\n  ")}\n`}
  return (
    <HallwayTestProvider>
      ${existing}
      <HallwayTestButton />
    </HallwayTestProvider>
  );
}`,
  });

  if (router === "expo-router") {
    const dir = input.entryFile?.includes("/") ? input.entryFile.slice(0, input.entryFile.lastIndexOf("/")) : null;
    steps.push({
      action: "edit",
      title: "Keep expo-router away from Hallway Test links",
      file: dir ? `${dir}/+native-intent.ts` : "app/+native-intent.ts (next to the root _layout.tsx)",
      ifMissing: `import { isHallwayTestUrl } from '${SDK_PACKAGE}';

export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  return isHallwayTestUrl(path) ? null : path;
}
`,
      changes: [
        { where: "imports", code: `import { isHallwayTestUrl } from '${SDK_PACKAGE}';` },
        { where: "first line inside redirectSystemPath", code: "if (isHallwayTestUrl(path)) return null;" },
      ],
      keep: "The file's own redirects after that line.",
      note: "Links like <scheme>://hallwaytest/start?taskId=… start a recording; null stops expo-router from opening them as a screen.",
    });
  }

  if (testerBuilds && tester.chosen) {
    steps.push({
      action: "ask_user",
      title: "Ask which builds go to testers",
      note: [
        `Ask the user: "Which of these go to testers?" ${targets.join(", ")}. Only those get the tester steps below; every other one, and the store build above all, stays without the SDK.`,
        storeWarning,
      ].join(" "),
    });
  }
  if (testerBuilds) {
    const edit = testerBuildEdit(tester);
    if (edit) steps.push(edit);
  }

  steps.push({
    action: "edit",
    title: "Let Jest load the package",
    onlyIf: "the project runs Jest (a jest field in package.json or a jest.config.* file)",
    file: "the Jest config",
    changes: [{ where: "transformIgnorePatterns: add @hallwaytest to the packages it lets through", code: "node_modules/(?!(…existing entries…|@hallwaytest)/)" }],
    keep: "The existing entries and the preset's patterns (jest-expo and react-native presets define their own; extend that list rather than dropping it).",
    note: "The package is ESM. Under Jest the SDK is a no-op.",
  });

  steps.push({
    action: "check",
    title: "Check the setup",
    checks: [
      `package.json dependencies has "${SDK_PACKAGE}" pointing to ${input.tarballUrl}, and node_modules/${SDK_PACKAGE}/package.json has version ${input.sdkVersion}.`,
      ...(expo ? [`npx expo config --type public --json lists "${SDK_PACKAGE}" in plugins (this also proves the config still loads).`] : []),
      `${entry} has HallwayTest.configure at file level with endpoint '${origin}' and appKey '${appKey}', and the returned JSX is wrapped in <HallwayTestProvider> with <HallwayTestButton /> inside.`,
      ...(router === "expo-router" ? ["+native-intent.ts next to the root _layout returns null for isHallwayTestUrl(path)."] : []),
      ...(!expo && ios ? ["ios/<AppName>/Info.plist has NSMicrophoneUsageDescription."] : []),
      ...(testerBuilds ? releaseChecks(tester) : []),
      "When the project has a tsconfig.json: npx tsc --noEmit reports no errors in the files you changed.",
    ],
  });

  const builds = [
    ...(!expo && ios ? ["cd ios && pod install && cd .."] : []),
    ...(ios ? [expo ? "npx expo run:ios --device" : "npx react-native run-ios --device"] : []),
    ...(android ? [expo ? "npx expo run:android" : "npx react-native run-android"] : []),
  ];
  steps.push({
    action: "ask_user",
    title: "Rebuild the native app",
    run: builds.join("\n"),
    note: [
      "Ask the user before running this: it compiles the native app, takes several minutes and needs a connected device. A JS reload is not enough, because the SDK is a native module.",
      expo ? "Expo Go cannot run it; this makes a development build (with EAS: eas build --profile development)." : "",
      ios ? "iOS needs a Mac with Xcode; video records on a real iPhone only." : "",
      inRelease
        ? "Release builds (TestFlight, Play testing tracks, the store build) include the SDK too, unless the app opts out as the install step says."
        : "By default the SDK is linked into debug builds only, so the store build stays free of it.",
    ].filter(Boolean).join(" "),
  });

  if (testerBuilds) {
    const { name, value } = tester.variable;
    steps.push({
      action: "ask_user",
      title: `Build for testers (${[ios ? "TestFlight" : "", android ? "Play internal testing" : ""].filter(Boolean).join(", ")})`,
      run: testerBuildCommands(tester).join("\n"),
      note: [
        "Ask the user before running it: it builds and may upload a release build.",
        byAppId
          ? `${name}=${value} selects the tester app ID (${testerId}) at expo prebuild, and the plugin links the SDK into that build's release configuration. The store build runs without the variable and keeps the store ID.`
          : `${name}=${value} links the SDK into the release build testers install; leave it unset for the store build.`,
        !byAppId && ios ? "On iOS pod install makes the choice, not the archive: run pod install again without the variable before archiving for the App Store." : "",
        !byAppId && android ? "On Android delete android/build/generated/autolinking when switching between tester and store builds on the same machine." : "",
        !byAppId ? "Give tester builds their own bundle ID / application ID if you can (for example com.acme.app.testers), so a build with the SDK cannot be promoted to the store." : "",
      ].filter(Boolean).join(" "),
    });
    steps.push(builtAppCheck(tester));
  }
  return steps;
}

/**
 * The native iOS plan. The SDK has its own release gate: it runs in debug builds (development-signed), and in a
 * release build only when its bundle ID is in releaseBundleIds. By default the plan lists the app's own bundle ID, so
 * recording works in every release build (TestFlight) without a separate tester app; keeping it out of the App Store
 * build is left to the user, and the plan tells them so. A tester bundle ID the user already has (testerAppId) is
 * listed instead, which keeps the store build inert.
 */
export function iosNativeSteps(input: SetupArgs & { origin: string; appKey: string; urlScheme?: string; podspecUrl: string; sdkVersion: string; spmTag?: string }): SetupStep[] {
  const { origin, appKey, podspecUrl } = input;
  const target = input.iosTarget ?? "<AppTarget>";
  const swiftui = (input.uiFramework ?? "swiftui") === "swiftui";
  const scheme = input.urlScheme;
  const generatedPlist = !input.infoPlist || input.infoPlist === "generated";
  const plist = generatedPlist ? null : input.infoPlist!;
  const inRelease = releaseByDefault(input.sdkVersion);
  const testerBuilds = !inRelease && (input.testerBuilds ?? true);
  const testerId = input.testerAppId;
  const storeWarning = "While releaseBundleIds lists the app's own bundle ID, App Store builds record too (the ● Rec button shows for every user). Tell the user once: before an App Store release, remove the releaseBundleIds line (the SDK then runs in debug builds only) or remove the SDK. Or give tester builds a bundle ID of their own and call setup_mobile_sdk again with it as testerAppId.";
  const pod = `pod '${IOS_SDK_POD}', :podspec => '${podspecUrl}'`;
  const app = input.iosTarget ?? "<App>";
  const atLeast151 = (v?: string) => (v && Number(v.split(".")[0]) * 100 + Number(v.split(".")[1] ?? 0) > 1501 ? v : "15.1");
  const platform = atLeast151(input.iosDeploymentTarget);
  const steps: SetupStep[] = [];
  const spmTag = input.spmTag;

  if (spmTag) {
    steps.push({
      action: "ask_user",
      title: "Add the Swift package in Xcode",
      note: [
        `Adding a package changes project.pbxproj, so ask the user to do it in Xcode: File ▸ Add Package Dependencies…, paste ${IOS_SPM_REPO} into the search field, set Dependency Rule to Exact Version ${spmTag} and press Add Package; in the next dialog set Add to Target to ${target} for the ${IOS_SDK_POD} library and press Add Package again.`,
        `Xcode downloads the SDK (a prebuilt framework from Hallway Test's server, pinned by its checksum) and records it in Package.resolved. There is no Podfile and no workspace: the app keeps building from ${app}.xcodeproj (or the .xcworkspace it already had). Commit the changed project.pbxproj and Package.resolved.`,
        `The SDK needs iOS 15.1: if the app target's deployment target is lower, ask the user before raising it.`,
        `A project generated by XcodeGen or Tuist gets the package in project.yml or Project.swift instead (url ${IOS_SPM_REPO}, exact version ${spmTag}, product ${IOS_SDK_POD} on the ${target} target), then is regenerated.`,
      ].join(" "),
    });
  } else {
    steps.push({
      action: "edit",
      title: "Add the pod",
      file: "Podfile (next to the .xcodeproj)",
      ifMissing: `platform :ios, '${platform}'\n\ntarget '${target}' do\n  use_frameworks!\n  ${pod}\nend\n`,
      changes: [{ where: `inside the target '${target}' do … end block, after the pods already there`, code: pod }],
      keep: "In an existing Podfile: the other pods, their versions and its linkage settings. If it has no use_frameworks!, do not add one: it changes how the other pods link, and the SDK is a prebuilt framework that CocoaPods embeds either way. (A new Podfile gets use_frameworks!, as above.)",
      note: `The pod comes from Hallway Test's server, not from the CocoaPods trunk: the podspec URL pins version ${input.sdkVersion}, and Podfile.lock records its checksum. A new Podfile's platform :ios should be the app target's deployment target (IPHONEOS_DEPLOYMENT_TARGET) when that is higher than 15.1. If an existing Podfile sets platform :ios below 15.1, ask the user before raising it (the SDK needs iOS 15.1).`,
    });
    steps.push({
      action: "ask_user",
      title: "Install the pod",
      run: "pod install",
      note: `Ask the user before running it: it downloads the SDK and, in a project that had no Podfile, creates ${app}.xcworkspace. From then on the app is opened and built from the .xcworkspace, not the .xcodeproj (an existing Xcode window on the .xcodeproj must be closed and the workspace opened). pod install also adds its build phases and settings to project.pbxproj: that is expected, and the rule about not editing it is about your own edits. Commit the Podfile, Podfile.lock, the .xcworkspace and the changed project.pbxproj. Pods/ is either committed or listed in .gitignore, as the team prefers (CocoaPods supports both); a project new to CocoaPods usually ignores it.`,
    });
  }

  const micText = "Test sessions record the microphone together with the screen, so your comments while testing can be heard.";
  if (plist) {
    steps.push({
      action: "edit",
      title: "Add the microphone text and the URL scheme to Info.plist",
      file: plist,
      changes: [
        { where: "inside the top-level <dict>, unless NSMicrophoneUsageDescription is already there", code: `<key>NSMicrophoneUsageDescription</key>\n<string>${micText}</string>` },
        ...(scheme ? [{
          where: `inside the top-level <dict>, unless CFBundleURLTypes already lists the scheme ${scheme} (then nothing to do; if CFBundleURLTypes exists without it, add the <dict> to its array)`,
          code: `<key>CFBundleURLTypes</key>\n<array>\n  <dict>\n    <key>CFBundleURLSchemes</key>\n    <array><string>${scheme}</string></array>\n  </dict>\n</array>`,
        }] : []),
      ],
      keep: "Every other key. An existing NSMicrophoneUsageDescription stays as it is.",
      note: "Without NSMicrophoneUsageDescription the SDK records no audio (asking for the microphone without it would crash the app).",
    });
  } else {
    steps.push({
      action: "ask_user",
      title: "Add the microphone text and the URL scheme in Xcode",
      note: [
        `The target's Info.plist is generated by Xcode, and its keys live in project.pbxproj, which you must not edit. Ask the user to do it in Xcode: select the ${target} target ▸ Info tab ▸ Custom iOS Target Properties ▸ +, add "Privacy - Microphone Usage Description" with the text "${micText}".`,
        scheme ? `If URL Types (further down the Info tab) has no entry with the scheme ${scheme}, add one with URL Schemes: ${scheme}.` : "",
        "If the target does have an Info.plist file (INFOPLIST_FILE in Build Settings), edit that file instead.",
      ].filter(Boolean).join(" "),
    });
  }

  const releaseIds = !testerBuilds ? "" : testerId
    ? `,\n  releaseBundleIds: ["${testerId}"]`
    : `,\n  // Records in release builds (TestFlight) too. Remove this line before an App Store release.\n  releaseBundleIds: [Bundle.main.bundleIdentifier ?? ""]`;
  const iosReleaseNote = inRelease ? ` ${releaseNote("a TestFlight or Ad Hoc build", IOS_OPT_OUT)}` : !testerBuilds ? "" : testerId
    ? ` Release builds record only with the bundle ID ${testerId}; the App Store build stays inert.`
    : ` releaseBundleIds lists the app's own bundle ID, so release builds (TestFlight) record too. ${storeWarning}`;
  const configure = `HallwayTest.configure(.init(\n  endpoint: URL(string: "${origin}")!,\n  appKey: "${appKey}"${releaseIds}))`;
  if (swiftui) {
    const entry = input.entryFile ?? "the file with the @main App struct (often <App>App.swift)";
    steps.push({
      action: "edit",
      title: "Start the SDK",
      file: entry,
      changes: [
        { where: "imports at the top", code: "import HallwayTestKit" },
        { where: "the App struct's init(): add one if it has none, otherwise put this first in it", code: configure },
        ...(scheme ? [{
          where: "the root view inside WindowGroup: add the modifier. If it already has .onOpenURL, call HallwayTest.handle(url) first in that closure and return when it is true",
          code: ".onOpenURL { url in\n  if HallwayTest.handle(url) { return }\n  // the app's own link handling, if any\n}",
        }] : []),
      ],
      keep: "The struct's name, its other properties and state, and the scene's existing modifiers. Do not replace the file with the example.",
      example: `import HallwayTestKit\nimport SwiftUI\n\n@main\nstruct MyApp: App {\n  init() {\n    ${configure.replace(/\n/g, "\n    ")}\n  }\n\n  var body: some Scene {\n    WindowGroup {\n      ContentView()${scheme ? "\n        .onOpenURL { url in if HallwayTest.handle(url) { return } }" : ""}\n    }\n  }\n}`,
      note: `The floating ● Rec button appears by itself; nothing else is needed at launch.${iosReleaseNote}`,
    });
  } else {
    const entry = input.entryFile ?? "AppDelegate.swift";
    steps.push({
      action: "edit",
      title: "Start the SDK",
      file: entry,
      changes: [
        { where: "imports at the top", code: "import HallwayTestKit" },
        { where: "first line of application(_:didFinishLaunchingWithOptions:)", code: configure },
        ...(scheme && !input.sceneDelegateFile ? [{
          where: "application(_:open:options:): add it if missing; if it exists, put this first in it",
          code: "if HallwayTest.handle(url) { return true }",
        }] : []),
      ],
      keep: "Everything else the method does, and its return value.",
      note: `The floating ● Rec button appears by itself.${iosReleaseNote}`,
    });
    if (scheme && input.sceneDelegateFile) {
      steps.push({
        action: "edit",
        title: "Pass Hallway Test links to the SDK",
        file: input.sceneDelegateFile,
        changes: [
          { where: "imports at the top", code: "import HallwayTestKit" },
          { where: "end of scene(_:willConnectTo:options:): a link that launched the app (cold start)", code: "for context in connectionOptions.urlContexts { HallwayTest.handle(context.url) }" },
          { where: "scene(_:openURLContexts:): add it if missing; if it exists, put this first in it", code: "for context in URLContexts { HallwayTest.handle(context.url) }" },
        ],
        keep: "The window setup and the app's own link handling (HallwayTest.handle returns true for its own links, so those can be skipped).",
      });
    }
  }

  if (swiftui) {
    steps.push({
      action: "edit",
      title: "Name the main SwiftUI screens",
      file: "the views of the app's main screens (the root of each tab and each pushed screen)",
      changes: [
        { where: "each screen's content view, next to its .navigationTitle (inside a NavigationStack, not on the NavigationStack itself, which would cover the screens pushed onto it)", code: ".hallwayTestScreen(\"Checkout\")" },
        { where: "screens that show one item: pass what identifies it as params (strings, numbers, booleans)", code: ".hallwayTestScreen(\"Order\", params: [\"id\": order.id])" },
        { where: "important buttons and fields that have no identifier yet", code: ".accessibilityIdentifier(\"pay-button\")" },
      ],
      keep: "Existing accessibility identifiers and labels.",
      note: "Optional but recommended: SwiftUI has no view controller per screen, so recordings show only the screens named here (UIKit screens are named by class automatically), and taps show the identifier of the control under the finger. Use the names people use for the screens. import HallwayTestKit in each file.",
    });
  }

  const workspace = input.iosTarget ? `${input.iosTarget}.xcworkspace` : "<App>.xcworkspace";
  const project = `${app}.xcodeproj`;
  // A Swift package needs no workspace; a project that already has one keeps building from it.
  const build = spmTag ? `-project ${project}` : `-workspace ${workspace}`;
  const opened = spmTag ? `${project} (or its .xcworkspace, if the project has one)` : `${workspace} (not the .xcodeproj)`;
  const scheme_ = input.iosScheme ?? input.iosTarget ?? "<scheme>";
  steps.push({
    action: "check",
    title: "Check the setup",
    checks: [
      spmTag
        ? `Package.resolved (${project}/project.xcworkspace/xcshareddata/swiftpm/, or the .xcworkspace's xcshareddata/swiftpm/) lists hallwaytest-ios at version ${spmTag}.`
        : `Podfile.lock lists ${IOS_SDK_POD} (${input.sdkVersion}), and Pods/${IOS_SDK_POD}/${IOS_SDK_POD}.xcframework exists.`,
      plist ? `${plist} has NSMicrophoneUsageDescription${scheme ? ` and CFBundleURLTypes with the scheme ${scheme}` : ""} (plutil -lint passes).` : "",
      `HallwayTest.configure runs at launch with endpoint "${origin}" and appKey "${appKey}"${!releaseIds ? "" : testerId ? ` and releaseBundleIds ["${testerId}"]` : " and releaseBundleIds [Bundle.main.bundleIdentifier ?? \"\"]"}.`,
      scheme ? (swiftui ? "The root view's .onOpenURL calls HallwayTest.handle(url)." : input.sceneDelegateFile ? "The scene delegate passes connectionOptions.urlContexts and openURLContexts to HallwayTest.handle." : "application(_:open:options:) calls HallwayTest.handle(url).") : "",
      `xcodebuild ${build} -scheme "${scheme_}" -destination 'generic/platform=iOS Simulator' -derivedDataPath build -quiet build succeeds (no device or signing needed${spmTag ? "; use -workspace instead of -project when the project has an .xcworkspace" : ""}), and build/Build/Products/Debug-iphonesimulator/${app}.app/Frameworks/${IOS_SDK_POD}.framework exists. Success is exit code 0: with -quiet a successful build prints nothing, and an "IDERunDestination: Supported platforms … is empty" line is harmless. If the scheme is not found, xcodebuild -list ${build} shows the schemes. When the project shares none (no xcshareddata/xcschemes), Xcode makes per-user schemes that CI does not see: tell the user to tick Shared on the app's scheme (Product ▸ Scheme ▸ Manage Schemes) if they build in CI. Add build/ to .gitignore if it is not ignored yet.`,
    ].filter(Boolean),
  });
  steps.push({
    action: "ask_user",
    title: "Run on an iPhone",
    note: `Ask the user to open ${opened} in Xcode, pick their connected iPhone and press Run; the first time, Xcode may ask for a signing team on the ${target} target (a free Apple ID works for development). A development build runs the SDK; the ● Rec button appears over the app. Video and microphone need a real iPhone.`,
  });
  if (testerBuilds) {
    const archive = testerId ? `build/${target}-testers.xcarchive` : `build/${target}.xcarchive`;
    steps.push({
      action: "ask_user",
      title: "Build for testers (TestFlight)",
      ...(testerId ? { onlyIf: `a build configuration or scheme with the bundle ID ${testerId} exists (ask the user which scheme archives it)` } : {}),
      run: testerId
        ? `xcodebuild ${build} -scheme "<the tester scheme>" archive -archivePath ${archive}`
        : `xcodebuild ${build} -scheme "${scheme_}" -configuration Release archive -archivePath ${archive}`,
      note: testerId
        ? `Ask the user before running it: it archives a release build with the bundle ID ${testerId}, which then goes to TestFlight (Xcode Organizer ▸ Distribute App, or the user's fastlane lane). The App Store build keeps its own bundle ID, which is not in releaseBundleIds, so the SDK does nothing there: no swizzling, no button, no files.`
        : `Ask the user before running it: it archives the usual release build, which then goes to TestFlight (Xcode Organizer ▸ Distribute App ▸ TestFlight, or the user's own lane). Testers see the ● Rec button in it. ${storeWarning}`,
    });
    steps.push({
      action: "check",
      title: "Check the first tester build",
      onlyIf: "a tester build has finished",
      checks: [
        ...(testerId ? [`/usr/libexec/PlistBuddy -c "Print CFBundleIdentifier" ${archive}/Products/Applications/${app}.app/Info.plist prints ${testerId}.`] : []),
        `${archive}/Products/Applications/${app}.app/Frameworks/${IOS_SDK_POD}.framework exists.`,
        "Installed from TestFlight, the app shows the ● Rec button; if it does not, the device log has a \"[HallwayTest] not started: release build …\" line naming the bundle ID that is missing from releaseBundleIds.",
      ],
    });
  }
  return steps;
}

/** The plan for a native Android app (Kotlin or Java, Compose or Views): Maven repository, configure, links, screens. */
export function androidNativeSteps(input: SetupArgs & { origin: string; appKey: string; urlScheme?: string; mavenUrl: string; sdkVersion: string; androidSourceSet?: "main" | "androidMain" }): SetupStep[] {
  const { origin, appKey, mavenUrl, sdkVersion } = input;
  const kts = (input.gradleDsl ?? "kotlin") === "kotlin";
  const module = (input.androidModule ?? "app").replace(/^:/, "");
  const modulePath = module.replace(/:/g, "/");
  const buildFile = `${modulePath}/build.gradle${kts ? ".kts" : ""}`;
  // A Kotlin Multiplatform module that also builds the app (androidTarget() + com.android.application) keeps its
  // Android code, manifest and dependencies in the androidMain source set.
  const kmpModule = input.androidSourceSet === "androidMain";
  const sourceSet = kmpModule ? "androidMain" : "main";
  const manifest = `${modulePath}/src/${sourceSet}/AndroidManifest.xml`;
  const scheme = input.urlScheme;
  const navigation = input.router === "androidx-navigation";
  const inRelease = releaseByDefault(sdkVersion);
  const testerBuilds = !inRelease && (input.testerBuilds ?? false);
  const testerId = input.testerAppId;
  const dep = (artifact: string) => (kts ? `implementation("${ANDROID_SDK_GROUP}:${artifact}:${sdkVersion}")` : `implementation '${ANDROID_SDK_GROUP}:${artifact}:${sdkVersion}'`);
  const repo = kts ? `maven { url = uri("${mavenUrl}") }` : `maven { url '${mavenUrl}' }`;
  const steps: SetupStep[] = [];

  steps.push({
    action: "edit",
    title: "Add Hallway Test's Maven repository",
    file: `settings.gradle${kts ? ".kts" : ""}`,
    changes: [{ where: "dependencyResolutionManagement { repositories { … } }, after google() and mavenCentral()", code: repo }],
    keep: "The other repositories and their order.",
    note: `The SDK comes from Hallway Test's server, not from Maven Central. Older projects that declare repositories in the root build.gradle (allprojects { repositories { … } }) get the line there instead. With repositoriesMode FAIL_ON_PROJECT_REPOS the line must go into settings.`,
  });
  steps.push({
    action: "edit",
    title: "Add the SDK",
    file: buildFile,
    changes: [
      { where: kmpModule ? "kotlin { sourceSets { androidMain.dependencies { … } } }" : "the dependencies { … } block", code: dep(ANDROID_SDK_ARTIFACT) },
      ...(navigation ? [{ where: "the same block: screen names from androidx.navigation", code: dep("hallwaytest-navigation") }] : []),
    ],
    keep: "Every other dependency. Do not add a version catalog entry unless the project already puts every dependency in gradle/libs.versions.toml; then add hallwaytest there and reference it.",
    note: `The SDK adds RECORD_AUDIO, FOREGROUND_SERVICE_MEDIA_PROJECTION and POST_NOTIFICATIONS to the merged manifest. ${inRelease ? releaseNote("a Play testing track or a release APK", ANDROID_OPT_OUT) : "In a release build it stays inert (no hooks, no files) unless the applicationId is in releaseApplicationIds."}`,
  });

  const releaseIds = !testerBuilds ? "" : testerId
    ? `,\n  releaseApplicationIds = listOf("${testerId}"),`
    : `,\n  // Records in release builds too. Remove this line before a Play Store release.\n  releaseApplicationIds = listOf(BuildConfig.APPLICATION_ID),`;
  const configure = `HallwayTest.configure(this, HallwayTestConfig(\n  endpoint = "${origin}",\n  appKey = "${appKey}"${releaseIds || ","}\n))`;
  const imports = "import ai.hallwaytest.android.HallwayTest\nimport ai.hallwaytest.android.HallwayTestConfig";
  if (input.entryFile) {
    steps.push({
      action: "edit",
      title: "Start the SDK",
      file: input.entryFile,
      changes: [
        { where: "imports", code: imports },
        { where: "onCreate(), right after super.onCreate()", code: configure },
      ],
      keep: "Everything else onCreate does. In a Java Application class write the same call in Java: HallwayTest.configure(this, new HallwayTestConfig(\"…\", \"…\")) works with the defaults.",
      note: "The floating ● Rec button then appears on every Activity by itself (Compose and Views).",
    });
  } else {
    const appFile = `${modulePath}/src/${kmpModule ? "androidMain/kotlin" : "main/java"}/<package path>/HallwayTestApp.kt`;
    steps.push({
      action: "edit",
      title: "Add an Application class that starts the SDK",
      file: appFile,
      ifMissing: `package <the app's package>\n\nimport android.app.Application\n${imports}\n\nclass HallwayTestApp : Application() {\n  override fun onCreate() {\n    super.onCreate()\n    ${configure.replace(/\n/g, "\n    ")}\n  }\n}\n`,
      note: kmpModule
        ? "Use the app's namespace (android { namespace } in the module's build file) as the package, and put the file in the matching folder under src/androidMain/kotlin."
        : "Use the app's namespace (namespace in the module's build file) as the package, and put the file in the folder that matches it (src/main/kotlin or src/main/java, whichever the module uses).",
    });
    steps.push({
      action: "edit",
      title: "Register the Application class",
      file: manifest,
      changes: [{ where: "the <application> element's attributes", code: 'android:name=".HallwayTestApp"' }],
      keep: "Every other attribute and element.",
    });
  }

  if (scheme) {
    steps.push({
      action: "edit",
      title: "Let Hallway Test links open the app",
      file: manifest,
      changes: [{
        where: "inside the launcher <activity> (the one with MAIN / LAUNCHER), as its own <intent-filter>; it must have android:exported=\"true\" (launcher activities do)",
        code: `<intent-filter>\n  <action android:name="android.intent.action.VIEW" />\n  <category android:name="android.intent.category.DEFAULT" />\n  <category android:name="android.intent.category.BROWSABLE" />\n  <data android:scheme="${scheme}" android:host="hallwaytest" />\n</intent-filter>`,
      }],
      keep: "The existing intent filters, including one that already uses the scheme for other hosts.",
      note: `Testers start a session for a task with ${scheme}://hallwaytest/start?taskId=…. The SDK reads the link that launched the Activity by itself.`,
    });
    steps.push({
      action: "edit",
      title: "Pass links that arrive while the app runs",
      file: input.mainActivityFile ?? "the launcher Activity",
      changes: [
        { where: "imports (android.content.Intent too, if the file does not import it yet)", code: "import ai.hallwaytest.android.HallwayTest\nimport android.content.Intent" },
        { where: "onNewIntent(intent: Intent): add the override if missing; if it exists, put this first, after super.onNewIntent(intent)", code: "if (HallwayTest.handleIntent(intent)) return" },
      ],
      keep: "The app's own link handling (handleIntent returns true only for hallwaytest links).",
    });
  }

  if (navigation) {
    steps.push({
      action: "edit",
      title: "Name screens from navigation",
      file: "where the app creates its NavController (rememberNavController() in Compose, or findNavController() in the host Activity or Fragment)",
      changes: [
        { where: "imports (LaunchedEffect only for Compose, if the file does not import it yet)", code: "import ai.hallwaytest.android.HallwayTest\nimport ai.hallwaytest.android.navigation.trackNavigation\nimport androidx.compose.runtime.LaunchedEffect" },
        { where: "Compose: right after val navController = rememberNavController()", code: "LaunchedEffect(navController) { HallwayTest.trackNavigation(navController) }" },
        { where: "Fragments: once the NavController exists (onCreate of the host Activity, after setContentView)", code: "HallwayTest.trackNavigation(navController)" },
      ],
      note: "Each destination is recorded as a screen with its route and arguments. Without navigation, Activities are named by class; screens inside one Activity can be named with HallwayTest.trackScreen(\"Checkout\").",
    });
  }

  if (input.usesOkHttp) {
    steps.push({
      action: "edit",
      title: "Record network requests",
      file: "every place that builds an OkHttpClient (often a DI module or the Retrofit setup)",
      changes: [{ where: "the OkHttpClient.Builder chain, before .build()", code: ".addInterceptor(HallwayTest.okHttpInterceptor())" }],
      keep: "The other interceptors. Add this one last so it sees the final request.",
      note: "Requests are recorded with redacted secrets (authorization and cookie headers). Clients other than OkHttp are not recorded.",
    });
  }

  steps.push({
    action: "check",
    title: "Check the setup",
    checks: [
      `./gradlew :${module}:assembleDebug succeeds (gradlew.bat on Windows).`,
      `./gradlew :${module}:dependencies --configuration debugRuntimeClasspath lists ${ANDROID_SDK_GROUP}:${ANDROID_SDK_ARTIFACT}:${sdkVersion}.`,
      `HallwayTest.configure runs in Application.onCreate with endpoint "${origin}" and appKey "${appKey}", and that Application class is the manifest's android:name.`,
      scheme ? `The launcher Activity has the ${scheme}://hallwaytest intent filter and calls HallwayTest.handleIntent in onNewIntent.` : "",
    ].filter(Boolean),
  });
  steps.push({
    action: "ask_user",
    title: "Run on a device or emulator",
    run: `./gradlew :${module}:installDebug`,
    note: "Ask the user before installing. A debug build runs the SDK; the ● Rec button appears over the app.",
  });
  if (testerBuilds) {
    steps.push({
      action: "check",
      title: "Check a tester build",
      onlyIf: "the user builds release APKs or bundles for testers",
      checks: [
        testerId
          ? `The tester build's applicationId is ${testerId}; the Play Store build keeps another one, so the SDK stays inert there.`
          : "releaseApplicationIds lists the app's own applicationId, so every release build records, Play Store builds included. Tell the user: before a store release remove that line, or give tester builds their own applicationIdSuffix and call setup_mobile_sdk again with it as testerAppId.",
        "If the build is minified, nothing needs adding: the SDK ships its own R8 rules.",
      ],
    });
  }
  return steps;
}

type Tester = {
  buildSystem: BuildSystem;
  guessed: boolean;
  variable: { name: string; value: string };
  byAppId: boolean;
  testerId: string;
  /** The one build target, when the caller passed exactly one. */
  target?: string;
  /** Several targets were passed, so the user picks the tester ones in an ask_user step. */
  chosen: boolean;
  expo: boolean;
  ios: boolean;
  android: boolean;
};

const storeWarning = "Look at what each tester build uploads to and warn the user when it reaches beyond internal testers: an external TestFlight group (upload_to_testflight / pilot with groups or distribute_external: true, or eas submit to a public group), or Play's production or open testing track (upload_to_play_store / supply with track production or beta). The SDK must only reach internal testers, and the store build must stay without it.";

/** The one change per build system that marks a build as a tester build, before prebuild / pod install / Gradle. */
function testerBuildEdit(t: Tester): SetupStep | null {
  const { name, value } = t.variable;
  const which = t.chosen ? "each lane the user chose for testers" : t.target ? `lane :${t.target}` : "the lane that builds for testers";
  const job = t.chosen ? "each job the user chose for testers" : t.target ? `the ${t.target} job` : "the job that builds for testers";
  const when = t.byAppId
    ? "before expo prebuild runs, because the plugin picks the app ID there"
    : "before pod install (cocoapods) and before Gradle, because both read it";

  if (t.buildSystem === "eas") {
    const env = `"env": { "${name}": "${value}" }`;
    const profile = t.target ?? "testers";
    return {
      action: "edit",
      title: "Mark the tester build in eas.json",
      ...(t.guessed ? { onlyIf: "the project builds with EAS (it has eas.json, or the user builds with EAS); a local build gets the same through the variable in the build step" } : {}),
      file: "eas.json",
      ifMissing: `{\n  "build": {\n    "${profile}": {\n      "distribution": "store",\n      ${env}\n    }\n  }\n}\n`,
      changes: [t.target || t.chosen
        ? { where: `build.${t.target ?? "<profile>"}.env for ${t.target ? "this profile" : "each profile the user chose for testers"} (create env if it has none)`, code: `"${name}": "${value}"` }
        : { where: "build: a new profile next to the existing ones", code: `"testers": {\n  "distribution": "store",\n  ${env}\n}` }],
      keep: `The existing profiles and their env. The profile that builds for the store gets no ${name}.`,
      note: t.byAppId
        ? `With release.bundleIds the profile needs only the variable that selects the tester app ID (use the one app.config.* reads, ${name} here), not HALLWAYTEST_IN_RELEASE. Every EAS build starts from a clean checkout, so nothing else is needed. ${storeWarning}`
        : `HALLWAYTEST_IN_RELEASE=1 links the SDK into release builds, which TestFlight and Play testing tracks need. ${storeWarning}`,
    };
  }
  if (t.buildSystem === "fastlane") {
    return {
      action: "edit",
      title: "Mark the tester build in the Fastfile",
      file: "fastlane/Fastfile",
      changes: [{ where: `first line of ${which}, ${when}`, code: `ENV["${name}"] = "${value}"` }],
      keep: `The lanes' own steps. Store lanes do not set ${name}.`,
      note: [
        t.byAppId
          ? `If expo prebuild runs before fastlane (for example in buildspec.yml or a CI step), set ${name}=${value} in that step's environment instead.`
          : "If CI runs the lane (buildspec.yml, a GitHub workflow), the variable can go in the tester job's environment instead; it must be there for pod install and for Gradle.",
        `ENV set in a lane stays set for the rest of that fastlane run, so a store lane run in the same invocation needs ENV.delete("${name}") first.`,
        !t.byAppId && t.android ? "On a build machine that keeps its workspace, delete android/build/generated/autolinking before Gradle, because Gradle caches the previous choice." : "",
        storeWarning,
      ].filter(Boolean).join(" "),
    };
  }
  if (t.buildSystem === "ci-custom") {
    return {
      action: "edit",
      title: "Mark the tester build in CI",
      file: `the CI config with ${job} (buildspec*.yml, .github/workflows/*.yml, bitrise.yml or codemagic.yaml)`,
      changes: [{ where: `the environment of ${job}, at job level so every command in it sees the variable, ${when}`, code: `${name}: "${value}"` }],
      keep: `The jobs' own steps. The job that builds for the store has no ${name}.`,
      example: `# buildspec.yml (AWS CodeBuild)\nenv:\n  variables:\n    ${name}: "${value}"\n\n# .github/workflows/<file>.yml\njobs:\n  testers:\n    env:\n      ${name}: "${value}"`,
      note: [
        t.byAppId ? "It only has to be set when expo prebuild runs; the plugin decides there." : "It must be in the environment both where pod install runs and where Gradle runs; a job-level env covers both.",
        storeWarning,
      ].join(" "),
    };
  }
  return null;
}

/** How to start a tester build for each build system. */
function testerBuildCommands(t: Tester): string[] {
  const { name, value } = t.variable;
  const local = t.byAppId
    ? [
      ...(t.ios ? [`${name}=${value} npx expo prebuild -p ios`, "# prebuild runs pod install; then Product > Archive in Xcode and upload to TestFlight"] : []),
      ...(t.android ? [`${name}=${value} npx expo prebuild -p android`, "cd android && ./gradlew bundleRelease && cd .."] : []),
    ]
    : [
      ...(t.ios ? [...(t.expo ? ["npx expo prebuild -p ios"] : []), `cd ios && ${name}=${value} pod install && cd ..`, "# then Product > Archive in Xcode and upload to TestFlight"] : []),
      ...(t.android ? [...(t.expo ? ["npx expo prebuild -p android"] : []), `cd android && ${name}=${value} ./gradlew bundleRelease && cd ..`] : []),
    ];
  const target = t.target ?? (t.chosen ? "<the chosen one>" : undefined);
  switch (t.buildSystem) {
    case "eas": {
      const platform = t.ios && t.android ? "all" : t.ios ? "ios" : "android";
      const eas = `eas build --profile ${target ?? "testers"} --platform ${platform}`;
      return t.guessed && t.expo ? ["# With EAS:", eas, "# Or locally on a Mac:", ...local] : [eas];
    }
    case "fastlane":
      return [`bundle exec fastlane ${[t.ios && t.android ? "<platform>" : "", target ?? "<tester lane>"].filter(Boolean).join(" ")}`];
    case "ci-custom":
      return [`# Start ${target ? `the ${target} job` : "the tester job"} in CI (push to its branch or run it by hand)`];
    default:
      return local;
  }
}

/**
 * Checks, without building, that the SDK reaches release builds: with release.bundleIds the tester variant's app ID
 * is in the list; with HALLWAYTEST_IN_RELEASE=1 autolinking lists the release configuration.
 * An entry for the SDK in the app's own react-native.config.js replaces the SDK's default, both switches included.
 */
function releaseChecks(t: Tester): string[] {
  const { name, value } = t.variable;
  const platforms = [...(t.ios ? ["ios"] : []), ...(t.android ? ["android"] : [])];
  const expected = (platform: string) => (platform === "ios" ? '"configurations" lists "Release"' : '"buildTypes" lists "release"');
  const override = `If the app has its own react-native.config.js with an entry for "${SDK_PACKAGE}", that entry replaces the SDK's default and ${t.byAppId ? "release.bundleIds" : "the variable"} no longer works: add ${[t.ios ? '"Release" to ios.configurations' : "", t.android ? '"release" to android.buildTypes' : ""].filter(Boolean).join(" and ")} there for tester builds, or remove the entry.`;
  if (t.byAppId) {
    const ids = [t.ios ? "ios.bundleIdentifier" : "", t.android ? "android.package" : ""].filter(Boolean).join(" and ");
    return [
      `${name}=${value} npx expo config --type public --json: ${ids} is ${t.testerId}, and the "${SDK_PACKAGE}" plugin entry has release.bundleIds containing it. Without the variable ${ids} is the store ID, which is not in the list. In PowerShell set it first: $env:${name} = "${value}".`,
      override,
    ];
  }
  return [
    ...platforms.map((platform) => {
      const command = t.expo ? `npx expo-modules-autolinking react-native-config --platform ${platform} --json` : "npx react-native config";
      return `${name}=${value} ${command}: dependencies["${SDK_PACKAGE}"].platforms.${platform}.${expected(platform)} (without the variable it lists only the debug one). In PowerShell set it first: $env:${name} = "${value}".`;
    }),
    override,
  ];
}

/** Looks into the built app, since a wrong variable or app ID only shows there (or as a missing ● Rec button). */
function builtAppCheck(t: Tester): SetupStep {
  const cause = t.byAppId
    ? `the tester build's app ID is not ${t.testerId} / not in release.bundleIds, or ${t.variable.name} was not set when expo prebuild ran`
    : `HALLWAYTEST_IN_RELEASE was not set where ${[t.ios ? "pod install" : "", t.android ? "Gradle" : ""].filter(Boolean).join(" or ")} ran${t.android ? ", or Gradle reused a stale android/build/generated/autolinking" : ""}`;
  return {
    action: "check",
    title: "Check the first tester build",
    onlyIf: "a tester build has finished; use its artifact from EAS, the CI's artifacts or the local build output",
    checks: [
      ...(t.android ? [
        "Android .apk: apkanalyzer dex packages --defined-only app-release.apk | grep ai.hallwaytest prints ai.hallwaytest.reactnative classes.",
        "Android .aab: unzip -p app-release.aab 'base/dex/*.dex' | grep -c 'Lai/hallwaytest/reactnative' prints a number above 0.",
      ] : []),
      ...(t.ios ? ["iOS .ipa: unzip -q <App>.ipa -d ipa, then nm -U ipa/Payload/<App>.app/<App> | grep -E 'OBJC_CLASS_\\$_(HTCore|HallwayTestModule)' prints symbols."] : []),
      ...(t.byAppId ? [`Build log: the prebuild prints "[@hallwaytest/react-native] <platform>: ${t.testerId} is in release.bundleIds, the SDK is linked into release builds" for each platform (with "is not in release.bundleIds" the build has no SDK).`] : []),
      ...(t.ios ? ["Build log: pod install lists the HallwayTest pod. It does for store builds too (the pod is always installed for Debug); for Release, ios/Pods/Target Support Files/Pods-<App>/Pods-<App>.release.xcconfig must mention HallwayTest."] : []),
      `The same commands on the store build print nothing${t.android ? " (the .aab count is 0)" : ""}. If the tester build has no SDK, ${cause}.`,
    ],
  };
}

/** The plan as text: what clients that only read content get, and what a human can follow. */
function renderPlan(plan: { app: { appKey: string; name: string; created: boolean }; endpoint: string; sdk: { version: string; url: string }; iosSdk?: { version: string }; recordings: { count: number }; instructions: string; requirements: string[]; steps: SetupStep[]; afterFirstRecording: string[] }, codeLang = "tsx"): string {
  const fence = (code: string, lang: string) => `\`\`\`${lang}\n${code}\n\`\`\``;
  const lang = (file = "") => (/\.json\b/.test(file) ? "json" : /\.(plist|xml)\b/.test(file) ? "xml" : /\.kts\b|\.kt\b/.test(file) ? "kotlin" : /\.gradle\b/.test(file) ? "groovy" : /Fastfile|Podfile/.test(file) ? "ruby" : /\.swift\b/.test(file) ? "swift" : /\.ya?ml\b/.test(file) ? "yaml" : codeLang);
  const label = { run: "run", edit: "edit", check: "check", ask_user: "ask the user first" };
  const lines = [
    `# Hallway Test SDK ${plan.iosSdk ? `${plan.sdk.version} (Android) and ${plan.iosSdk.version} (iOS)` : plan.sdk.version} for ${plan.app.name}`,
    `App key ${plan.app.appKey}${plan.app.created ? " (created now)" : ""}, endpoint ${plan.endpoint}, recordings so far: ${plan.recordings.count}.`,
    plan.instructions,
    "## Requirements",
    ...plan.requirements.map((r) => `- ${r}`),
    "## Steps",
  ];
  plan.steps.forEach((step, i) => {
    lines.push(`### ${i + 1}. ${step.title} (${label[step.action]})`);
    if (step.onlyIf) lines.push(`Only if ${step.onlyIf}.`);
    if (step.file) lines.push(`File: ${step.file}`);
    if (step.run) lines.push(fence(step.run, "sh"));
    if (step.ifMissing) lines.push("If the file does not exist, create it:", fence(step.ifMissing.trimEnd(), lang(step.file)));
    if (step.changes) {
      if (step.ifMissing) lines.push("If it exists:");
      for (const change of step.changes) lines.push(`- ${change.where}:`, fence(change.code, lang(step.file)));
    }
    if (step.keep) lines.push(`Keep: ${step.keep}`);
    if (step.example) lines.push("For reference, a minimal file afterwards:", fence(step.example, lang(step.file)));
    if (step.checks) lines.push(...step.checks.map((c) => `- ${c}`));
    if (step.note) lines.push(step.note);
  });
  lines.push("## After the first recording", ...plan.afterFirstRecording.map((v) => `- ${v}`));
  return lines.join("\n\n");
}

function failure(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
