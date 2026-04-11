import { Buffer } from "node:buffer";
import process from "node:process";

import {
  appendBoundSlackCanvasMarkdown,
  boundSlackCanvasId,
  defaultTaskHomeMarkdown,
  parseManagedPlanningArtifactMarkdown,
  readBoundSlackCanvas,
  replaceBoundSlackCanvasMarkdown,
  replaceManagedPlanningArtifactMarkdown,
  type ManagedPlanningArtifact
} from "./taskCanvasSync.js";
import { normalizeTaskHomeLabel } from "./taskHome.js";
import type { PlanningArtifactStatus, SessionTaskConfig } from "./types.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

type McpTransport = "unknown" | "content-length" | "line-delimited";

const sessionTaskConfig: SessionTaskConfig = {
  provider: "mcp",
  homeKind: process.env.HERO_TASK_HOME_KIND === "none" ? "none" : "canvas",
  homeLabel: normalizeTaskHomeLabel(process.env.HERO_TASK_HOME_LABEL),
  autoCreateHome: process.env.HERO_TASK_HOME_AUTO_CREATE !== "0"
};

function response(id: string | number | null | undefined, result: unknown): void {
  writeMessage({
    jsonrpc: "2.0",
    id: id ?? null,
    result
  });
}

function failure(id: string | number | null | undefined, message: string): void {
  writeMessage({
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code: -32000,
      message
    }
  });
}

let transport: McpTransport = "unknown";

function writeMessage(message: unknown): void {
  const body = JSON.stringify(message);
  if (transport === "line-delimited") {
    process.stdout.write(`${body}\n`);
    return;
  }
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
}

function configuredLabel(args: Record<string, unknown> | undefined): string {
  return normalizeTaskHomeLabel(typeof args?.label === "string" ? args.label : sessionTaskConfig.homeLabel);
}

function currentCanvasUris(label: string) {
  return {
    markdownUri: `hero-task://canvas/${encodeURIComponent(label)}.md`,
    stateUri: `hero-task://canvas/${encodeURIComponent(label)}.json`,
    planningUri: `hero-task://canvas/${encodeURIComponent(label)}.planning.json`
  };
}

function heroCanvasId(): string {
  return boundSlackCanvasId();
}

function normalizePlanningStatus(value: unknown, fallback: PlanningArtifactStatus = "draft"): PlanningArtifactStatus {
  return value === "draft" || value === "in_review" || value === "approved" || value === "changes_requested" || value === "continued"
    ? value
    : fallback;
}

function normalizePlanningArtifact(input: Record<string, unknown>, current: ManagedPlanningArtifact | null): ManagedPlanningArtifact {
  const artifactId = typeof input.artifactId === "string" && input.artifactId.trim() ? input.artifactId.trim() : current?.artifactId ?? "plan_current";
  const revision = typeof input.revision === "number" && Number.isFinite(input.revision)
    ? Math.max(1, Math.trunc(input.revision))
    : current?.revision ?? 1;
  return {
    artifactId,
    revision,
    status: normalizePlanningStatus(input.status, current?.status ?? "draft"),
    title: typeof input.title === "string" ? input.title.trim() || null : current?.title ?? null,
    summary: typeof input.summary === "string" ? input.summary.trim() || null : current?.summary ?? null,
    requestedBy: typeof input.requestedBy === "string" ? input.requestedBy.trim() || null : current?.requestedBy ?? null,
    requestedAt: typeof input.requestedAt === "string" ? input.requestedAt.trim() || null : current?.requestedAt ?? null,
    reviewerId: typeof input.reviewerId === "string" ? input.reviewerId.trim() || null : current?.reviewerId ?? null,
    reviewedAt: typeof input.reviewedAt === "string" ? input.reviewedAt.trim() || null : current?.reviewedAt ?? null,
    lastAction:
      input.lastAction === "requested_review" || input.lastAction === "approved" || input.lastAction === "changes_requested" || input.lastAction === "continued"
        ? input.lastAction
        : current?.lastAction ?? null
  };
}

