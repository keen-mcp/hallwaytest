# MCP Guidance Sources

This directory is the canonical source for MCP protocol guidance used by repository agents. It records source pins and short, attributable claims; it does not vendor or reproduce upstream documentation.

## Source Of Truth

Use `source-manifest.json` for every MCP claim. Add a source pin and a short claim before relying on a newly discovered external behavior. Validate changes with:

```sh
node docs/mcp/validate-sources.mjs
node docs/mcp/check-source-drift.mjs
pnpm test -- tests/mcp-source-manifest.test.ts
```

## Scope Boundaries

| Scope | Guidance | Sources |
| --- | --- | --- |
| Core | Versioned MCP protocol rules and wire schema. | [Specification](https://modelcontextprotocol.io/specification/2025-11-25) <!-- source:mcp-spec-2025-11-25 -->, [schema](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/93671a3f2bac3bc11b0eb6327c2d029e272b2871/schema/2025-11-25/schema.ts) <!-- source:mcp-schema-2025-11-25 --> |
| Extensions | MCP Apps is an extension, not a core protocol requirement. Use its standard metadata and bridge where host portability matters. | [MCP Apps specification](https://github.com/modelcontextprotocol/ext-apps/blob/298e884ec3f02daba085acdb02042d73bd00b355/specification/2026-01-26/apps.mdx) <!-- source:mcp-apps-migration --> |
| Vendor-specific | Cloudflare deployment, OAuth client and authorization-server integration, and Code Mode apply only when those products are selected. OpenAI aliases and `window.openai` are optional ChatGPT compatibility features. | [Cloudflare remote server](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/) <!-- source:cloudflare-remote-mcp-server -->, [Cloudflare OAuth client](https://developers.cloudflare.com/agents/model-context-protocol/guides/oauth-mcp-client/) <!-- source:cloudflare-oauth-client -->, [Cloudflare authorization](https://developers.cloudflare.com/agents/model-context-protocol/authorization/) <!-- source:cloudflare-mcp-authorization -->, [Cloudflare Code Mode](https://developers.cloudflare.com/agents/tools/codemode/) <!-- source:cloudflare-code-mode -->, [OpenAI compatibility](https://developers.openai.com/apps-sdk/mcp-apps-in-chatgpt/) <!-- source:openai-mcp-apps-compatibility --> |
| Client install | Install links and commands shown on the public `/install` page. Each applies only to its own client. | [Cursor install links](https://cursor.com/docs/mcp/install-links) <!-- source:cursor-mcp-install-links -->, [VS Code install URL](https://code.visualstudio.com/api/extension-guides/ai/mcp) <!-- source:vscode-mcp-install-url -->, [Claude Code MCP](https://code.claude.com/docs/en/mcp) <!-- source:claude-code-mcp --> |

## Agent Rules

- Start with core sources for protocol semantics; do not substitute vendor documentation for normative MCP requirements.
- Keep MCP Apps standard behavior separate from host-specific compatibility layers.
- Consult Cloudflare sources only for Cloudflare implementation decisions, and OpenAI sources only for ChatGPT behavior.
- Follow each linked authority for current details. Do not copy vendor text into this repository.

## Claim Provenance

Each manifest claim has a stable ID and source IDs. The comments below are validated against `source-manifest.json`; they document the claim-to-source mapping without reproducing vendor material.

| Claim ID | Source IDs |
| --- | --- |
| `core-spec-requirements` | `mcp-spec-2025-11-25` | <!-- claim:core-spec-requirements source:mcp-spec-2025-11-25 -->
| `core-spec-keywords` | `mcp-spec-2025-11-25` | <!-- claim:core-spec-keywords source:mcp-spec-2025-11-25 -->
| `core-schema-wire-shapes` | `mcp-schema-2025-11-25` | <!-- claim:core-schema-wire-shapes source:mcp-schema-2025-11-25 -->
| `core-schema-not-sdk` | `mcp-schema-2025-11-25` | <!-- claim:core-schema-not-sdk source:mcp-schema-2025-11-25 -->
| `apps-spec-metadata-bridge` | `mcp-apps-migration` | <!-- claim:apps-spec-metadata-bridge source:mcp-apps-migration -->
| `apps-spec-extension-scope` | `mcp-apps-migration` | <!-- claim:apps-spec-extension-scope source:mcp-apps-migration -->
| `cloudflare-remote-streamable-http` | `cloudflare-remote-mcp-server` | <!-- claim:cloudflare-remote-streamable-http source:cloudflare-remote-mcp-server -->
| `cloudflare-remote-server-choice` | `cloudflare-remote-mcp-server` | <!-- claim:cloudflare-remote-server-choice source:cloudflare-remote-mcp-server -->
| `cloudflare-oauth-client-guide` | `cloudflare-oauth-client` | <!-- claim:cloudflare-oauth-client-guide source:cloudflare-oauth-client -->
| `cloudflare-oauth-client-boundary` | `cloudflare-oauth-client` | <!-- claim:cloudflare-oauth-client-boundary source:cloudflare-oauth-client -->
| `cloudflare-mcp-authorization-provider` | `cloudflare-mcp-authorization` | <!-- claim:cloudflare-mcp-authorization-provider source:cloudflare-mcp-authorization -->
| `cloudflare-mcp-authorization-scopes` | `cloudflare-mcp-authorization` | <!-- claim:cloudflare-mcp-authorization-scopes source:cloudflare-mcp-authorization -->
| `cloudflare-code-mode-use` | `cloudflare-code-mode` | <!-- claim:cloudflare-code-mode-use source:cloudflare-code-mode -->
| `cloudflare-code-mode-boundary` | `cloudflare-code-mode` | <!-- claim:cloudflare-code-mode-boundary source:cloudflare-code-mode -->
| `openai-mcp-apps-compatibility` | `openai-mcp-apps-compatibility` | <!-- claim:openai-mcp-apps-compatibility source:openai-mcp-apps-compatibility -->
| `openai-extension-fallback` | `openai-mcp-apps-compatibility` | <!-- claim:openai-extension-fallback source:openai-mcp-apps-compatibility -->
| `cursor-install-deeplink` | `cursor-mcp-install-links` | <!-- claim:cursor-install-deeplink source:cursor-mcp-install-links -->
| `vscode-install-url` | `vscode-mcp-install-url` | <!-- claim:vscode-install-url source:vscode-mcp-install-url -->
| `claude-code-add-http` | `claude-code-mcp` | <!-- claim:claude-code-add-http source:claude-code-mcp -->
| `claude-code-prompt-commands` | `claude-code-mcp` | <!-- claim:claude-code-prompt-commands source:claude-code-mcp -->

## Related

- [Documentation home](../README.md) - Repository documentation navigation.
- [Source manifest](source-manifest.json) - Curated, source-pinned claims.
