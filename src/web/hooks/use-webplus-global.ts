import { useSyncExternalStore } from "react";
import { getAppBridgeState, subscribeToAppBridge } from "../app-bridge";
import type { WebplusGlobals } from "../sdk-types";

export function useWebplusGlobal<K extends keyof WebplusGlobals>(
  key: K
): WebplusGlobals[K] {
  return useSyncExternalStore(
    subscribeToAppBridge,
    () => getAppBridgeState()[key],
    () => getAppBridgeState()[key],
  );
}