function artifactFingerprint(artifact: ManagedPlanningArtifact): string {
  return JSON.stringify({
    artifactId: artifact.artifactId,
    revision: artifact.revision,
    status: artifact.status,
    title: artifact.title,
    summary: artifact.summary,
    requestedBy: artifact.requestedBy,
    requestedAt: artifact.requestedAt,
    reviewerId: artifact.reviewerId,
    reviewedAt: artifact.reviewedAt,
    lastAction: artifact.lastAction
  });
}

async function currentPlanningArtifact(label: string): Promise<{ canvasId: string; markdown: string; artifact: ManagedPlanningArtifact | null }> {
  const current = await readBoundSlackCanvas({ label });
  return {
    canvasId: current.canvasId,
    markdown: current.markdown,
    artifact: parseManagedPlanningArtifactMarkdown(current.markdown).artifact
  };
}

async function writePlanningArtifact(label: string, artifact: ManagedPlanningArtifact): Promise<{ canvasId: string; markdown: string; artifact: ManagedPlanningArtifact }> {
  const current = await readBoundSlackCanvas({ label });
  const markdown = replaceManagedPlanningArtifactMarkdown(current.markdown, artifact);
  const sync = await replaceBoundSlackCanvasMarkdown({ markdown });
  if (!sync.ok) {
    throw new Error(sync.error ?? "Slack canvas write failed.");
  }
  return {
    canvasId: current.canvasId,
    markdown,
    artifact
  };
}

function planningPayload(args: {
  label: string;
  canvasId: string;
  artifact: ManagedPlanningArtifact | null;
  continuationPrompt?: string | null;
}): Record<string, unknown> {
  return {
    label: args.label,
    canvasId: args.canvasId,
    artifactId: args.artifact?.artifactId ?? null,
    revision: args.artifact?.revision ?? null,
    status: args.artifact?.status ?? null,
    fingerprint: args.artifact ? artifactFingerprint(args.artifact) : null,
    summary: args.artifact
      ? {
          title: args.artifact.title,
          summary: args.artifact.summary,
          requestedBy: args.artifact.requestedBy,
          requestedAt: args.artifact.requestedAt,
          reviewerId: args.artifact.reviewerId,
          reviewedAt: args.artifact.reviewedAt,
          lastAction: args.artifact.lastAction
        }
      : null,
    continuationPrompt: args.continuationPrompt ?? null
  };
}

function toolList() {
  return {
    tools: [
      {
        name: "hero_get_or_create_task_home",
        description: "Return the bound Slack canvas for this session.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" }
          },
          additionalProperties: false
        }
      },
      {
        name: "hero_read_task_home",
        description: "Read the current Slack canvas markdown exactly as stored in Slack.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" }
          },
          additionalProperties: false
        }
      },
      {
        name: "hero_write_task_home",
        description: "Replace or append to the current Slack canvas markdown without imposing a task template.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" },
            markdown: { type: "string" },
            mode: {
              type: "string",
              enum: ["replace", "append"]
            }
          },
          required: ["markdown"],
          additionalProperties: false
        }
      },
      {
        name: "hero_list_tasks",
        description: "Best-effort parse of task items from the current Slack canvas markdown if it uses structured task sections.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" }
          },
          additionalProperties: false
        }
      },
      {
        name: "hero_get_planning_artifact",
        description: "Read the current managed planning artifact state from the bound Slack canvas.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" }
          },
          additionalProperties: false
        }
      },
      {
        name: "hero_upsert_planning_artifact",
        description: "Create or replace the managed planning artifact draft inside the bound Slack canvas.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" },
            artifactId: { type: "string" },
            revision: { type: "number" },
            status: { type: "string", enum: ["draft", "in_review", "approved", "changes_requested", "continued"] },
            title: { type: "string" },
            summary: { type: "string" },
            requestedBy: { type: "string" },
            requestedAt: { type: "string" },
            reviewerId: { type: "string" },
            reviewedAt: { type: "string" },
            lastAction: { type: "string", enum: ["requested_review", "approved", "changes_requested", "continued"] }
          },
          additionalProperties: false
        }
      },
      {
        name: "hero_request_planning_review",
        description: "Mark the current planning artifact as pending review.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" },
            artifactId: { type: "string" },
            revision: { type: "number" },
            requestedBy: { type: "string" },
            requestedAt: { type: "string" }
          },
          additionalProperties: false
        }
      },
      {
        name: "hero_record_planning_review_decision",
        description: "Record a planning review decision for the current artifact and reject stale revisions.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" },
            artifactId: { type: "string" },
            revision: { type: "number" },
            decision: { type: "string", enum: ["approved", "changes_requested", "continue"] },
            reviewerId: { type: "string" },
            reviewedAt: { type: "string" }
          },
          required: ["artifactId", "revision", "decision"],
          additionalProperties: false
        }
      },
      {
        name: "hero_prepare_planning_continuation",
        description: "Build a deterministic MCP-first continuation prompt from the current planning artifact state.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" },
            decision: { type: "string", enum: ["approved", "changes_requested", "continue"] }
          },
          additionalProperties: false
        }
      },
      {
        name: "hero_write_task",
        description: "Deprecated. Freeform canvases should be edited through hero_write_task_home instead.",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            label: { type: "string" },
            title: { type: "string" },
            status: {
              type: "string",
              enum: ["active", "queued", "blocked", "completed"]
            },
            detail: { type: "string" }
          },
          additionalProperties: false
        }
      },
      {
        name: "hero_set_task_status",
        description: "Deprecated. Freeform canvases should be edited through hero_write_task_home instead.",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string" },
            id: { type: "string" },
            status: {
              type: "string",
              enum: ["active", "queued", "blocked", "completed"]
            }
          },
          additionalProperties: false
        }
      }
    ]
  };
}

