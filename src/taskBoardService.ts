import { buildSessionTaskSource } from "./taskSource.js";
import { listSlackChannelCanvases, slackChannelCanvasUrl, type SlackChannelCanvasRef } from "./slackCanvas.js";
import { normalizeTaskHomeLabel } from "./taskHome.js";
import { defaultTaskHomeMarkdown, fetchSlackCanvasMarkdown, slackErrorCode } from "./taskCanvasSync.js";
import type { SessionRecord, SessionSlackCanvasState, SessionTaskSource } from "./types.js";

interface SlackTaskBoardClient {
  apiCall(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export class TaskBoardImportPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskBoardImportPermissionError";
  }
}

function encodeDataUrl(text: string): string {
  return `data:text/plain;charset=utf-8,${encodeURIComponent(text)}`;
}

async function verifySlackCanvasReadable(canvasId: string, client: SlackTaskBoardClient): Promise<void> {
  try {
    await fetchSlackCanvasMarkdown(canvasId, client);
  } catch (error) {
    const code = slackErrorCode(error);
    if (code === "missing_scope") {
      throw new TaskBoardImportPermissionError("This Slack app needs files:read to attach an existing task board canvas.");
    }
    throw error;
  }
}

export function findReusableChannelCanvasByLabel(
  canvases: SlackChannelCanvasRef[],
  label: string
): SlackChannelCanvasRef | null {
  const normalized = normalizeTaskHomeLabel(label);
  const matches = canvases.filter((canvas) => normalizeTaskHomeLabel(canvas.label) === normalized);
  return matches.length === 1 ? matches[0]! : null;
}

export async function seedEmptyTaskBoardForSource(args: {
  taskSource: SessionTaskSource;
  label: string;
}): Promise<void> {
  void args;
}

export async function provisionTaskBoardForSession(args: {
  command: { team_id: string; channel_id: string };
  client: SlackTaskBoardClient | null;
  taskConfig: SessionRecord["taskConfig"];
  selectedExistingCanvas: SlackChannelCanvasRef | null;
  newCanvasLabel?: string;
}): Promise<{
  taskConfig: SessionRecord["taskConfig"];
  taskSource: SessionTaskSource | null;
  slackCanvas: SessionSlackCanvasState | null;
  warning?: string | null;
}> {
  const taskConfig = args.taskConfig;
  if (taskConfig.homeKind !== "canvas") {
    return {
      taskConfig,
      taskSource: null,
      slackCanvas: null
    };
  }

  const wantsNewBoard = Boolean(args.newCanvasLabel?.trim());
  const selectedLabel = normalizeTaskHomeLabel(
    wantsNewBoard ? args.newCanvasLabel : args.selectedExistingCanvas?.label ?? taskConfig.homeLabel
  );

  if (wantsNewBoard) {
    if (!args.client) {
      throw new Error("Slack canvas creation is unavailable for this registration.");
    }
    const markdown = defaultTaskHomeMarkdown(selectedLabel);
    const created = await args.client.apiCall("conversations.canvases.create", {
      channel_id: args.command.channel_id,
      title: selectedLabel,
      document_content: {
        type: "markdown",
        markdown
      }
    });
    const canvasId = typeof created.canvas_id === "string" ? created.canvas_id : "";
    if (!canvasId) {
      throw new Error("Slack did not return a canvas id for the new board.");
    }
    const taskSource: SessionTaskSource = {
      kind: "registered_board",
      provider: taskConfig.provider,
      registration: "session_instantiation",
      board: {
        kind: "canvas",
        id: canvasId,
        label: selectedLabel
      }
    };
    return {
      taskConfig: {
        ...taskConfig,
        homeLabel: selectedLabel
      },
      taskSource,
      slackCanvas: {
        canvasId,
        channelUrl: slackChannelCanvasUrl({ teamId: args.command.team_id, channelId: args.command.channel_id }),
        lastSyncedAt: null,
        lastSyncError: null
      },
      warning: null
    };
  }

  if (args.selectedExistingCanvas) {
    if (!args.client) {
      throw new Error("Slack canvas access is unavailable for this registration.");
    }
    const taskSource: SessionTaskSource = {
      kind: "registered_board",
      provider: taskConfig.provider,
      registration: "session_instantiation",
      board: {
        kind: "canvas",
        id: args.selectedExistingCanvas.canvasId,
        label: selectedLabel
      }
    };
    return {
      taskConfig: {
        ...taskConfig,
        homeLabel: selectedLabel
      },
      taskSource,
      slackCanvas: {
        canvasId: args.selectedExistingCanvas.canvasId,
        channelUrl: slackChannelCanvasUrl({ teamId: args.command.team_id, channelId: args.command.channel_id }),
        lastSyncedAt: null,
        lastSyncError: null
      },
      warning: null
    };
  }

  const taskSource = buildSessionTaskSource({
    ...taskConfig,
    homeLabel: selectedLabel
  });
  return {
    taskConfig: {
      ...taskConfig,
      homeLabel: selectedLabel
    },
    taskSource,
    slackCanvas: null,
    warning: null
  };
}

export async function importTaskBoardFromCanvas(args: {
  taskSource: SessionTaskSource;
  label: string;
  canvasId: string;
  client: SlackTaskBoardClient;
}): Promise<void> {
  void args.taskSource;
  void args.label;
  await verifySlackCanvasReadable(args.canvasId, args.client);
}

export async function findReusableTaskBoardForChannel(args: {
  channelId: string;
  label: string;
  client: SlackTaskBoardClient | null;
}): Promise<SlackChannelCanvasRef | null> {
  if (!args.client) {
    return null;
  }
  const canvases = await listSlackChannelCanvases({ channelId: args.channelId }, args.client);
  return findReusableChannelCanvasByLabel(canvases, args.label);
}

export const __testOnly = {
  encodeDataUrl,
  verifySlackCanvasReadable
};
