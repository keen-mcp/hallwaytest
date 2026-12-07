/**
 * How a good usability suite is found and written. Shared by the MCP planner, which the customer's
 * own assistant follows, and by the agent that writes suites on our side, so both produce the same
 * kind of test. The MCP description embeds these strings verbatim: changing them changes it too.
 */
export const taskMarkdownFormattingRules = `MARKDOWN FORMATTING (mandatory when writing or passing task Markdown):
- Use real newline characters in the string. Never pass a single-line blob with the two-character text \\n.
- Separate paragraphs and labeled fields with a blank line.
- Put each of Role / Situation / Goal / Stop when on its own line with a bold label, and a blank line between fields.
- Test data: blank line after the heading, then a bullet list (- item). Leave a blank line before the list.
- Inline code / exact values a tester must type: wrap in single backticks, e.g. \`nano\` or \`james.test+t1@example.com\`.
  If the phrase itself contains a backtick, wrap with double backticks: \`\`Use \`code\` here.\`\`.
- Prefer fenced code blocks only for multi-line payloads the tester must paste.
- Each task is a heading followed by its fields as plain Markdown below it — never wrap a task in a collapsible/expandable block (no <details>/<summary>).
- Do not collapse the task into one paragraph.`;

export const testDataSpecialCaseRules = `TEST DATA SPECIAL CASES:
- If the flow requires confirming a phone number or email address (OTP, verification code, confirmation link) before it can proceed, do not invent a test email or test phone number for that step. Write \`use your credentials\` instead, so the tester enters their own real email/phone and can retrieve the code.
- If the flow requires signing in and the target platform has closed or disabled public registration (invite-only, no self-serve signup, no way to create a fresh test account), do not invent login credentials.`;

export const flowDiscoveryRules = `Mine all available project/session context: routes, page components,
  navigation, schemas/models, auth, checkout, onboarding, specs, READMEs,
  recent commits, recently edited files. Recent or discovery-dependent flows
  get higher priority.

  Rank flows by criticality:
  - Critical: failure loses a sale or account immediately
  - High: blocks a critical flow or destroys trust
  - Medium: suppresses conversion but allows success
  - Low: cosmetic/informational
  Bump a flow up one level if it is new, recently changed, or
  discovery-dependent.

  Select 5–10 flows (one task per flow; never duplicate a flow — repeated
  paths contaminate later recordings).`;

export const leakFreeRules = `Tester-facing fields must be leak-free: no
  UI element names, jargon, step counts, or navigation hints.`;
