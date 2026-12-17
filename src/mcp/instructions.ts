/**
 * Sent to the client in the `initialize` result. Hosts that honour it (Claude Code, Claude Desktop,
 * Cursor) add it to the model's context for the whole connection, so the model knows the workflow
 * before the person names a tool. It is the overview only: each tool's description stays the
 * authority on that tool's contract, and hosts that ignore this field (ChatGPT today) still get
 * the full rules from the descriptions.
 *
 * Keep it short. Some hosts truncate long instructions.
 */
export const MCP_INSTRUCTIONS = `Hallway Test runs usability tests with real people. A human tester completes a task on the person's live product while the screen is recorded, and you turn the recording into evidence-based UX findings.

Use these tools when the person asks to test usability, check a user flow, find UX problems, run a hallway test, or audit a recording. They are not for code review or automated tests.

Workflow:
1. Plan. Study the project (routes, pages, README, forms), then follow plan_usability_test_suite. Show the suite and stop. A finished suite is not permission to send anything.
2. Send. Only when the person explicitly names a task, call create_usability_task for that one task. First ask for the target URL if it is unknown, and for a real test account if the flow needs sign-in. Never send a whole suite at once.
3. Wait. A human tester needs 15-30 minutes or more. Tell the person so, and show the "Step N of 5" line and status link results start with. If create_usability_task ran as a background task, or you started its background command, end the turn and audit when it finishes. Otherwise check with get_usability_result; use wait_for_usability_result only when your client keeps long requests open. list_usability_tasks shows recent tasks when no taskId is at hand.
4. Audit. When a result has a jamUrl, follow plan_jam_ux_audit with the jam_* tools; when it has a mobileSessionId, use the mobile_* tools. Recordings made by hand, such as Windows apps and games recorded with the Hallway Test Recorder, are listed by list_mobile_recordings and audited with the same mobile_* tools.
5. Fix. Present the summary and the numbered fixes. Change code only for the fixes the person picks.

cancel_test_run cancels a dispatched test when the person asks.

For a mobile app, setup_mobile_sdk adds the SDK and list_mobile_apps gives the appKey that create_usability_task needs.

Each test costs credits. If the balance is short, relay the top-up link the tool returns.`;