function resourceList() {
  const label = normalizeTaskHomeLabel(sessionTaskConfig.homeLabel);
  const { markdownUri, stateUri, planningUri } = currentCanvasUris(label);
  return {
    resources: [
      {
        uri: markdownUri,
        name: label,
        description: `Slack canvas markdown for ${label}`,
        mimeType: "text/markdown"
      },
      {
        uri: stateUri,
        name: `${label} Parsed State`,
        description: `Best-effort parsed task state for ${label}`,
        mimeType: "application/json"
      },
      {
        uri: planningUri,
        name: `${label} Planning Artifact`,
        description: `Managed planning artifact state for ${label}`,
        mimeType: "application/json"
      }
    ]
  };
}

function resourceTemplates() {
  return {
    resourceTemplates: [
      {
        uriTemplate: "hero-task://canvas/{label}.md",
        name: "Hero Task Canvas Markdown",
        mimeType: "text/markdown",
        description: "Live markdown from the bound Slack canvas."
      },
      {
        uriTemplate: "hero-task://canvas/{label}.json",
        name: "Hero Task Canvas Parsed State",
        mimeType: "application/json",
        description: "Best-effort parsed task state from the bound Slack canvas."
      },
      {
        uriTemplate: "hero-task://canvas/{label}.planning.json",
        name: "Hero Planning Artifact State",
        mimeType: "application/json",
        description: "Managed planning artifact state from the bound Slack canvas."
      }
    ]
  };
}

function parseLabelFromUri(uri: string): { label: string; kind: "markdown" | "state" | "planning" } | null {
  const planningMatch = /^hero-task:\/\/canvas\/(.+)\.planning\.json$/.exec(uri);
  if (planningMatch) {
    return {
      label: normalizeTaskHomeLabel(decodeURIComponent(planningMatch[1] ?? "")),
      kind: "planning"
    };
  }
  const match = /^hero-task:\/\/canvas\/(.+)\.(md|json)$/.exec(uri);
  if (!match) {
    return null;
  }
  return {
    label: normalizeTaskHomeLabel(decodeURIComponent(match[1] ?? "")),
    kind: match[2] === "json" ? "state" : "markdown"
  };
}

async function readResource(uri: string) {
  const parsed = parseLabelFromUri(uri);
  if (!parsed) {
    throw new Error(`Unsupported resource uri: ${uri}`);
  }
  const current = await readBoundSlackCanvas({
    label: parsed.label
  });
  return {
    contents: [
      parsed.kind === "planning"
        ? {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(planningPayload({
              label: parsed.label,
              canvasId: current.canvasId,
              artifact: parseManagedPlanningArtifactMarkdown(current.markdown).artifact
            }), null, 2)
          }
        : parsed.kind === "state"
          ? {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(current.parsed, null, 2)
            }
          : {
              uri,
              mimeType: "text/markdown",
              text: current.markdown
            }
    ]
  };
}

