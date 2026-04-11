import { fileURLToPath } from "node:url";

import dotenv from "dotenv";
import { WebClient } from "@slack/web-api";

import { resolveHeroEnvFilePath, resolveHeroSlackBotToken } from "./slackClient.js";
import {
  createTaskHomeState,
  normalizeTaskHomeLabel,
  parseTaskHomeMarkdown,
  renderTaskHomeMarkdown,
  type TaskHomeState,
  type TaskHomeStatus,
  type TaskHomeTask
} from "./taskHome.js";
import type { PlanningArtifactStatus } from "./types.js";

const HERO_ENV_FILE = resolveHeroEnvFilePath({
  fallbackPath: fileURLToPath(new URL("../../.env", import.meta.url))
});

dotenv.config({
  path: HERO_ENV_FILE
});

export interface SlackCanvasSyncClient {
  apiCall(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface SlackCanvasSyncStatus {
  attempted: boolean;
  ok: boolean;
  error: string | null;
}

export interface SlackCanvasReadResult {
  canvasId: string;
  label: string;
  markdown: string;
  plainText: string;
  parsed: TaskHomeState;
  sync: SlackCanvasSyncStatus;
}

export interface ManagedPlanningArtifact {
  artifactId: string;
  revision: number;
  status: PlanningArtifactStatus;
  title: string | null;
  summary: string | null;
  requestedBy: string | null;
  requestedAt: string | null;
  reviewerId: string | null;
  reviewedAt: string | null;
  lastAction: "requested_review" | "approved" | "changes_requested" | "continued" | null;
}

export interface ManagedPlanningArtifactParseResult {
  artifact: ManagedPlanningArtifact | null;
  startIndex: number;
  endIndex: number;
}

function slackBotToken(env: NodeJS.ProcessEnv = process.env): string {
  return env.HERO_TASK_SLACK_BOT_TOKEN?.trim() || resolveHeroSlackBotToken({ env, envFilePath: HERO_ENV_FILE });
}

export function boundSlackCanvasId(env: NodeJS.ProcessEnv = process.env): string {
  return env.HERO_TASK_SLACK_CANVAS_ID?.trim() || "";
}

export function hasBoundSlackCanvas(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(boundSlackCanvasId(env) && slackBotToken(env));
}

const PLAN_BLOCK_START = "<!-- hero-plan-block:start -->";
const PLAN_BLOCK_END = "<!-- hero-plan-block:end -->";

function syncClient(input?: SlackCanvasSyncClient, env: NodeJS.ProcessEnv = process.env): SlackCanvasSyncClient | null {
  if (input) {
    return input;
  }
  const token = slackBotToken(env);
  if (!token) {
    return null;
  }
  return new WebClient(token) as unknown as SlackCanvasSyncClient;
}

function extractFileDownloadUrl(payload: Record<string, unknown>): string | null {
  const file = payload.file as Record<string, unknown> | undefined;
  for (const candidate of [file?.url_private_download, file?.url_private, file?.preview]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

export function slackErrorCode(error: unknown): string {
  if (typeof error === "object" && error && "data" in error) {
    const value = (error as { data?: { error?: unknown } }).data?.error;
    if (typeof value === "string") {
      return value;
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return "unknown_error";
}

export function defaultTaskHomeMarkdown(label: string, timestamp = nowIso()): string {
  return renderTaskHomeMarkdown(createTaskHomeState(label, [], timestamp));
}

function nowIso(): string {
  return new Date().toISOString();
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

function looksLikeSlackCanvasHtml(text: string): boolean {
  return /<h1\b/i.test(text) && /<li\b/i.test(text);
}

function renderHtmlHeading(level: number, content: string): string {
  const text = stripHtml(content);
  if (!text) {
    return "";
  }
  if (/^[-*]\s+/.test(text)) {
    return text;
  }
  return `${"#".repeat(Math.max(1, Math.min(level, 6)))} ${text}`;
}

export function slackCanvasPlainText(markdownOrHtml: string): string {
  if (!looksLikeSlackCanvasHtml(markdownOrHtml)) {
    return markdownOrHtml.replace(/\r\n?/g, "\n").trim();
  }
  const text = decodeHtml(markdownOrHtml)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_match, level, content) => `\n${renderHtmlHeading(Number(level), content)}\n`)
    .replace(/<\/?(?:ul|ol|div|p|section)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function taskIdFromText(text: string, index: number): string {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/g, "")
    .replace(/-+$/g, "")
    .slice(0, 48);
  return normalized ? `${normalized}-${index + 1}` : `task-${index + 1}`;
}

function extractSlackCanvasListItemLines(html: string): string[] {
  return decodeHtml(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/span>/gi, "\n")
      .replace(/<(?:div|p|section|ul|ol)\b[^>]*>/gi, "\n")
      .replace(/<\/(?:div|p|section|ul|ol)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0);
}

function parseSlackCanvasHtml(html: string, fallbackLabel: string): TaskHomeState {
  const labelMatch = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const label = normalizeTaskHomeLabel(stripHtml(labelMatch?.[1] ?? fallbackLabel));
  const statuses: Array<{ heading: string; status: TaskHomeStatus }> = [
    { heading: "Active", status: "active" },
    { heading: "Queued", status: "queued" },
    { heading: "Blocked", status: "blocked" },
    { heading: "Completed", status: "completed" }
  ];
  const tasks: TaskHomeTask[] = [];
  const timestamp = nowIso();

  for (const { heading, status } of statuses) {
    const sectionPattern = new RegExp(`<h2\\b[^>]*>${heading}<\\/h2>([\\s\\S]*?)(?=<h2\\b|$)`, "i");
    const sectionMatch = sectionPattern.exec(html);
    if (!sectionMatch) {
      continue;
    }
    const section = sectionMatch[1] ?? "";
    const liMatches = section.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi);
    for (const match of liMatches) {
      const lines = extractSlackCanvasListItemLines(match[1] ?? "");
      const [firstLine, ...detailLines] = lines;
      if (!firstLine || /^none$/i.test(firstLine)) {
        continue;
      }
      const explicitId = /^\[([^\]]+)\]\s+([\s\S]+)$/.exec(firstLine);
      tasks.push({
        id: explicitId?.[1]?.trim() || taskIdFromText(firstLine, tasks.length),
        title: explicitId?.[2]?.trim() || firstLine,
        status,
        detail: detailLines.length > 0 ? detailLines.join("\n") : null,
        createdAt: timestamp,
        updatedAt: timestamp
      });
    }
  }

  return {
    version: 1,
    kind: "canvas",
    label,
    createdAt: timestamp,
    updatedAt: timestamp,
    tasks
  };
}

export function parseSlackCanvasDocument(markdownOrHtml: string, fallbackLabel: string): TaskHomeState {
  return looksLikeSlackCanvasHtml(markdownOrHtml)
    ? parseSlackCanvasHtml(markdownOrHtml, fallbackLabel)
    : parseTaskHomeMarkdown(markdownOrHtml, fallbackLabel);
}

function requireBoundCanvas(env: NodeJS.ProcessEnv): string {
  const canvasId = boundSlackCanvasId(env);
  if (!canvasId) {
    throw new Error("No Slack canvas is bound for this session.");
  }
  return canvasId;
}

function requireSyncClient(client: SlackCanvasSyncClient | null): SlackCanvasSyncClient {
  if (!client) {
    throw new Error("Slack canvas sync is unavailable because no bot token is configured.");
  }
  return client;
}

function normalizePlanValue(value: string): string | null {
  const trimmed = value.trim();
  return trimmed && trimmed.toLowerCase() !== "none" ? trimmed : null;
}

function parsePlanField(lines: string[], label: string): string | null {
  const prefix = `${label}:`;
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  if (!line) {
    return null;
  }
  return normalizePlanValue(line.slice(prefix.length));
}

export function parseManagedPlanningArtifactMarkdown(markdown: string): ManagedPlanningArtifactParseResult {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const startIndex = normalized.indexOf(PLAN_BLOCK_START);
  if (startIndex === -1) {
    return { artifact: null, startIndex: -1, endIndex: -1 };
  }
  const endMarkerIndex = normalized.indexOf(PLAN_BLOCK_END, startIndex);
  if (endMarkerIndex === -1) {
    return { artifact: null, startIndex, endIndex: -1 };
  }
  const endIndex = endMarkerIndex + PLAN_BLOCK_END.length;
  const block = normalized.slice(startIndex, endIndex);
  const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
  const artifactId = parsePlanField(lines, "Artifact ID");
  if (!artifactId) {
    return { artifact: null, startIndex, endIndex };
  }
  const revisionText = parsePlanField(lines, "Revision");
  const status = (parsePlanField(lines, "Status") ?? "draft") as PlanningArtifactStatus;
  return {
    artifact: {
      artifactId,
      revision: revisionText ? Math.max(1, Number.parseInt(revisionText, 10) || 1) : 1,
      status,
      title: parsePlanField(lines, "Title"),
      summary: parsePlanField(lines, "Summary"),
      requestedBy: parsePlanField(lines, "Requested By"),
      requestedAt: parsePlanField(lines, "Requested At"),
      reviewerId: parsePlanField(lines, "Reviewer"),
      reviewedAt: parsePlanField(lines, "Reviewed At"),
      lastAction: (parsePlanField(lines, "Last Action") as ManagedPlanningArtifact["lastAction"]) ?? null
    },
    startIndex,
    endIndex
  };
}

function renderManagedPlanningArtifactBlock(artifact: ManagedPlanningArtifact): string {
  return [
    PLAN_BLOCK_START,
    "## Plan Review",
    `Artifact ID: ${artifact.artifactId}`,
    `Revision: ${artifact.revision}`,
    `Status: ${artifact.status}`,
    `Title: ${artifact.title ?? "None"}`,
    `Summary: ${artifact.summary ?? "None"}`,
    `Requested By: ${artifact.requestedBy ?? "None"}`,
    `Requested At: ${artifact.requestedAt ?? "None"}`,
    `Reviewer: ${artifact.reviewerId ?? "None"}`,
    `Reviewed At: ${artifact.reviewedAt ?? "None"}`,
    `Last Action: ${artifact.lastAction ?? "None"}`,
    PLAN_BLOCK_END
  ].join("\n");
}

export function replaceManagedPlanningArtifactMarkdown(markdown: string, artifact: ManagedPlanningArtifact): string {
  const normalized = markdown.replace(/\r\n?/g, "\n").trimEnd();
  const rendered = renderManagedPlanningArtifactBlock(artifact);
  const parsed = parseManagedPlanningArtifactMarkdown(normalized);
  if (parsed.startIndex !== -1 && parsed.endIndex !== -1) {
    const before = normalized.slice(0, parsed.startIndex).trimEnd();
    const after = normalized.slice(parsed.endIndex).trimStart();
    return [before, rendered, after].filter(Boolean).join("\n\n") + "\n";
  }
  return [normalized, rendered].filter(Boolean).join("\n\n") + "\n";
}

export async function fetchSlackCanvasMarkdown(
  canvasId: string,
  client: SlackCanvasSyncClient,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const info = await client.apiCall("files.info", {
    file: canvasId
  });
  const url = extractFileDownloadUrl(info);
  if (!url) {
    throw new Error(`Slack did not return downloadable content for canvas ${canvasId}.`);
  }
  const headers: Record<string, string> = {};
  const token = slackBotToken(env);
  if (!url.startsWith("data:") && token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(url, {
    headers
  });
  if (!response.ok) {
    throw new Error(`Slack canvas download failed with HTTP ${response.status}.`);
  }
  return await response.text();
}

export async function readBoundSlackCanvas(args: {
  label: string;
  env?: NodeJS.ProcessEnv;
  client?: SlackCanvasSyncClient;
}): Promise<SlackCanvasReadResult> {
  const env = args.env ?? process.env;
  return readSlackCanvas({
    canvasId: requireBoundCanvas(env),
    label: args.label,
    env,
    client: args.client
  });
}

export async function readSlackCanvas(args: {
  canvasId: string;
  label: string;
  env?: NodeJS.ProcessEnv;
  client?: SlackCanvasSyncClient;
}): Promise<SlackCanvasReadResult> {
  const env = args.env ?? process.env;
  const client = requireSyncClient(syncClient(args.client, env));
  const markdown = await fetchSlackCanvasMarkdown(args.canvasId, client, env);
  return {
    canvasId: args.canvasId,
    label: normalizeTaskHomeLabel(args.label),
    markdown,
    plainText: slackCanvasPlainText(markdown),
    parsed: parseSlackCanvasDocument(markdown, args.label),
    sync: {
      attempted: true,
      ok: true,
      error: null
    }
  };
}

export async function replaceBoundSlackCanvasMarkdown(args: {
  markdown: string;
  env?: NodeJS.ProcessEnv;
  client?: SlackCanvasSyncClient;
}): Promise<SlackCanvasSyncStatus> {
  const env = args.env ?? process.env;
  return replaceSlackCanvasMarkdown({
    canvasId: requireBoundCanvas(env),
    markdown: args.markdown,
    env,
    client: args.client
  });
}

export async function replaceSlackCanvasMarkdown(args: {
  canvasId: string;
  markdown: string;
  env?: NodeJS.ProcessEnv;
  client?: SlackCanvasSyncClient;
}): Promise<SlackCanvasSyncStatus> {
  const env = args.env ?? process.env;
  const client = requireSyncClient(syncClient(args.client, env));
  try {
    await client.apiCall("canvases.edit", {
      canvas_id: args.canvasId,
      changes: [
        {
          operation: "replace",
          document_content: {
            type: "markdown",
            markdown: args.markdown
          }
        }
      ]
    });
    return {
      attempted: true,
      ok: true,
      error: null
    };
  } catch (error) {
    return {
      attempted: true,
      ok: false,
      error: slackErrorCode(error)
    };
  }
}

export async function appendBoundSlackCanvasMarkdown(args: {
  label: string;
  markdown: string;
  env?: NodeJS.ProcessEnv;
  client?: SlackCanvasSyncClient;
}): Promise<SlackCanvasSyncStatus> {
  const current = await readBoundSlackCanvas({
    label: args.label,
    env: args.env,
    client: args.client
  });
  const existing = current.markdown.replace(/\s+$/g, "");
  const addition = args.markdown.trim();
  const next = existing ? `${existing}\n\n${addition}\n` : `${addition}\n`;
  return replaceBoundSlackCanvasMarkdown({
    markdown: next,
    env: args.env,
    client: args.client
  });
}
