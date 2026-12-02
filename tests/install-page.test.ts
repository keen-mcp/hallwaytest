import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "vitest";
import { MCP_PROMPT_NAMES } from "../src/mcp/prompts";

const html = readFileSync(resolve("public/install.html"), "utf8");
const PRODUCTION_URL = "https://mcp.hallwaytest.ai/mcp";

function decodeHtml(value: string): string {
  return value.replaceAll("&amp;", "&");
}

function staticHref(id: string): string {
  const match = html.match(new RegExp(`id="${id}" href="([^"]+)"`));
  if (!match) throw new Error(`no static href for ${id}`);
  return decodeHtml(match[1]);
}

function cursorConfig(href: string): unknown {
  const url = new URL(href);
  expect(url.protocol).toBe("cursor:");
  expect(url.host).toBe("anysphere.cursor-deeplink");
  expect(url.pathname).toBe("/mcp/install");
  expect(url.searchParams.get("name")).toBe("hallwaytest");
  return JSON.parse(Buffer.from(url.searchParams.get("config") ?? "", "base64").toString("utf8"));
}

function vscodeConfig(href: string): unknown {
  expect(href.startsWith("vscode:mcp/install?")).toBe(true);
  return JSON.parse(decodeURIComponent(href.slice("vscode:mcp/install?".length)));
}

/** Runs the page script against a minimal DOM and returns what it wrote. */
function renderFor(origin: string) {
  const nodes = new Map<string, { textContent: string; href: string }>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, { textContent: "", href: "" });
    return nodes.get(id)!;
  };
  const serverUrlIds = [...html.matchAll(/class="value server-url" id="([a-z-]+)"/g)].map(([, id]) => id);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error("install page has no inline script");

  runInNewContext(script, {
    location: { origin },
    btoa: (text: string) => Buffer.from(text, "binary").toString("base64"),
    unescape,
    encodeURIComponent,
    JSON,
    document: {
      getElementById: node,
      querySelectorAll: (selector: string) => selector === ".server-url" ? serverUrlIds.map(node) : [],
    },
  });
  return { node, serverUrlIds };
}

describe("install page", () => {
  test("works without JavaScript by pointing at production", () => {
    expect(cursorConfig(staticHref("cursor-link"))).toEqual({ url: PRODUCTION_URL });
    expect(vscodeConfig(staticHref("vscode-link"))).toEqual({ name: "hallwaytest", type: "http", url: PRODUCTION_URL });
    expect(html).toContain(`claude mcp add --transport http hallwaytest --scope user ${PRODUCTION_URL}`);
  });

  test("rewrites every link for the deployment that serves it", () => {
    const origin = "https://stage.example.dev";
    const { node, serverUrlIds } = renderFor(origin);

    expect(serverUrlIds.length).toBeGreaterThanOrEqual(3);
    for (const id of serverUrlIds) expect(node(id).textContent).toBe(`${origin}/mcp`);
    expect(node("claude-code-command").textContent).toBe(`claude mcp add --transport http hallwaytest --scope user ${origin}/mcp`);
    expect(cursorConfig(node("cursor-link").href)).toEqual({ url: `${origin}/mcp` });
    expect(JSON.parse(node("cursor-json").textContent)).toEqual({ mcpServers: { hallwaytest: { url: `${origin}/mcp` } } });
    expect(vscodeConfig(node("vscode-link").href)).toEqual({ name: "hallwaytest", type: "http", url: `${origin}/mcp` });
  });

  test("names the slash commands the server actually offers", () => {
    // Claude Code builds the command from the configured server name, which this page sets.
    const commands = [...html.matchAll(/\/mcp__hallwaytest__([a-z-]+)/g)].map(([, name]) => name);
    expect(new Set(commands)).toEqual(new Set(MCP_PROMPT_NAMES));
  });
});
