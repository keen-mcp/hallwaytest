/**
 * Normalize tester-facing task Markdown so CommonMark renders labeled fields,
 * lists, and <details> blocks even when the model under-formats newlines.
 */
export function normalizeTaskMarkdown(input: string): string {
  let text = input.replace(/\r\n/g, "\n");

  // Defensive: some models store a one-line blob with literal "\n" sequences.
  const realNewlines = (text.match(/\n/g) ?? []).length;
  const literalEscapes = (text.match(/\\n/g) ?? []).length;
  if (realNewlines <= 1 && literalEscapes >= 2) {
    text = text.replace(/\\n/g, "\n");
  }

  const lines = text.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const prev = out.length > 0 ? out[out.length - 1] : null;
    const prevBlank = prev === null || prev.trim() === "";

    if (isLabeledFieldLine(line) && prev !== null && !prevBlank) {
      out.push("");
    } else if (isListStartLine(line) && prev !== null && !prevBlank && !isListStartLine(prev)) {
      out.push("");
    } else if (/^<\/details>\s*$/i.test(line) && prev !== null && !prevBlank) {
      out.push("");
    }

    out.push(line);

    if (/<\/summary>\s*$/i.test(line)) {
      const next = lines[i + 1];
      if (next !== undefined && next.trim() !== "") {
        out.push("");
      }
    }
  }

  return out.join("\n");
}

/**
 * Instructions written in /app arrive with "&", "<" and ">" escaped, which Markdown undoes everywhere
 * but in code; this undoes it there. Instructions from the MCP tool are not escaped, so a literal
 * "&lt;" inside their code is shown as "<". The result is for a text node only, never for HTML.
 */
export function decodeCode(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/** Where a test was asked for, in a few words for a list row; null when that was not recorded. */
export function testSourceLabel(source: "mcp" | "app" | "github" | null | undefined, repository?: string | null): string | null {
  if (source === "mcp") return "Via MCP";
  if (source === "app") return "Via web app";
  if (source === "github") return repository ? `From GitHub · ${repository}` : "From GitHub";
  return null;
}

const LABELED_FIELD = /^\*\*[A-Za-z][^*]*:\*\*/;

function isLabeledFieldLine(line: string): boolean {
  return LABELED_FIELD.test(line.trim());
}

function isListStartLine(line: string): boolean {
  return /^\s*([-*+]|\d+\.)\s+\S/.test(line);
}

/** Derive a short human title for list rows from task instructions. */
export function deriveTaskTitle(instructions: string | undefined, runId: string): string {
  if (instructions) {
    const heading = instructions.match(/^\s{0,3}#{1,3}\s+(.+)$/m);
    if (heading?.[1]) return cleanTitle(heading[1]);

    const goal = instructions.match(/^\*\*Goal:\*\*\s*(.+)$/m);
    if (goal?.[1]) {
      const value = cleanTitle(goal[1]);
      if (value.length > 72) return `${value.slice(0, 69).trimEnd()}…`;
      return value;
    }

    const summary = instructions.match(/<summary>\s*<strong>\s*([^<]+)\s*<\/strong>/i)
      ?? instructions.match(/<summary>\s*([^<]+)\s*<\/summary>/i);
    if (summary?.[1]) return cleanTitle(summary[1].replace(/&middot;/g, "·"));
  }

  const short = runId.replace(/-/g, "").slice(0, 8);
  return `Usability test · ${short}`;
}

/**
 * The goal and role of a task for list rows, so a tester can choose a test without opening it.
 * Falls back to the first plain paragraph when the task has no labeled goal.
 */
export function deriveTaskSummary(instructions: string | undefined): { goal: string | null; role: string | null } {
  if (!instructions) return { goal: null, role: null };
  const field = (label: string) => {
    const match = instructions.match(new RegExp(`^\\s*\\*\\*${label}:\\*\\*\\s*(.+)$`, "mi"));
    return match?.[1] ? plainText(match[1]) || null : null;
  };
  const goal = field("Goal") ?? firstParagraph(instructions);
  return { goal, role: field("Role") };
}

function firstParagraph(instructions: string): string | null {
  for (const line of instructions.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || /^(#|<|[-*+]\s|\d+\.\s|\*\*[^*]+:\*\*)/.test(text)) continue;
    return plainText(text) || null;
  }
  return null;
}

function plainText(value: string): string {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[*_`#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Drop a leading `# heading` when the page already shows that title above the instructions. */
export function withoutLeadingTitle(instructions: string): string {
  return instructions.replace(/^\s*#{1,3}\s+[^\n]*\n?/, "").replace(/^\s+/, "");
}

// English to match the rest of the hub's copy, which is not translated.
const RELATIVE_TIME = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/** "just now", "12 minutes ago", "3 hours ago", "yesterday", then the date once it is a week old. */
export function formatRunAge(iso: string | undefined, now = Date.now()): string | null {
  if (!iso) return null;
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return null;
  const minutes = Math.round((now - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return RELATIVE_TIME.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return RELATIVE_TIME.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 7) return RELATIVE_TIME.format(-days, "day");
  return formatRunTimestamp(iso);
}

function cleanTitle(value: string): string {
  return value.replace(/\s+/g, " ").replace(/[*_`#]/g, "").trim();
}

export function statusLabel(status: string): string {
  switch (status) {
    case "waiting_for_tester":
      return "Needs accept";
    case "accepted":
      return "Ready to start";
    case "testing":
      return "In progress";
    case "jamdev_submitted":
      return "Submitted";
    default:
      return status.replaceAll("_", " ");
  }
}

export function statusBadgeClass(status: string): string {
  switch (status) {
    case "waiting_for_tester":
      return "bg-amber-50 text-amber-800 ring-amber-200";
    case "accepted":
      return "bg-sky-50 text-sky-800 ring-sky-200";
    case "testing":
      return "bg-indigo-50 text-indigo-800 ring-indigo-200";
    case "jamdev_submitted":
      return "bg-emerald-50 text-emerald-800 ring-emerald-200";
    default:
      return "bg-slate-100 text-slate-700 ring-slate-200";
  }
}

export function hostnameOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** Format a run's ISO creation time for the hub UI, in the tester's locale. */
export function formatRunTimestamp(iso: string | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
