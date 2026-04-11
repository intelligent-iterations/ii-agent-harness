import { listSlackChannelCanvases, slackChannelCanvasUrl } from "./slackCanvas.js";
import {
  readSlackCanvas,
  replaceSlackCanvasMarkdown,
  slackErrorCode,
  type SlackCanvasReadResult,
  type SlackCanvasSyncClient
} from "./taskCanvasSync.js";
import type { ContinueLoopState, SessionRecord } from "./types.js";

export const SCHEDULE_CANVAS_LABEL = "schedule";
const SCHEDULE_MANAGED_NOTE = "Managed by tmux-slack-hero schedule sync. Keep the header row intact and use ISO-8601 UTC timestamps.";

const SCHEDULE_COLUMNS = [
  "ID",
  "Kind",
  "Status",
  "Interval Minutes",
  "Started At (UTC)",
  "Next Run At (UTC)",
  "Total Runs",
  "Completed Runs",
  "Target",
  "Notes"
] as const;

export type ScheduleEntryStatus = "active" | "completed" | "cancelled";

export interface ScheduleCanvasEntry {
  id: string;
  kind: string;
  status: ScheduleEntryStatus;
  intervalMinutes: number;
  startedAt: string;
  nextRunAt: string | null;
  totalRuns: number;
  completedRuns: number;
  target: string;
  notes: string;
}

export interface ScheduleCanvasState {
  label: string;
  entries: ScheduleCanvasEntry[];
  issues: string[];
}

export interface ScheduleCanvasSyncResult {
  canvasId: string | null;
  canvasUrl: string | null;
  warning: string | null;
}

function decodeHtml(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripHtml(text: string): string {
  return decodeHtml(
    text
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<\/div>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function looksLikeHtmlTable(text: string): boolean {
  return /<table\b/i.test(text) && /<tr\b/i.test(text);
}

function extractMarkdownTableRows(text: string): string[][] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\|.*\|$/.test(line))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim())
    );
}

function extractHtmlTableRows(text: string): string[][] {
  const rows: string[][] = [];
  for (const row of text.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = Array.from(row[1]?.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi) ?? []).map((cell) =>
      stripHtml(cell[1] ?? "")
    );
    if (cells.length > 0) {
      rows.push(cells);
    }
  }
  return rows;
}

function parsePositiveInt(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseIso(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") {
    return null;
  }
  return Number.isNaN(Date.parse(trimmed)) ? null : trimmed;
}

function normalizeStatus(value: string): ScheduleEntryStatus | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === "active" || normalized === "completed" || normalized === "cancelled") {
    return normalized;
  }
  return null;
}

function truncateCell(value: string, maxLength = 140): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

export function defaultScheduleCanvasMarkdown(label = SCHEDULE_CANVAS_LABEL): string {
  return [
    `# ${label}`,
    "",
    `_${SCHEDULE_MANAGED_NOTE}_`,
    "",
    `| ${SCHEDULE_COLUMNS.join(" | ")} |`,
    `| ${SCHEDULE_COLUMNS.map(() => "---").join(" | ")} |`
  ].join("\n") + "\n";
}

function isManagedEmptyScheduleCanvas(markdownOrHtml: string, label: string): boolean {
  const normalized = markdownOrHtml.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return true;
  }
  if (normalized === defaultScheduleCanvasMarkdown(label).trim()) {
    return true;
  }
  const lines = stripHtml(markdownOrHtml)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return true;
  }
  const remaining = lines.filter((line) => line.toLowerCase() !== label.toLowerCase());
  return remaining.length === 1 && remaining[0] === SCHEDULE_MANAGED_NOTE;
}

export function parseScheduleCanvas(markdownOrHtml: string, label = SCHEDULE_CANVAS_LABEL): ScheduleCanvasState {
  const rows = looksLikeHtmlTable(markdownOrHtml) ? extractHtmlTableRows(markdownOrHtml) : extractMarkdownTableRows(markdownOrHtml);
  const issues: string[] = [];
  if (rows.length === 0) {
    if (!isManagedEmptyScheduleCanvas(markdownOrHtml, label)) {
      issues.push(`Schedule canvas format needs fixing: expected the managed \`${label}\` table header.`);
    }
    return { label, entries: [], issues };
  }
  const [header, ...rest] = rows;
  if (header.length !== SCHEDULE_COLUMNS.length || header.some((cell, index) => cell !== SCHEDULE_COLUMNS[index])) {
    return {
      label,
      entries: [],
      issues: [`Schedule canvas format needs fixing: expected columns \`${SCHEDULE_COLUMNS.join(" | ")}\`.`]
    };
  }
  const entries: ScheduleCanvasEntry[] = [];
  for (const row of rest) {
    if (row.every((cell) => /^-+$/.test(cell))) {
      continue;
    }
    if (row.length !== SCHEDULE_COLUMNS.length) {
      issues.push("Schedule canvas format needs fixing: one or more rows do not match the required column count.");
      continue;
    }
    const intervalMinutes = parsePositiveInt(row[3] ?? "");
    const startedAt = parseIso(row[4] ?? "");
    const nextRunAt = parseIso(row[5] ?? "");
    const totalRuns = parsePositiveInt(row[6] ?? "");
    const completedRuns = parsePositiveInt(row[7] ?? "");
    const status = normalizeStatus(row[2] ?? "");
    if (!row[0] || !row[1] || !status || intervalMinutes === null || !startedAt || totalRuns === null || completedRuns === null || !row[8]) {
      issues.push(`Schedule canvas format needs fixing: invalid values in row \`${row.join(" | ")}\`.`);
      continue;
    }
    entries.push({
      id: row[0]!,
      kind: row[1]!,
      status,
      intervalMinutes,
      startedAt,
      nextRunAt,
      totalRuns,
      completedRuns,
      target: row[8]!,
      notes: row[9] ?? ""
    });
  }
  return { label, entries, issues };
}

