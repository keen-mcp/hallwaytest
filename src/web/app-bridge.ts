import { App, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { CallToolRequest, CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DisplayMode, WebplusGlobals, WidgetState } from "./sdk-types";

type Listener = () => void;
type ChatGptBridge = {
  toolInput?: Record<string, unknown>;
  toolOutput?: Record<string, unknown>;
  setWidgetState?: (value: WidgetState) => Promise<void> | void;
};

function getChatGptBridge(): ChatGptBridge | undefined {
  return (globalThis as typeof globalThis & { openai?: ChatGptBridge }).openai;
}

const openai = getChatGptBridge();

const state: WebplusGlobals = {
  theme: "light",
  userAgent: {},
  maxHeight: Number.POSITIVE_INFINITY,
  displayMode: "inline",
  safeArea: { insets: { top: 0, bottom: 0, left: 0, right: 0 } },
  toolInput: openai?.toolInput ?? {},
  toolOutput: openai?.toolOutput ?? {},
  widgetState: null,
};
const listeners = new Set<Listener>();
const teardownCallbacks = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function update(patch: Partial<WebplusGlobals>) {
  Object.assign(state, patch);
  notify();
}

globalThis.addEventListener?.("openai:set_globals", (event: Event) => {
  const globals = (event as CustomEvent<{ globals?: Partial<WebplusGlobals> }>).detail?.globals;
  const bridge = getChatGptBridge();
  update({
    ...(globals?.toolInput !== undefined
      ? { toolInput: globals.toolInput }
      : bridge?.toolInput !== undefined
        ? { toolInput: bridge.toolInput }
        : {}),
    ...(globals?.toolOutput !== undefined
      ? { toolOutput: globals.toolOutput }
      : bridge?.toolOutput !== undefined
        ? { toolOutput: bridge.toolOutput }
        : {}),
  });
});

function contextToState(context: McpUiHostContext): Partial<WebplusGlobals> {
  const { containerDimensions } = context;
  const maxHeight =
    containerDimensions && "maxHeight" in containerDimensions
      ? containerDimensions.maxHeight
      : undefined;

  return {
    theme: context.theme ?? state.theme,
    userAgent: context.userAgent ? { value: context.userAgent } : state.userAgent,
    maxHeight: maxHeight ?? state.maxHeight,
    displayMode: (context.displayMode ?? state.displayMode) as DisplayMode,
    safeArea: context.safeAreaInsets
      ? { insets: context.safeAreaInsets }
      : state.safeArea,
  };
}

const app = new App(
  { name: "chatgpt-app-template", version: "0.1.0" },
  {},
  { strict: true },
);

// These handlers must exist before connect so one-shot host notifications are not missed.
app.addEventListener("toolinputpartial", ({ arguments: toolInput = {} }) => {
  update({ toolInput: { ...state.toolInput, ...toolInput } });
});
app.addEventListener("toolinput", ({ arguments: toolInput = {} }) => {
  update({ toolInput });
});
app.addEventListener("toolresult", ({ structuredContent: toolOutput = {} }) => {
  update({ toolOutput });
});
app.addEventListener("toolcancelled", () => {
  update({ toolInput: {} });
});
app.addEventListener("hostcontextchanged", (context) => {
  update(contextToState(context));
});
app.onteardown = () => {
  for (const teardown of teardownCallbacks) teardown();
  return {};
};

export function subscribeToAppBridge(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAppBridgeState(): WebplusGlobals {
  return state;
}

export function onAppTeardown(callback: () => void) {
  teardownCallbacks.add(callback);
  return () => teardownCallbacks.delete(callback);
}

export async function connectAppBridge() {
  await app.connect();
  const context = app.getHostContext();
  if (context) update(contextToState(context));
}

export function callServerTool(params: CallToolRequest["params"]): Promise<CallToolResult> {
  return app.callServerTool(params);
}

export function setAppWidgetState(widgetState: WidgetState) {
  update({ widgetState });

  // ChatGPT's legacy persistence API is optional and never used as a host bridge.
  void getChatGptBridge()?.setWidgetState?.(widgetState);
}
