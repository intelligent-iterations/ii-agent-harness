import { buildSessionTaskSource, resolveBoundSlackCanvasId } from "./taskSource.js";
import { normalizeTaskHomeLabel } from "./taskHome.js";
import { defaultTaskHomeMarkdown } from "./taskCanvasSync.js";
import type { SessionRecord, SessionSlackCanvasState } from "./types.js";

interface SlackCanvasClient {
  apiCall(method: string, options?: Record<string, unknown>): Promise<any>;
}

export interface SlackChannelCanvasRef {
  canvasId: string;
  label: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function slackChannelCanvasUrl(session: Pick<SessionRecord, "teamId" | "channelId">): string {
  return `https://app.slack.com/client/${encodeURIComponent(session.teamId)}/${encodeURIComponent(session.channelId)}`;
}

function slackErrorCode(error: unknown): string {
  if (typeof error === "object" && error && "data" in error) {
    const value = (error as { data?: { error?: unknown } }).data?.error;
    if (typeof value === "string") {
      return value;
    }
  }
  return "";
}

function isCanvasPermissionError(error: unknown): boolean {
  const code = slackErrorCode(error);
  return code === "missing_scope" || code === "not_allowed_token_type";
}

function extractCanvasId(payload: Record<string, unknown>): string | null {
  const direct = payload.canvas_id;
  if (typeof direct === "string" && direct.trim()) {
    return direct;
  }
  const channel = payload.channel as { properties?: Record<string, unknown> } | undefined;
  const properties = channel?.properties;
  const canvas = properties?.canvas as Record<string, unknown> | undefined;
  for (const candidate of [canvas?.id, canvas?.canvas_id, canvas?.file_id]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }
  const solutions = properties?.channel_solutions as { canvas_ids?: unknown } | undefined;
  if (Array.isArray(solutions?.canvas_ids)) {
    const first = solutions.canvas_ids.find((value) => typeof value === "string" && value.trim()) as string | undefined;
    if (first) {
      return first;
    }
  }
  const tabs = Array.isArray(properties?.tabs) ? (properties?.tabs as Array<Record<string, unknown>>) : [];
  for (const tab of tabs) {
    if (tab.type !== "channel_canvas" && tab.type !== "canvas") {
      continue;
    }
    const data = tab.data as Record<string, unknown> | undefined;
    for (const candidate of [data?.canvas_id, data?.id, data?.file_id]) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate;
      }
    }
  }
  return null;
}

export function extractChannelCanvases(payload: Record<string, unknown>): SlackChannelCanvasRef[] {
  const channel = payload.channel as { properties?: Record<string, unknown> } | undefined;
  const properties = channel?.properties;
  const tabs = Array.isArray(properties?.tabs) ? (properties?.tabs as Array<Record<string, unknown>>) : [];
  const canvases: SlackChannelCanvasRef[] = [];
  for (const tab of tabs) {
    if (tab.type !== "channel_canvas" && tab.type !== "canvas") {
      continue;
    }
    const data = tab.data as Record<string, unknown> | undefined;
    const canvasId =
      (typeof data?.file_id === "string" && data.file_id.trim() ? data.file_id.trim() : "") ||
      (typeof data?.canvas_id === "string" && data.canvas_id.trim() ? data.canvas_id.trim() : "") ||
      (typeof data?.id === "string" && data.id.trim() ? data.id.trim() : "");
    const label = typeof tab.label === "string" && tab.label.trim() ? tab.label.trim() : "Hero Tasks";
    if (!canvasId) {
      continue;
    }
    if (!canvases.some((canvas) => canvas.canvasId === canvasId)) {
      canvases.push({ canvasId, label });
    }
  }
  return canvases;
}

async function lookupChannelCanvasId(session: SessionRecord, slackClient: SlackCanvasClient): Promise<string | null> {
  const info = await slackClient.apiCall("conversations.info", {
    channel: session.channelId
  });
  return extractCanvasId(info);
}

export async function listSlackChannelCanvases(session: Pick<SessionRecord, "channelId">, slackClient: SlackCanvasClient): Promise<SlackChannelCanvasRef[]> {
  const info = await slackClient.apiCall("conversations.info", {
    channel: session.channelId
  });
  return extractChannelCanvases(info);
}

async function ensureChannelWriteAccess(
  session: SessionRecord,
  canvasId: string,
  slackClient: SlackCanvasClient
): Promise<void> {
  await slackClient.apiCall("canvases.access.set", {
    canvas_id: canvasId,
    access_level: "write",
    channel_ids: [session.channelId]
  });
}

export async function ensureSlackCanvasForSession(
  session: SessionRecord,
  slackClient: SlackCanvasClient
): Promise<SessionSlackCanvasState | null> {
  if (session.taskConfig.homeKind !== "canvas") {
    return null;
  }
  const label = normalizeTaskHomeLabel(session.taskConfig.homeLabel);
  const channelUrl = slackChannelCanvasUrl(session);
  const markdown = defaultTaskHomeMarkdown(label);
  let canvasId = resolveBoundSlackCanvasId(session);
  let created = false;

  if (!canvasId) {
    try {
      const response = await slackClient.apiCall("conversations.canvases.create", {
        channel_id: session.channelId,
        title: label,
        document_content: {
          type: "markdown",
          markdown
        }
      });
      canvasId = extractCanvasId(response) ?? "";
      created = true;
    } catch (error) {
      const code = slackErrorCode(error);
      if (code === "channel_canvas_already_exists") {
        canvasId = (await lookupChannelCanvasId(session, slackClient)) ?? "";
      } else if (isCanvasPermissionError(error)) {
        return {
          canvasId: resolveBoundSlackCanvasId(session),
          channelUrl,
          lastSyncedAt: session.slackCanvas?.lastSyncedAt ?? null,
          lastSyncError: code || "missing_scope"
        };
      } else {
        throw error;
      }
    }
  }

  if (!canvasId) {
    return {
      canvasId: "",
      channelUrl,
      lastSyncedAt: session.slackCanvas?.lastSyncedAt ?? null,
      lastSyncError: "canvas_not_found"
    };
  }

  try {
    await ensureChannelWriteAccess(session, canvasId, slackClient);
  } catch (error) {
    if (isCanvasPermissionError(error)) {
      return {
        canvasId,
        channelUrl,
        lastSyncedAt: session.slackCanvas?.lastSyncedAt ?? null,
        lastSyncError: slackErrorCode(error) || "missing_scope"
      };
    }
    throw error;
  }

  return {
    canvasId,
    channelUrl,
    lastSyncedAt: created ? nowIso() : session.slackCanvas?.lastSyncedAt ?? null,
    lastSyncError: null
  };
}