export function renderScheduleCanvasMarkdown(entries: ScheduleCanvasEntry[], label = SCHEDULE_CANVAS_LABEL): string {
  const sorted = [...entries].sort((left, right) => {
    const leftWeight = left.status === "active" ? 0 : left.status === "cancelled" ? 2 : 1;
    const rightWeight = right.status === "active" ? 0 : right.status === "cancelled" ? 2 : 1;
    if (leftWeight !== rightWeight) {
      return leftWeight - rightWeight;
    }
    return right.startedAt.localeCompare(left.startedAt);
  });
  const rows = sorted.map((entry) =>
    [
      entry.id,
      entry.kind,
      entry.status,
      String(entry.intervalMinutes),
      entry.startedAt,
      entry.nextRunAt ?? "none",
      String(entry.totalRuns),
      String(entry.completedRuns),
      entry.target,
      truncateCell(entry.notes)
    ].join(" | ")
  );
  return [
    `# ${label}`,
    "",
    `_${SCHEDULE_MANAGED_NOTE}_`,
    "",
    `| ${SCHEDULE_COLUMNS.join(" | ")} |`,
    `| ${SCHEDULE_COLUMNS.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row} |`)
  ].join("\n") + "\n";
}

function scheduleEntryId(sessionId: string): string {
  return `continue:${sessionId}`;
}

export function buildContinueLoopScheduleEntry(
  session: SessionRecord,
  loop: ContinueLoopState,
  status: ScheduleEntryStatus,
  notes: string
): ScheduleCanvasEntry {
  return {
    id: scheduleEntryId(session.sessionId),
    kind: "continue_loop",
    status,
    intervalMinutes: Math.max(1, Math.round(loop.intervalMs / 60_000)),
    startedAt: loop.startedAt,
    nextRunAt: status === "active" ? loop.nextRunAt : null,
    totalRuns: loop.totalRuns,
    completedRuns: loop.completedRuns,
    target: session.sessionId,
    notes
  };
}

async function ensureScheduleCanvas(
  session: SessionRecord,
  client: SlackCanvasSyncClient
): Promise<{ canvasId: string; created: boolean }> {
  const canvases = await listSlackChannelCanvases({ channelId: session.channelId }, client);
  const existing = canvases.find((canvas) => canvas.label.trim().toLowerCase() === SCHEDULE_CANVAS_LABEL);
  if (existing) {
    return { canvasId: existing.canvasId, created: false };
  }
  const created = await client.apiCall("conversations.canvases.create", {
    channel_id: session.channelId,
    title: SCHEDULE_CANVAS_LABEL,
    document_content: {
      type: "markdown",
      markdown: defaultScheduleCanvasMarkdown()
    }
  });
  const canvasId = typeof created.canvas_id === "string" ? created.canvas_id.trim() : "";
  if (!canvasId) {
    throw new Error("Slack did not return a canvas id for the schedule canvas.");
  }
  await client.apiCall("canvases.access.set", {
    canvas_id: canvasId,
    access_level: "write",
    channel_ids: [session.channelId]
  });
  return { canvasId, created: true };
}

async function readScheduleCanvas(
  session: SessionRecord,
  client: SlackCanvasSyncClient
): Promise<{ canvasId: string; current: SlackCanvasReadResult; parsed: ScheduleCanvasState }> {
  const ensured = await ensureScheduleCanvas(session, client);
  const current = await readSlackCanvas({
    canvasId: ensured.canvasId,
    label: SCHEDULE_CANVAS_LABEL,
    client
  });
  return {
    canvasId: ensured.canvasId,
    current,
    parsed: parseScheduleCanvas(current.markdown)
  };
}

export async function syncContinueLoopScheduleCanvas(args: {
  session: SessionRecord;
  loop: ContinueLoopState;
  status: ScheduleEntryStatus;
  notes: string;
  client: SlackCanvasSyncClient | null;
}): Promise<ScheduleCanvasSyncResult> {
  if (!args.client) {
    return {
      canvasId: null,
      canvasUrl: null,
      warning: "Schedule canvas sync is unavailable because no Slack client is configured."
    };
  }
  const { canvasId, parsed } = await readScheduleCanvas(args.session, args.client);
  if (parsed.issues.length > 0) {
    return {
      canvasId,
      canvasUrl: slackChannelCanvasUrl(args.session),
      warning: parsed.issues.join(" ")
    };
  }
  const entry = buildContinueLoopScheduleEntry(args.session, args.loop, args.status, args.notes);
  const nextEntries = [...parsed.entries.filter((item) => item.id !== entry.id), entry];
  const sync = await replaceSlackCanvasMarkdown({
    canvasId,
    markdown: renderScheduleCanvasMarkdown(nextEntries),
    client: args.client
  });
  return {
    canvasId,
    canvasUrl: slackChannelCanvasUrl(args.session),
    warning: sync.ok ? null : `Schedule canvas sync failed: ${sync.error ?? "unknown_error"}.`
  };
}

export function buildScheduleWarningMessage(warning: string): string {
  return `${warning} Fix the \`${SCHEDULE_CANVAS_LABEL}\` canvas table before Hero can sync scheduled actions again.`;
}

export const __testOnly = {
  extractHtmlTableRows,
  extractMarkdownTableRows,
  scheduleEntryId,
  truncateCell
};