function textResult(text: string) {
  return {
    content: [
      {
        type: "text",
        text
      }
    ]
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown> | undefined,
  helpers: {
    readCanvas: typeof readBoundSlackCanvas;
    replaceCanvas: typeof replaceBoundSlackCanvasMarkdown;
  } = {
    readCanvas: readBoundSlackCanvas,
    replaceCanvas: replaceBoundSlackCanvasMarkdown
  }
) {
  const label = configuredLabel(args);
  const currentPlanningArtifactWith = async (artifactLabel: string): Promise<{ canvasId: string; markdown: string; artifact: ManagedPlanningArtifact | null }> => {
    const current = await helpers.readCanvas({ label: artifactLabel });
    return {
      canvasId: current.canvasId,
      markdown: current.markdown,
      artifact: parseManagedPlanningArtifactMarkdown(current.markdown).artifact
    };
  };
  const writePlanningArtifactWith = async (artifactLabel: string, artifact: ManagedPlanningArtifact): Promise<{ canvasId: string; markdown: string; artifact: ManagedPlanningArtifact }> => {
    const current = await helpers.readCanvas({ label: artifactLabel });
    const markdown = replaceManagedPlanningArtifactMarkdown(current.markdown, artifact);
    const sync = await helpers.replaceCanvas({ markdown });
    if (!sync.ok) {
      throw new Error(sync.error ?? "Slack canvas write failed.");
    }
    return {
      canvasId: current.canvasId,
      markdown,
      artifact
    };
  };
  switch (name) {
    case "hero_get_or_create_task_home": {
      const canvasId = boundSlackCanvasId();
      const { markdownUri, stateUri } = currentCanvasUris(label);
      return textResult(
        JSON.stringify(
          {
            created: false,
            label,
            canvasId,
            markdownUri,
            stateUri,
            defaultMarkdown: defaultTaskHomeMarkdown(label)
          },
          null,
          2
        )
      );
    }
    case "hero_read_task_home": {
      const current = await helpers.readCanvas({
        label
      });
      return textResult(
        JSON.stringify(
          {
            label,
            canvasId: current.canvasId,
            markdown: current.markdown,
            plainText: current.plainText,
            slackSync: current.sync
          },
          null,
          2
        )
      );
    }
    case "hero_write_task_home": {
      const markdown = typeof args?.markdown === "string" ? args.markdown : "";
      if (!markdown.trim()) {
        throw new Error("hero_write_task_home requires non-empty markdown.");
      }
      const mode = args?.mode === "append" ? "append" : "replace";
      const sync =
        mode === "append"
          ? await appendBoundSlackCanvasMarkdown({
              label,
              markdown
            })
          : await helpers.replaceCanvas({
              markdown: markdown.endsWith("\n") ? markdown : `${markdown}\n`
            });
      if (!sync.ok) {
        throw new Error(sync.error ?? "Slack canvas write failed.");
      }
      const current = await helpers.readCanvas({
        label
      });
      return textResult(
        JSON.stringify(
          {
            label,
            canvasId: current.canvasId,
            markdown: current.markdown,
            slackSync: sync
          },
          null,
          2
        )
      );
    }
    case "hero_list_tasks": {
      const current = await helpers.readCanvas({
        label
      });
      return textResult(
        JSON.stringify(
          {
            label: current.parsed.label,
            tasks: current.parsed.tasks,
            plainText: current.plainText,
            slackSync: current.sync,
            note: "Best-effort parse only. This canvas is treated as freeform markdown."
          },
          null,
          2
        )
      );
    }
    case "hero_get_planning_artifact": {
      const current = await currentPlanningArtifactWith(label);
      return textResult(JSON.stringify(planningPayload({ label, canvasId: current.canvasId, artifact: current.artifact }), null, 2));
    }
    case "hero_upsert_planning_artifact": {
      const current = await currentPlanningArtifactWith(label);
      const artifact = normalizePlanningArtifact(args ?? {}, current.artifact);
      const written = await writePlanningArtifactWith(label, artifact);
      return textResult(JSON.stringify(planningPayload({ label, canvasId: written.canvasId, artifact: written.artifact }), null, 2));
    }
    case "hero_request_planning_review": {
      const current = await currentPlanningArtifactWith(label);
      if (!current.artifact) {
        throw new Error("No planning artifact exists to request review for.");
      }
      const artifact = normalizePlanningArtifact(
        {
          ...current.artifact,
          artifactId: typeof args?.artifactId === "string" ? args.artifactId : current.artifact.artifactId,
          revision: typeof args?.revision === "number" ? args.revision : current.artifact.revision,
          status: "in_review",
          requestedBy: typeof args?.requestedBy === "string" ? args.requestedBy : current.artifact.requestedBy,
          requestedAt: typeof args?.requestedAt === "string" ? args.requestedAt : current.artifact.requestedAt,
          lastAction: "requested_review"
        },
        current.artifact
      );
      const written = await writePlanningArtifactWith(label, artifact);
      return textResult(JSON.stringify(planningPayload({ label, canvasId: written.canvasId, artifact: written.artifact }), null, 2));
    }
    case "hero_record_planning_review_decision": {
      const current = await currentPlanningArtifactWith(label);
      if (!current.artifact) {
        throw new Error("No planning artifact exists to review.");
      }
      const artifactId = typeof args?.artifactId === "string" ? args.artifactId : "";
      const revision = typeof args?.revision === "number" ? Math.trunc(args.revision) : NaN;
      if (artifactId !== current.artifact.artifactId || revision !== current.artifact.revision) {
        throw new Error("Stale planning review revision.");
      }
      const decision = args?.decision === "approved" || args?.decision === "changes_requested" || args?.decision === "continue" ? args.decision : null;
      if (!decision) {
        throw new Error("Planning review decision is required.");
      }
      const nextStatus: PlanningArtifactStatus = decision === "continue" ? "continued" : decision;
      const lastAction = decision === "continue" ? "continued" : decision;
      const artifact = normalizePlanningArtifact(
        {
          ...current.artifact,
          status: nextStatus,
          reviewerId: typeof args?.reviewerId === "string" ? args.reviewerId : current.artifact.reviewerId,
          reviewedAt: typeof args?.reviewedAt === "string" ? args.reviewedAt : current.artifact.reviewedAt,
          lastAction
        },
        current.artifact
      );
      const written = await writePlanningArtifactWith(label, artifact);
      return textResult(JSON.stringify(planningPayload({ label, canvasId: written.canvasId, artifact: written.artifact }), null, 2));
    }
    case "hero_prepare_planning_continuation": {
      const current = await currentPlanningArtifactWith(label);
      if (!current.artifact) {
        throw new Error("No planning artifact exists to continue from.");
      }
      const decision = args?.decision === "approved" || args?.decision === "changes_requested" || args?.decision === "continue" ? args.decision : null;
      const continuationPrompt = [
        "Planning review action was recorded in /hero.",
        `Re-read the current planning artifact through the mounted hero-task MCP server before doing anything else.`,
        `Use hero_get_planning_artifact for the current state and trust the MCP artifact over transcript memory.`,
        decision ? `Latest review decision: ${decision}.` : null,
        `Artifact ID: ${current.artifact.artifactId}.`,
        `Revision: ${current.artifact.revision}.`,
        `Status: ${current.artifact.status}.`,
        "After re-reading the artifact, continue the same tmux-backed session from that state."
      ].filter(Boolean).join("\n");
      return textResult(JSON.stringify(planningPayload({ label, canvasId: current.canvasId, artifact: current.artifact, continuationPrompt }), null, 2));
    }
    case "hero_write_task":
    case "hero_set_task_status":
      throw new Error(
        "Structured task mutations are disabled for this freeform Slack canvas. Read with hero_read_task_home and edit with hero_write_task_home."
      );
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

interface TaskMcpOverrides {
  readBoundSlackCanvasImpl?: typeof readBoundSlackCanvas;
  replaceBoundSlackCanvasMarkdownImpl?: typeof replaceBoundSlackCanvasMarkdown;
}

async function dispatchMessage(message: JsonRpcRequest, overrides: TaskMcpOverrides = {}): Promise<unknown> {
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2025-03-26",
        capabilities: {
          resources: {},
          tools: {}
        },
        serverInfo: {
          name: "hero-task",
          version: "0.2.0"
        }
      };
    case "notifications/initialized":
      return null;
    case "ping":
      return {};
    case "tools/list":
      return toolList();
    case "tools/call":
      return await callTool(String(message.params?.name ?? ""), message.params?.arguments as Record<string, unknown> | undefined, {
        readCanvas: overrides.readBoundSlackCanvasImpl ?? readBoundSlackCanvas,
        replaceCanvas: overrides.replaceBoundSlackCanvasMarkdownImpl ?? replaceBoundSlackCanvasMarkdown
      });
    case "resources/list":
      return resourceList();
    case "resources/templates/list":
      return resourceTemplates();
    case "resources/read":
      return await readResource(String(message.params?.uri ?? ""));
    case "prompts/list":
      return { prompts: [] };
    default:
      throw new Error(`Unsupported method: ${message.method}`);
  }
}

async function handleMessage(message: JsonRpcRequest): Promise<void> {
  try {
    const result = await dispatchMessage(message);
    if (message.method !== "notifications/initialized") {
      response(message.id, result);
    }
  } catch (error) {
    failure(message.id, (error as Error).message);
  }
}

export const __testOnlyHandleMessage = dispatchMessage;

async function bootstrap(): Promise<void> {
  return;
}

let buffer = Buffer.alloc(0);

function inferTransport(): McpTransport {
  const prefix = buffer.toString("utf8", 0, Math.min(buffer.length, 32)).trimStart();
  if (!prefix) {
    return "unknown";
  }
  if (prefix.startsWith("{") || prefix.startsWith("[")) {
    return "line-delimited";
  }
  const headerPrefix = "content-length:";
  const lowered = prefix.toLowerCase();
  if (headerPrefix.startsWith(lowered) || lowered.startsWith(headerPrefix)) {
    return "content-length";
  }
  return "unknown";
}

function nextLineDelimitedMessage(): string | null {
  const newlineIndex = buffer.indexOf("\n");
  if (newlineIndex === -1) {
    return null;
  }
  let line = buffer.slice(0, newlineIndex).toString("utf8");
  buffer = buffer.slice(newlineIndex + 1);
  if (line.endsWith("\r")) {
    line = line.slice(0, -1);
  }
  return line.trim() ? line : "";
}

function nextContentLengthMessage(): string | null {
  const crlfHeaderEnd = buffer.indexOf("\r\n\r\n");
  const lfHeaderEnd = buffer.indexOf("\n\n");
  const headerEnd = crlfHeaderEnd === -1 ? lfHeaderEnd : lfHeaderEnd === -1 ? crlfHeaderEnd : Math.min(crlfHeaderEnd, lfHeaderEnd);
  if (headerEnd === -1) {
    return null;
  }
  const separatorLength = headerEnd === crlfHeaderEnd ? 4 : 2;
  const header = buffer.slice(0, headerEnd).toString("utf8");
  const lengthMatch = /Content-Length:\s*(\d+)/i.exec(header);
  if (!lengthMatch) {
    buffer = Buffer.alloc(0);
    return null;
  }
  const length = Number(lengthMatch[1]);
  const bodyStart = headerEnd + separatorLength;
  if (buffer.length < bodyStart + length) {
    return null;
  }
  const body = buffer.slice(bodyStart, bodyStart + length).toString("utf8");
  buffer = buffer.slice(bodyStart + length);
  return body;
}

function processBuffer(): void {
  while (true) {
    if (transport === "unknown") {
      transport = inferTransport();
    }
    if (transport === "unknown") {
      return;
    }
    const body = transport === "line-delimited" ? nextLineDelimitedMessage() : nextContentLengthMessage();
    if (body == null) {
      return;
    }
    if (!body) {
      continue;
    }
    void handleMessage(JSON.parse(body) as JsonRpcRequest).catch((error) => {
      failure(null, (error as Error).message);
    });
  }
}

void bootstrap().catch((error) => {
  failure(null, (error as Error).message);
});

process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  processBuffer();
});
