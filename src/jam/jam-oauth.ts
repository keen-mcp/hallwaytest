/**
 * Every account shares one Jam connection. Recordings live in the testing team's Jam
 * workspace, so a customer's own Jam account could not read them even after authorizing;
 * an administrator connects this service account once instead.
 */
export const SHARED_JAM_CONNECTION_KEY = "shared-jam-connection";

export type JamCallbackUrls = {
  callbackUrl: string;
  successUrl: string;
  errorUrl: string;
};

export function createJamCallbackUrls(origin: string, callbackId: string): JamCallbackUrls {
  const base = new URL(origin);
  if (base.protocol !== "https:") throw new Error("Jam OAuth callbacks require an HTTPS origin.");
  if (!/^[A-Za-z0-9_-]{16,}$/.test(callbackId)) throw new Error("Jam OAuth callback ID is invalid.");

  const path = `/jam/oauth/`;
  return {
    callbackUrl: new URL(`${path}callback/${callbackId}`, base).toString(),
    successUrl: new URL(`${path}complete/${callbackId}`, base).toString(),
    errorUrl: new URL(`${path}failed/${callbackId}`, base).toString(),
  };
}

export function createJamCallbackId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
