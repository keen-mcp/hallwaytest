# Hallway Test MCP server

Hallway Test lets an AI assistant order a usability test of your website or mobile app from real
people, then read the result back in the chat. This repository holds the source of its MCP
server: the tools, prompts and instructions a client such as Claude, ChatGPT, Cursor or VS Code
sees, and the widget that shows a test's progress in the chat.

Connect it at **https://mcp.hallwaytest.ai/install**.

## What is here

```text
src/mcp/                         MCP server, tools, prompts, server instructions, owner auth
src/jam/                         Jam recording tools and the Jam connection they read through
src/mobile/mobile-tools.ts       Tools that read mobile SDK recordings
src/mobile/sdk-setup.ts          setup_mobile_sdk: adds the React Native SDK to a project
src/web/widgets/test-run-progress/  MCP App widget that shows a running test in the chat
docs/mcp/                        Pinned MCP, MCP Apps and vendor sources the server follows
public/                          The install and documentation pages
tests/                           Tests of the parts above
```

This is a read-only mirror of the MCP part of a larger private codebase, updated automatically.
The tester workspace, the customer app and the storage behind them are not published, so the code
here does not build or run on its own, and imports that point outside these folders are expected.
Pull requests are not accepted here; report problems through the issues.

## License

Copyright © 2026 Hallway Test. All rights reserved. The source is published for reference; no
license to use, copy, modify or distribute it is granted.
