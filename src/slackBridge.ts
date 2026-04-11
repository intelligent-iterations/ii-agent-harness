import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type { ContinuePromptRecord } from "./continuePromptStore.js";
import {
  findReusableTaskBoardForChannel,
  provisionTaskBoardForSession
} from "./taskBoardService.js";
import {
  buildScheduleWarningMessage,
  syncContinueLoopScheduleCanvas
} from "./scheduleCanvas.js";
import { parseManagedPlanningArtifactMarkdown, readBoundSlackCanvas, type SlackCanvasSyncClient } from "./taskCanvasSync.js";
import { buildSessionTaskSource, describeSessionTaskSource, resolveBoundSlackCanvasId } from "./taskSource.js";
import {
  parseContinueArgs,
  parseHeroControlSelection,
  parseRuntimeSlackEventPayload,
  parseSlackCanvasUrl,
  resolveRepoSelection
} from "./slackBridgeModel.js";
import { detectCodexPlaceholderPrompt } from "./runtime.js";
import { resolveHeroEnvFilePath, resolveHeroSlackBotToken } from "./slackClient.js";
import { ensureSlackCanvasForSession, listSlackChannelCanvases, slackChannelCanvasUrl } from "./slackCanvas.js";
import { DEFAULT_HERO_SLACK_POLICY, type HeroSlackPolicy } from "./slackPolicy.js";
import { normalizeTaskHomeLabel } from "./taskHome.js";
import { evaluateDoctorChecks, type TmuxSlackHeroSystem } from "./system.js";
import type { StoredTranscriptChunk } from "./transcript.js";
import type {
  ContinueLoopState,
  PendingInteraction,
  PendingPlanReviewState,
  RuntimeId,
  RuntimeSlackImage,
  RuntimeSlackVideo,
  SandboxProfileId,
  SessionPlanningArtifactState,
  SessionRecord,
  SessionSlackCanvasState,
  SessionSlackReplyState,
  SessionTaskSource,
  TaskHomeKind
} from "./types.js";

class KeyedQueue {
  private tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        if (this.tails.get(key) === next) {
          this.tails.delete(key);
        }
      });
    this.tails.set(key, next);
    return next;
  }
}

function sessionCanvasUrl(session: SessionRecord, executionUrl: string): string | null {
  if (session.slackCanvas?.channelUrl) {
    return session.slackCanvas.channelUrl;
  }
  if (session.taskConfig.homeKind !== "canvas") {
    return null;
  }
  return `${executionUrl}/canvas`;
}

function slackApiErrorCode(error: unknown): string {
  if (typeof error === "object" && error && "data" in error) {
    const value = (error as { data?: { error?: unknown } }).data?.error;
    if (typeof value === "string") {
      return value;
    }
  }
  return "";
}

function shouldIgnoreSlackDeliveryError(error: unknown): boolean {
  const code = slackApiErrorCode(error);
  return code === "channel_not_found" || code === "not_in_channel";
}

function canvasSyncClient(client: SlackWebClientLike): SlackCanvasSyncClient | null {
  if (!client.apiCall) {
    return null;
  }
  return {
    apiCall: client.apiCall.bind(client)
  };
}

async function buildCanvasShareText(session: SessionRecord, executionUrl: string): Promise<string | null> {
  if (session.taskConfig.homeKind !== "canvas") {
    return null;
  }
  const label = normalizeTaskHomeLabel(session.taskConfig.homeLabel);
  const canvasUrl = sessionCanvasUrl(session, executionUrl);
  const canvasId = resolveBoundSlackCanvasId(session);
  return [
    "Shared canvas for this session.",
    ...(canvasUrl ? [`open: <${canvasUrl}|Open Slack canvas>`] : []),
    ...(canvasId ? [`slack canvas id: \`${canvasId}\``] : []),
    `canvas: \`${label}\``,
    "storage: Slack canvas only"
  ].join("\n");
}

async function buildTaskBoardPromptSummary(session: SessionRecord): Promise<string | null> {
  if (session.taskConfig.homeKind !== "canvas") {
    return null;
  }
  const label = normalizeTaskHomeLabel(session.taskConfig.homeLabel);
  return [
    `Current task board for \`${label}\` is a freeform Slack canvas.`,
    "Read it through `hero_read_task_home` in the current turn before answering task or memory questions.",
    "Do not rewrite it into a rigid status template unless the user explicitly asks for that format.",
    "If the MCP task server is unavailable in a task-related turn, do not fall back to stale local task-home mirrors.",
    "If tmux-hero injects a fresh `Task board refresh for this turn:` snapshot, treat that snapshot as the live board for that turn and do not surface MCP startup or handshake noise unless the user explicitly asked for debugging details."
  ].join("\n");
}

function looksLikeTaskBoardQuestion(input: string): boolean {
  const normalized = input.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return (
    /\btask(s)?\b/.test(normalized) ||
    /\bboard\b/.test(normalized) ||
    /\bcanvas\b/.test(normalized) ||
    /\bpriorit(y|ies)\b/.test(normalized) ||
    /\bnext steps?\b/.test(normalized) ||
    /\bcurrent work\b/.test(normalized) ||
    /\bmemory\b/.test(normalized) ||
    /\bin scope\b/.test(normalized) ||
    /\bstatus\b/.test(normalized)
  );
}

function truncatePromptBlock(text: string, maxChars = 4000): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars).trimEnd()}\n\n[truncated]`;
}

async function buildLiveTaskBoardTurnContext(
  session: SessionRecord,
  input: string,
  client?: { apiCall(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>> }
): Promise<string | null> {
  if (session.runtime !== "codex" || session.taskConfig.homeKind !== "canvas" || !looksLikeTaskBoardQuestion(input)) {
    return null;
  }
  const canvasId = resolveBoundSlackCanvasId(session);
  if (!canvasId) {
    return [
      "Task board refresh for this turn failed.",
      "- No bound Slack canvas id is available for this session.",
      "- If `hero-task` is unavailable too, say that you could not read the live task board in this turn.",
      "- Do not answer from stale local task-home mirrors."
    ].join("\n");
  }
  try {
    const current = await readBoundSlackCanvas({
      label: normalizeTaskHomeLabel(session.taskConfig.homeLabel),
      env: {
        ...process.env,
        HERO_TASK_SLACK_CANVAS_ID: canvasId
      },
      client
    });
    return [
      "Task board refresh for this turn:",
      `- Bound board: \`${current.label}\``,
      "- This snapshot was read directly from the live Slack canvas just now and counts as the live board for this turn.",
      "- If `hero-task` is unavailable in this turn, answer from this snapshot instead of stale local task-home mirrors.",
      "- Do not mention `hero-task`, MCP startup, handshake, or tool errors in the user-facing reply unless the user explicitly asked you to debug task-board access.",
      "Live Slack canvas snapshot:",
      truncatePromptBlock(current.plainText || current.markdown)
    ].join("\n");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown_error";
    return [
      "Task board refresh for this turn failed.",
      `- Live Slack canvas read error: ${detail}`,
      "- If `hero-task` is unavailable too, say that you could not read the live task board in this turn.",
      "- Do not answer from stale local task-home mirrors or repo backlog files unless the user explicitly asks for those."
    ].join("\n");
  }
}

async function readRepoLocalCodexInstructions(cwd: string): Promise<string | null> {
  const candidate = path.join(cwd, ".hero", "tmux-hero-codex.md");
  try {
    const content = (await fs.readFile(candidate, "utf8")).trim();
    return content || null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

interface SlackWebClientLike {
  apiCall?(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  chat: {
    postMessage(args: {
      channel: string;
      thread_ts?: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }): Promise<{ ts?: string }>;
    update(args: {
      channel: string;
      ts: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }): Promise<unknown>;
  };
  files?: {
    uploadV2(args: {
      channel_id: string;
      thread_ts?: string;
      filename?: string;
      title?: string;
      file: Buffer;
    }): Promise<unknown>;
  };
  views?: {
    open(args: { trigger_id: string; view: unknown }): Promise<unknown>;
  };
  conversations?: {
    join(args: { channel: string }): Promise<unknown>;
  };
}

interface SlackActionPayload {
  action_id?: string;
  value?: string;
}

interface HeroCommandPayload {
  text: string;
  channel_id: string;
  team_id: string;
  user_id: string;
  trigger_id?: string;
  thread_ts?: string;
}

interface HeroEventPayload {
  channel: string;
  thread_ts?: string;
  ts?: string;
  text?: string;
  user?: string;
  subtype?: string;
  files?: HeroSlackFilePayload[];
}

interface HeroSlackFilePayload {
  id?: string;
  name?: string | null;
  title?: string | null;
  mimetype?: string | null;
  filetype?: string | null;
  url_private?: string | null;
  url_private_download?: string | null;
}

interface ViewSubmissionPayload {
  team?: {
    id?: string;
  };
  user?: {
    id?: string;
  };
  view: {
    callback_id?: string;
    private_metadata?: string;
    state?: {
      values?: Record<string, Record<string, { value?: unknown; selected_option?: { value?: unknown } | null }>>;
    };
  };
}

interface TimerApi {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

interface PollingConfig {
  initialPollMs: number;
  activePollMs: number;
  maxWaitMs: number;
  idlePollsBeforeReply: number;
  codexStructuredReplyGraceMs: number;
}

export interface ContinueRequestInput {
  sessionId: string;
  actor: string;
  message: string;
  awaitQueuedDrain?: boolean;
  hours?: number | null;
  intervalMinutes?: number | null;
  cancel?: boolean;
  inspect?: boolean;
  extendHours?: number | null;
  shortenHours?: number | null;
}

interface TurnRunState {
  turnId: string;
  replyNumber: number;
  updateNumber: number;
  actor: string;
  input: string;
  autoRequestMissingReply: boolean;
  placeholderTs: string | null;
  dispatched: boolean;
  structuredReplyDeadlineAt: number | null;
  status: "pending" | "blocked";
  sawStructuredEvent: boolean;
  finalReplyDelivered: boolean;
  finalReplyText: string | null;
  finalReplyImages: RuntimeSlackImage[];
  finalReplyVideos: RuntimeSlackVideo[];
  lastProgressText: string | null;
  lastProgressPostedAt: number | null;
  progressHistory: string[];
  progressCount: number;
}

interface ActiveRunState {
  processing: boolean;
  turns: TurnRunState[];
}

interface PreparedInboundSlackFile {
  fileId: string | null;
  name: string;
  mimetype: string | null;
  filetype: string | null;
  localPath: string | null;
  downloadUrl: string | null;
  isImage: boolean;
  error: string | null;
}

const REQUEST_REPLY_PROMPT = [
  "The previous execution finished without sending a Slack reply.",
  "Send the user-facing Slack reply now using the Slack side-channel final event.",
  "Do not describe the protocol or mention internal tooling.",
  "If there is truly nothing user-facing to say, send a brief final event saying execution finished with no user-facing reply."
].join(" ");
const TURN_REPLY_REMINDER = [
  "Slack reply requirement for this turn:",
  "- Before finishing, send the user-facing Slack reply using the Slack side-channel final event.",
  "- If there is truly nothing user-facing to say, send a brief final event saying execution finished with no user-facing reply.",
  "- For autonomous task work, do not stop on generic placeholder prompts like `@filename` when the active task, repo context, or current diff already tells you what file or next step to take. Choose the concrete file or action yourself and continue."
].join("\n");
const execFile = promisify(execFileCallback);

function nowIso(): string {
  return new Date().toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function planningArtifactFingerprint(input: {
  artifactId: string;
  revision: number;
  status: string;
  title: string | null;
  summary: string | null;
  requestedBy: string | null;
  requestedAt: string | null;
  reviewerId: string | null;
  reviewedAt: string | null;
  lastAction: string | null;
}): string {
  return JSON.stringify({
    artifactId: input.artifactId,
    revision: input.revision,
    status: input.status,
    title: input.title,
    summary: input.summary,
    requestedBy: input.requestedBy,
    requestedAt: input.requestedAt,
    reviewerId: input.reviewerId,
    reviewedAt: input.reviewedAt,
    lastAction: input.lastAction
  });
}

export function createHeroSlackBridge(input: {
  system: TmuxSlackHeroSystem;
  slackClient: SlackWebClientLike;
  adminUserIds: Set<string>;
  defaultRuntime?: "claude-code" | "codex" | "operator-shell";
  timers?: TimerApi;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  polling?: Partial<PollingConfig>;
  slackPolicy?: Partial<HeroSlackPolicy>;
  getContinuePrompts?: () => Promise<ContinuePromptRecord[]>;
  rememberContinuePrompt?: (text: string) => Promise<void>;
}): {
  handleCommand(args: {
    command: HeroCommandPayload;
    respond: (payload: { response_type: "ephemeral"; text: string }) => Promise<unknown>;
    client: SlackWebClientLike;
  }): Promise<void>;
  handleAutoStartCommand(args: {
    command: HeroCommandPayload;
    respond: (payload: { response_type: "ephemeral"; text: string }) => Promise<unknown>;
    client: SlackWebClientLike;
    cwd: string;
    runtime?: RuntimeId;
    sandboxProfile?: SandboxProfileId;
    taskConfig?: SessionRecord["taskConfig"];
    forceFresh?: boolean;
  }): Promise<void>;
  handleViewSubmission(args: {
    payload: ViewSubmissionPayload;
    client: SlackWebClientLike;
  }): Promise<{ response_action: "errors"; errors: Record<string, string> } | void>;
  handleContinueRequest(args: ContinueRequestInput): Promise<{ text: string }>;
  handleAppMention(args: { event: HeroEventPayload; body: { event_id?: string } }): Promise<void>;
  handleMessage(args: { event: HeroEventPayload; body: { event_id?: string } }): Promise<void>;
  handleSessionInput(args: { sessionId: string; actor: string; input: string }): Promise<void>;
  handleBlockAction(args: { action: SlackActionPayload; userId: string }): Promise<void>;
  handleRuntimeSlackEvent(args: { sessionId: string; token: string; payload: unknown }): Promise<{ status: number; body: unknown }>;
  handleSessionRuntimeFailure(args: { sessionId: string; detail: string; requiresNewSetup?: boolean }): Promise<void>;
} {
  const queue = new KeyedQueue();
  const { system, slackClient, adminUserIds, defaultRuntime = "codex" } = input;
  const timers: TimerApi = input.timers ?? {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout)
  };
  const now = input.now ?? (() => Date.now());
  const sleepFor = input.sleep ?? sleep;
  const polling: PollingConfig = {
    initialPollMs: 1_500,
    activePollMs: 1_000,
    maxWaitMs: 300_000,
    idlePollsBeforeReply: 2,
    codexStructuredReplyGraceMs: 30_000,
    ...input.polling
  };
  const slackPolicy: HeroSlackPolicy = {
    ...DEFAULT_HERO_SLACK_POLICY,
    ...(input.slackPolicy ?? {})
  };
  const scheduledContinue = new Map<
    string,
    {
      handle: unknown;
      state: ContinueLoopState;
    }
  >();
  const continueScheduleWarnings = new Map<string, string>();
  const scheduledPlaceholderScans = new Map<string, unknown>();
  const scheduledMissingReplyRecoveries = new Map<string, unknown>();
  const activeRuns = new Map<string, ActiveRunState>();
  const heroEnvFilePath = resolveHeroEnvFilePath({
    fallbackPath: path.resolve(process.cwd(), ".env")
  });

  function isAdmin(userId: string): boolean {
    return adminUserIds.has("*") || adminUserIds.has(userId);
  }

  function findSession(channelId: string, threadTs?: string): SessionRecord | undefined {
    if (threadTs) {
      const threadSession = system.store.getSessionByThread(channelId, threadTs);
      if (threadSession && threadSession.status !== "closed" && threadSession.status !== "archived" && !sessionNeedsNewSetup(threadSession)) {
        return threadSession;
      }
    }
    return system.store.getActiveSessionByChannel(channelId);
  }

  function normalizeSlackMessageSubtype(subtype?: string): string {
    return subtype?.trim().toLowerCase() ?? "";
  }

  function isSupportedUserMessageSubtype(subtype?: string): boolean {
    const normalized = normalizeSlackMessageSubtype(subtype);
    return !normalized || normalized === "file_share";
  }

  function fileDisplayName(file: HeroSlackFilePayload, index: number): string {
    return file.name?.trim() || file.title?.trim() || `attachment-${index + 1}`;
  }

  function sanitizeArtifactSegment(value: string, fallback: string): string {
    const normalized = value
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    return normalized || fallback;
  }

  function inboundSlackArtifactDir(session: SessionRecord): string {
    return path.join(path.dirname(system.config.stateFile), "slack-input-media", session.sessionId);
  }

  function eventTimestampSlug(event: HeroEventPayload): string {
    return sanitizeArtifactSegment(event.ts?.trim() ?? nowIso(), "event");
  }

  function slackFileDownloadUrl(file: HeroSlackFilePayload): string {
    return file.url_private_download?.trim() || file.url_private?.trim() || "";
  }

  function isImageSlackFile(file: HeroSlackFilePayload): boolean {
    return (file.mimetype?.trim().toLowerCase() ?? "").startsWith("image/");
  }

  async function fetchSlackPrivateFile(downloadUrl: string): Promise<Buffer> {
    const token = resolveHeroSlackBotToken({
      envFilePath: heroEnvFilePath,
      fallbackValue: process.env.HERO_SLACK_BOT_TOKEN
    });
    const headers = downloadUrl.startsWith("data:")
      ? undefined
      : token
        ? { Authorization: `Bearer ${token}` }
        : undefined;
    const response = await fetch(downloadUrl, {
      headers
    });
    if (!response.ok) {
      throw new Error(`download_failed:${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async function resolveInboundSlackFileDownloadUrl(file: HeroSlackFilePayload): Promise<string | null> {
    const direct = slackFileDownloadUrl(file);
    if (direct) {
      return direct;
    }
    if (!file.id || !slackClient.apiCall) {
      return null;
    }
    const info = await slackClient.apiCall("files.info", {
      file: file.id
    });
    const raw = info.file as { url_private?: unknown; url_private_download?: unknown } | undefined;
    const fromInfo =
      (typeof raw?.url_private_download === "string" ? raw.url_private_download : "") ||
      (typeof raw?.url_private === "string" ? raw.url_private : "");
    return fromInfo || null;
  }

  async function prepareInboundSlackFiles(session: SessionRecord, event: HeroEventPayload): Promise<PreparedInboundSlackFile[]> {
    const files = Array.isArray(event.files) ? event.files : [];
    if (files.length === 0) {
      return [];
    }
    const artifactDir = inboundSlackArtifactDir(session);
    const prepared: PreparedInboundSlackFile[] = [];
    for (const [index, file] of files.entries()) {
      const name = fileDisplayName(file, index);
      const preparedFile: PreparedInboundSlackFile = {
        fileId: file.id?.trim() || null,
        name,
        mimetype: file.mimetype?.trim() || null,
        filetype: file.filetype?.trim() || null,
        localPath: null,
        downloadUrl: null,
        isImage: isImageSlackFile(file),
        error: null
      };
      try {
        const downloadUrl = await resolveInboundSlackFileDownloadUrl(file);
        preparedFile.downloadUrl = downloadUrl;
        if (preparedFile.isImage && downloadUrl) {
          await fs.mkdir(artifactDir, { recursive: true });
          const artifactName = `${eventTimestampSlug(event)}_${index + 1}_${sanitizeArtifactSegment(name, "attachment")}`;
          const artifactPath = path.join(artifactDir, artifactName);
          await fs.writeFile(artifactPath, await fetchSlackPrivateFile(downloadUrl));
          preparedFile.localPath = artifactPath;
        } else if (preparedFile.isImage && !downloadUrl) {
          preparedFile.error = "missing_download_url";
        }
      } catch (error) {
        preparedFile.error = error instanceof Error ? error.message : String(error);
      }
      prepared.push(preparedFile);
    }
    return prepared;
  }

  function buildInboundSlackAttachmentContext(preparedFiles: PreparedInboundSlackFile[]): string | null {
    if (preparedFiles.length === 0) {
      return null;
    }
    const lines = [
      "Slack attachments for this turn:",
      "- The user's Slack message included the following attachment metadata."
    ];
    preparedFiles.forEach((file, index) => {
      lines.push(
        [
          `- Attachment ${index + 1}:`,
          `name=\`${file.name}\``,
          ...(file.fileId ? [`slack_file_id=\`${file.fileId}\``] : []),
          ...(file.mimetype ? [`mimetype=\`${file.mimetype}\``] : []),
          ...(file.filetype ? [`filetype=\`${file.filetype}\``] : []),
          ...(file.localPath ? [`local_artifact_path=\`${file.localPath}\``] : []),
          ...(file.error ? [`ingest_error=\`${file.error}\``] : [])
        ].join(" ")
      );
    });
    if (preparedFiles.some((file) => file.isImage && file.localPath)) {
      lines.push("- If the user asks about an attached image, inspect the `local_artifact_path` image file before answering.");
    }
    return lines.join("\n");
  }

  async function recordInboundSlackAttachmentTrace(
    session: SessionRecord,
    event: HeroEventPayload,
    preparedFiles: PreparedInboundSlackFile[]
  ): Promise<void> {
    if (preparedFiles.length === 0) {
      return;
    }
    const body = [
      "Inbound Slack attachment trace:",
      `- event_ts: ${event.ts?.trim() || "unknown"}`,
      `- subtype: ${normalizeSlackMessageSubtype(event.subtype) || "none"}`,
      `- text: ${event.text?.trim() || "(no text)"}`,
      ...preparedFiles.map((file, index) =>
        [
          `- attachment_${index + 1}:`,
          `name=${file.name}`,
          `file_id=${file.fileId ?? "none"}`,
          `mimetype=${file.mimetype ?? "unknown"}`,
          `local_path=${file.localPath ?? "none"}`,
          `error=${file.error ?? "none"}`
        ].join(" ")
      )
    ].join("\n");
    await system.recordSystemNote(session.sessionId, "message.inbound_attachment_trace", body, {
      "hero.event": "message.inbound_attachment_trace",
      "hero.slack_event_ts": event.ts?.trim() || "",
      "hero.slack_event_subtype": normalizeSlackMessageSubtype(event.subtype) || "none",
      "hero.slack_attachment_count": String(preparedFiles.length),
      "hero.slack_attachment_ids": JSON.stringify(preparedFiles.map((file) => file.fileId).filter(Boolean))
    });
  }

  async function buildInboundSlackTurnInput(session: SessionRecord, event: HeroEventPayload): Promise<string> {
    const preparedFiles = await prepareInboundSlackFiles(session, event);
    await recordInboundSlackAttachmentTrace(session, event, preparedFiles);
    const text = event.text?.trim() || "";
    const attachmentContext = buildInboundSlackAttachmentContext(preparedFiles);
    const baseText = text || (preparedFiles.length > 0 ? "The user sent Slack attachments with no accompanying text." : "");
    if (!attachmentContext) {
      return baseText;
    }
    return baseText ? `${baseText}\n\n${attachmentContext}` : attachmentContext;
  }

  function getOrCreateActiveRun(sessionId: string): ActiveRunState {
    const existing = activeRuns.get(sessionId);
    if (existing) {
      return existing;
    }
    const created: ActiveRunState = {
      processing: false,
      turns: []
    };
    activeRuns.set(sessionId, created);
    return created;
  }

  function nextPendingTurn(run: ActiveRunState): TurnRunState | undefined {
    return [...run.turns].reverse().find((turn) => turn.status === "pending");
  }

  function latestTurn(run: ActiveRunState): TurnRunState | undefined {
    return run.turns.at(-1);
  }

  function serializeTurnState(turn: TurnRunState): SessionSlackReplyState {
    return {
      turnId: turn.turnId,
      replyNumber: turn.replyNumber,
      updateNumber: turn.updateNumber,
      actor: turn.actor,
      input: turn.input,
      autoRequestMissingReply: turn.autoRequestMissingReply,
      placeholderTs: turn.placeholderTs,
      dispatched: turn.dispatched,
      structuredReplyDeadlineAt: turn.structuredReplyDeadlineAt,
      status: turn.status,
      sawStructuredEvent: turn.sawStructuredEvent,
      finalReplyDelivered: turn.finalReplyDelivered,
      finalReplyText: turn.finalReplyText,
      finalReplyImages: [...turn.finalReplyImages],
      finalReplyVideos: [...turn.finalReplyVideos],
      lastProgressText: turn.lastProgressText,
      lastProgressPostedAt: turn.lastProgressPostedAt,
      progressHistory: [...turn.progressHistory],
      progressCount: turn.progressCount
    };
  }

  function restoreTurnState(state: SessionSlackReplyState): TurnRunState {
    return {
      turnId: state.turnId,
      replyNumber: state.replyNumber,
      updateNumber: state.updateNumber,
      actor: state.actor,
      input: state.input,
      autoRequestMissingReply: state.autoRequestMissingReply ?? false,
      placeholderTs: state.placeholderTs,
      dispatched: state.dispatched,
      structuredReplyDeadlineAt: state.structuredReplyDeadlineAt ?? null,
      status: state.status,
      sawStructuredEvent: state.sawStructuredEvent,
      finalReplyDelivered: state.finalReplyDelivered ?? false,
      finalReplyText: state.finalReplyText,
      finalReplyImages: [...(state.finalReplyImages ?? [])],
      finalReplyVideos: [...(state.finalReplyVideos ?? [])],
      lastProgressText: state.lastProgressText,
      lastProgressPostedAt: state.lastProgressPostedAt,
      progressHistory: [...state.progressHistory],
      progressCount: state.progressCount
    };
  }

  function isExpiredBlockedTurn(turn: Pick<TurnRunState, "status" | "structuredReplyDeadlineAt">): boolean {
    return turn.status === "blocked" && turn.structuredReplyDeadlineAt !== null && turn.structuredReplyDeadlineAt < now();
  }

  async function pruneExpiredReplyTurnState(sessionId: string): Promise<void> {
    const activeRun = activeRuns.get(sessionId);
    if (activeRun) {
      const nextTurns = activeRun.turns.filter((turn) => !isExpiredBlockedTurn(turn));
      if (nextTurns.length !== activeRun.turns.length) {
        activeRun.turns = nextTurns;
        if (activeRun.turns.length === 0) {
          activeRuns.delete(sessionId);
        }
        await persistLatestTurnState(sessionId);
      }
      return;
    }
    const session = system.store.getSession(sessionId);
    if (!session?.slackReplyState) {
      return;
    }
    const restored = restoreTurnState(session.slackReplyState);
    if (!isExpiredBlockedTurn(restored)) {
      return;
    }
    await persistTurnState(sessionId, null);
  }

  async function persistTurnState(sessionId: string, turn: TurnRunState | null): Promise<void> {
    try {
      system.sessionStatus(sessionId);
    } catch {
      return;
    }
    await system.store.updateSession(sessionId, {
      slackReplyState: turn ? serializeTurnState(turn) : null
    });
  }

  async function persistLatestTurnState(sessionId: string): Promise<void> {
    const latest = latestTurn(activeRuns.get(sessionId) ?? { processing: false, turns: [] });
    await persistTurnState(sessionId, latest ?? null);
  }

  async function clearSessionThreadState(sessionId: string): Promise<SessionRecord> {
    continueScheduleWarnings.delete(sessionId);
    const scheduledScan = scheduledPlaceholderScans.get(sessionId);
    if (scheduledScan) {
      timers.clearTimeout(scheduledScan);
      scheduledPlaceholderScans.delete(sessionId);
    }
    activeRuns.delete(sessionId);
    await persistTurnState(sessionId, null);
    return system.resetSessionView(sessionId);
  }

  async function resolveCodexPlaceholderAnswer(sessionForPrompt: SessionRecord, prompt: string): Promise<string | null> {
    if (!/@filename\b/i.test(prompt)) {
      return null;
    }
    let stdout = "";
    try {
      ({ stdout } = await execFile("git", ["diff", "--name-only"], {
        cwd: sessionForPrompt.cwd,
        env: process.env,
        maxBuffer: 1024 * 1024
      }));
    } catch {
      return null;
    }
    const changedFiles = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (changedFiles.length === 0) {
      return null;
    }
    const testFiles = changedFiles.filter((file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file));
    if (/\btests?\b/i.test(prompt)) {
      if (testFiles.includes("tmux-slack-hero/test/slackBridge.test.ts")) {
        return "tmux-slack-hero/test/slackBridge.test.ts";
      }
      if (testFiles.length >= 1) {
        return testFiles[0] ?? null;
      }
    }
    if (changedFiles.length === 1) {
      return changedFiles[0] ?? null;
    }
    return null;
  }

  async function scanForCodexPlaceholderPrompt(sessionId: string, inputHint: string): Promise<void> {
    let session: SessionRecord;
    try {
      session = system.sessionStatus(sessionId);
    } catch {
      return;
    }
    if (session.runtime !== "codex" || session.status === "closed" || session.status === "archived") {
      return;
    }
    const activeRun = activeRuns.get(sessionId);
    if (activeRun && activeRun.turns.some((turn) => turn.status === "pending")) {
      return;
    }
    let captured: StoredTranscriptChunk[];
    try {
      captured = await system.captureTranscript(sessionId);
    } catch {
      return;
    }
    if (captured.length === 0) {
      return;
    }
    const transcript = captured.map((chunk) => chunk.normalizedText).join("\n\n");
    const placeholderPrompt = detectCodexPlaceholderPrompt(transcript, inputHint || session.lastInputText);
    if (!placeholderPrompt) {
      return;
    }
    const autoAnswer = await resolveCodexPlaceholderAnswer(session, placeholderPrompt);
    if (!autoAnswer) {
      return;
    }
    await system.sendInput(sessionId, autoAnswer);
    await system.recordSystemNote(
      sessionId,
      "runtime.codex.placeholder_auto_answer",
      `Auto-answered Codex placeholder prompt after a final reply.\n\nprompt: ${placeholderPrompt}\nanswer: ${autoAnswer}`,
      {
        "hero.event": "runtime.codex.placeholder_auto_answer",
        "hero.codex_prompt": placeholderPrompt,
        "hero.codex_answer": autoAnswer
      }
    );
  }

  function scheduleCodexPlaceholderScan(sessionId: string, inputHint: string): void {
    const existing = scheduledPlaceholderScans.get(sessionId);
    if (existing) {
      timers.clearTimeout(existing);
    }
    const handle = timers.setTimeout(() => {
      scheduledPlaceholderScans.delete(sessionId);
      void scanForCodexPlaceholderPrompt(sessionId, inputHint);
    }, 250);
    scheduledPlaceholderScans.set(sessionId, handle);
  }

  function rescheduleCodexPlaceholderScanIfScheduled(sessionId: string, inputHint: string): void {
    if (!scheduledPlaceholderScans.has(sessionId)) {
      return;
    }
    scheduleCodexPlaceholderScan(sessionId, inputHint);
  }

  function clearMissingReplyRecovery(sessionId: string): void {
    const existing = scheduledMissingReplyRecoveries.get(sessionId);
    if (!existing) {
      return;
    }
    timers.clearTimeout(existing);
    scheduledMissingReplyRecoveries.delete(sessionId);
  }

  function scheduleMissingReplyRecovery(sessionId: string, actor: string, turnId: string): void {
    clearMissingReplyRecovery(sessionId);
    const handle = timers.setTimeout(() => {
      scheduledMissingReplyRecoveries.delete(sessionId);
      let refreshedSession: SessionRecord;
      try {
        refreshedSession = system.sessionStatus(sessionId);
      } catch {
        return;
      }
      if (refreshedSession.slackReplyState?.turnId !== turnId || refreshedSession.slackReplyState.status !== "blocked") {
        return;
      }
      void processThreadInput(refreshedSession, actor, REQUEST_REPLY_PROMPT, {
        awaitQueuedDrain: true,
        expectedBlockedTurnId: turnId
      });
    }, 60);
    scheduledMissingReplyRecoveries.set(sessionId, handle);
  }

  function launchQueuedTurnDrain(sessionId: string): void {
    void drainProviderQueuedTurns(sessionId).catch(async (error) => {
      const detail = error instanceof Error ? error.message : String(error);
      await handleSessionRuntimeFailure({
        sessionId,
        detail,
        requiresNewSetup: /tmux session missing/i.test(detail)
      });
    });
  }

  async function waitForQueuedTurnDrain(sessionId: string): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const run = activeRuns.get(sessionId);
      if (!run) {
        return;
      }
      if (!run.processing) {
        await drainProviderQueuedTurns(sessionId);
        const refreshed = activeRuns.get(sessionId);
        if (!refreshed || (!refreshed.processing && !refreshed.turns.some((turn) => turn.status === "pending"))) {
          return;
        }
      }
      await sleepFor(10);
    }
  }

  function replyPrefix(turn: Pick<TurnRunState, "replyNumber" | "updateNumber">): string {
    return `[Reply ${turn.replyNumber} | Update ${turn.updateNumber}]`;
  }

  function runtimeDisplayName(runtime: RuntimeId): string {
    if (runtime === "claude-code") {
      return "Claude Code";
    }
    if (runtime === "operator-shell") {
      return "Operator Shell";
    }
    return "Codex";
  }

  function runtimeAdapter(runtime: RuntimeId) {
    return system.runtimeRegistry.get(runtime);
  }

  function formatWorkingNotice(runtime: RuntimeId, turn: Pick<TurnRunState, "replyNumber" | "updateNumber">): string {
    return `${replyPrefix(turn)} _${runtimeDisplayName(runtime)} is working..._`;
  }

  function formatRuntimeWaitingNotice(runtime: RuntimeId): string {
    return `_${runtimeDisplayName(runtime)} is waiting for your input._`;
  }

  function formatNoSlackSafeReplyNotice(runtime: RuntimeId, turn: Pick<TurnRunState, "replyNumber" | "updateNumber">): string {
    return formatReplyText(turn, `_${runtimeDisplayName(runtime)} finished without a Slack-safe reply._`);
  }

  function formatReplyText(turn: Pick<TurnRunState, "replyNumber" | "updateNumber">, text: string): string {
    return `${replyPrefix(turn)} ${text}`.trim();
  }

  async function looksLikeProjectDir(cwd: string): Promise<boolean> {
    for (const marker of [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod"]) {
      try {
        await fs.access(path.join(cwd, marker));
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async function availableRepos(): Promise<Array<{ label: string; cwd: string }>> {
    const repos = new Map<string, { label: string; cwd: string }>();
    for (const [alias, root] of system.config.repoRoots.entries()) {
      const resolvedRoot = path.resolve(root);
      if (await looksLikeProjectDir(resolvedRoot)) {
        repos.set(resolvedRoot, {
          label: alias,
          cwd: resolvedRoot
        });
      }
      let entries: Array<{ isDirectory(): boolean; name: string }> = [];
      try {
        entries = await fs.readdir(resolvedRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }
      const candidateDirs = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => ({
          label: entry.name,
          cwd: path.join(resolvedRoot, entry.name)
        }))
        .sort((a, b) => a.label.localeCompare(b.label));
      const childDirs: Array<{ label: string; cwd: string }> = [];
      for (const candidate of candidateDirs) {
        if (await looksLikeProjectDir(candidate.cwd)) {
          childDirs.push(candidate);
        }
      }

      if (childDirs.length > 0) {
        for (const childDir of childDirs) {
          repos.set(childDir.cwd, childDir);
        }
      } else if (!repos.has(resolvedRoot)) {
        repos.set(resolvedRoot, {
          label: alias,
          cwd: resolvedRoot
        });
      }
    }
    return [...repos.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  function slackPlainText(value: string, maxLength = 75): string {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (!normalized) {
      return "Untitled";
    }
    return normalized.length > maxLength ? `${normalized.slice(0, Math.max(1, maxLength - 3))}...` : normalized;
  }

  function slackInputText(value: string, maxLength = 2_900): string {
    const normalized = value.replace(/\r\n?/g, "\n").trim();
    return normalized.length > maxLength ? normalized.slice(0, maxLength) : normalized;
  }

  function slackEphemeralText(value: string, maxLength = 3_200): string {
    const normalized = value.replace(/\r\n?/g, "\n").trim();
    if (!normalized) {
      return "No output.";
    }
    if (normalized.length <= maxLength) {
      return normalized;
    }
    return `${normalized.slice(0, Math.max(1, maxLength - 3))}...`;
  }

  function slackMrkdwnText(value: string, maxLength = 2_900): string {
    const normalized = value.replace(/\r\n?/g, "\n").trim();
    if (!normalized) {
      return "No output.";
    }
    if (normalized.length <= maxLength) {
      return normalized;
    }
    return `${normalized.slice(0, Math.max(1, maxLength - 3))}...`;
  }

  function normalizeReplyImages(images: RuntimeSlackImage[] | null | undefined): RuntimeSlackImage[] {
    return (images ?? []).filter((image) => image.path || image.url);
  }

  function normalizeReplyVideos(videos: RuntimeSlackVideo[] | null | undefined): RuntimeSlackVideo[] {
    return (videos ?? []).filter((video) => video.path || video.url);
  }

  const EMBEDDED_MEDIA_REFERENCE_PATTERN =
    /`([^`\n]+)`|(["'])([^"\n]+)\2|(?<![A-Za-z0-9._-])(\/[^\s"'`<>]+?\.[A-Za-z0-9]{2,5})(?![A-Za-z0-9._-])/g;
  const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
  const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".m4v"]);

  function mediaKindForPath(filePath: string): "image" | "video" | null {
    const extension = path.extname(filePath).toLowerCase();
    if (IMAGE_EXTENSIONS.has(extension)) {
      return "image";
    }
    if (VIDEO_EXTENSIONS.has(extension)) {
      return "video";
    }
    return null;
  }

  function normalizeAutoAttachedReplyText(
    text: string,
    imageCount: number,
    videoCount: number
  ): string {
    let cleaned = text
      .replace(/\s+/g, " ")
      .replace(/\s+([.,!?;:])/g, "$1")
      .trim();
    if (imageCount + videoCount === 0) {
      return cleaned;
    }
    cleaned = cleaned
      .replace(
        /I can['’]t attach (?:the |an? )?(?:image|video)(?: file)?(?: directly)?(?: here)?(?: through this Slack bridge)?[.!?,;:]*\s*(?:but\s*)?/i,
        ""
      )
      .replace(/the finished (?:image|video|file) is (?:here|at):?[.!?,;:]*\s*$/i, "")
      .replace(/\b(?:here|at):\s*$/i, "")
      .replace(/^[,;:\s]+|[,;:\s]+$/g, "")
      .trim();
    if (!cleaned || /I can['’]t attach/i.test(cleaned)) {
      return "";
    }
    return cleaned;
  }

  async function upgradeEmbeddedReplyMedia(args: {
    text: string;
    images: RuntimeSlackImage[] | null | undefined;
    videos: RuntimeSlackVideo[] | null | undefined;
  }): Promise<{
    text: string;
    images: RuntimeSlackImage[];
    videos: RuntimeSlackVideo[];
  }> {
    const images = normalizeReplyImages(args.images);
    const videos = normalizeReplyVideos(args.videos);
    const knownPaths = new Set(
      [...images, ...videos]
        .map((media) => media.path?.trim() ?? "")
        .filter(Boolean)
    );
    let cleanedText = args.text;

    for (const match of args.text.matchAll(EMBEDDED_MEDIA_REFERENCE_PATTERN)) {
      const candidate = (match[1] ?? match[3] ?? match[4] ?? "").trim();
      if (!candidate || !path.isAbsolute(candidate) || knownPaths.has(candidate)) {
        continue;
      }
      const kind = mediaKindForPath(candidate);
      if (!kind) {
        continue;
      }
      try {
        await fs.access(candidate);
      } catch {
        continue;
      }
      knownPaths.add(candidate);
      cleanedText = cleanedText.replace(match[0], "");
      const media = {
        path: candidate,
        url: null,
        title: path.basename(candidate),
        alt: path.basename(candidate)
      };
      if (kind === "image") {
        images.push(media);
      } else {
        videos.push(media);
      }
    }

    return {
      text: normalizeAutoAttachedReplyText(cleanedText, images.length, videos.length),
      images,
      videos
    };
  }

  function defaultReplyTextForMedia(
    images: RuntimeSlackImage[] | null | undefined,
    videos: RuntimeSlackVideo[] | null | undefined
  ): string {
    const imageCount = normalizeReplyImages(images).length;
    const videoCount = normalizeReplyVideos(videos).length;
    if (imageCount > 0 && videoCount > 0) {
      return "_Images and videos attached._";
    }
    if (videoCount > 0) {
      return videoCount === 1 ? "_Video attached._" : "_Videos attached._";
    }
    if (imageCount === 0) {
      return "";
    }
    return imageCount === 1 ? "_Image attached._" : "_Images attached._";
  }

  function auditReplyText(
    text: string,
    images: RuntimeSlackImage[] | null | undefined,
    videos: RuntimeSlackVideo[] | null | undefined
  ): string {
    const normalized = text.trim();
    if (normalized) {
      return normalized;
    }
    const imageCount = normalizeReplyImages(images).length;
    const videoCount = normalizeReplyVideos(videos).length;
    if (imageCount > 0 && videoCount > 0) {
      return "Images and videos attached.";
    }
    if (videoCount > 0) {
      return videoCount === 1 ? "Video attached." : "Videos attached.";
    }
    if (imageCount === 0) {
      return "";
    }
    return imageCount === 1 ? "Image attached." : "Images attached.";
  }

  function hasReplyContent(
    text: string,
    images: RuntimeSlackImage[] | null | undefined,
    videos: RuntimeSlackVideo[] | null | undefined
  ): boolean {
    return text.trim().length > 0 || normalizeReplyImages(images).length > 0 || normalizeReplyVideos(videos).length > 0;
  }

  function buildReplyBlocks(
    text: string,
    images: RuntimeSlackImage[] | null | undefined,
    videos: RuntimeSlackVideo[] | null | undefined
  ): Array<Record<string, unknown>> | undefined {
    const urlImages = normalizeReplyImages(images).filter((image) => Boolean(image.url));
    const urlVideos = normalizeReplyVideos(videos).filter((video) => Boolean(video.url));
    if (urlImages.length === 0 && urlVideos.length === 0) {
      return undefined;
    }
    const blocks: Array<Record<string, unknown>> = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: slackMrkdwnText(text)
        }
      }
    ];
    for (const image of urlImages) {
      blocks.push({
        type: "image",
        image_url: image.url,
        alt_text: image.alt,
        ...(image.title
          ? {
              title: {
                type: "plain_text",
                text: image.title
              }
            }
          : {})
      });
    }
    if (urlVideos.length > 0) {
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: slackMrkdwnText(urlVideos.map((video) => `Video: <${video.url}|${video.title ?? video.url}>`).join("\n"))
        }
      });
    }
    return blocks;
  }

  async function validateReplyMedia(
    images: RuntimeSlackImage[] | null | undefined,
    videos: RuntimeSlackVideo[] | null | undefined
  ): Promise<boolean> {
    for (const image of normalizeReplyImages(images)) {
      if (!image.path) {
        continue;
      }
      try {
        await fs.access(image.path);
      } catch {
        return false;
      }
    }
    for (const video of normalizeReplyVideos(videos)) {
      if (!video.path) {
        continue;
      }
      try {
        await fs.access(video.path);
      } catch {
        return false;
      }
    }
    return true;
  }

  function shouldIgnoreSlackUploadError(error: unknown): boolean {
    const slackError = error as {
      code?: string;
      data?: { error?: string };
      message?: string;
    };
    return (
      slackError?.data?.error === "missing_scope" ||
      slackError?.data?.error === "not_allowed_token_type" ||
      /missing_scope/i.test(slackError?.message ?? "")
    );
  }

  async function uploadReplyMedia(
    session: SessionRecord,
    images: RuntimeSlackImage[] | null | undefined,
    videos: RuntimeSlackVideo[] | null | undefined,
    rootTs?: string | null
  ): Promise<void> {
    const localMedia = [
      ...normalizeReplyImages(images).map((image) => ({ path: image.path, title: image.title })),
      ...normalizeReplyVideos(videos).map((video) => ({ path: video.path, title: video.title }))
    ].filter((media) => Boolean(media.path));
    if (localMedia.length === 0) {
      return;
    }
    if (!slackClient.files?.uploadV2) {
      throw new Error("Slack client does not support file uploads.");
    }
    for (const media of localMedia) {
      const filePath = media.path!;
      const file = await fs.readFile(filePath);
      try {
        await slackClient.files.uploadV2({
          channel_id: session.channelId,
          thread_ts: rootTs ?? undefined,
          filename: path.basename(filePath),
          title: media.title ?? path.basename(filePath),
          file
        });
      } catch (error) {
        if (shouldIgnoreSlackUploadError(error)) {
          return;
        }
        throw error;
      }
    }
  }

  function formatProgressUpdate(
    history: string[],
    totalCount: number,
    runtime: RuntimeId,
    turn?: Pick<TurnRunState, "replyNumber" | "updateNumber">
  ): string {
    const maxLength = Math.max(80, slackPolicy.progressMessageMaxChars);
    const prefix = turn ? `${replyPrefix(turn)} ` : "";
    const availableLength = Math.max(40, maxLength - prefix.length);
    const runtimeName = runtimeDisplayName(runtime);
    const normalized = history
      .map((entry) => entry.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (normalized.length === 0 || totalCount <= 0) {
      return slackEphemeralText(`${prefix}_${runtimeName} is working..._`, maxLength);
    }
    let visible = [...normalized];
    while (visible.length > 0) {
      const hiddenCount = totalCount - visible.length;
      const header =
        hiddenCount > 0
          ? `_${runtimeName} progress (${visible.length}/${totalCount} shown):_`
          : `_${runtimeName} progress (${totalCount}):_`;
      const body = visible.map((entry) => entry).join("\n");
      const candidate = [header, body].filter(Boolean).join("\n");
      if (candidate.length <= availableLength || visible.length === 1) {
        return slackEphemeralText(`${prefix}${candidate}`, maxLength);
      }
      visible.shift();
    }
    return slackEphemeralText(`${prefix}_${runtimeName} progress (${totalCount}):_\n${normalized.at(-1) ?? ""}`, maxLength);
  }

  function slackRepoOptions(repos: Array<{ label: string; cwd: string }>): Array<{
    text: { type: "plain_text"; text: string };
    description: { type: "plain_text"; text: string };
    value: string;
  }> {
    return repos.slice(0, 100).map((repo) => ({
      text: {
        type: "plain_text",
        text: slackPlainText(repo.label)
      },
      description: {
        type: "plain_text",
        text: slackPlainText(repo.cwd)
      },
      value: repo.cwd
    }));
  }

  function findDefaultRepoSelection(
    channelId: string,
    repos: Array<{ label: string; cwd: string }>
  ): { repo: { label: string; cwd: string }; subpath: string } | null {
    const sessions = system.store
      .listChannelSessions(channelId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const session of sessions) {
      const match = repos
        .filter((repo) => session.cwd === repo.cwd || session.cwd.startsWith(`${repo.cwd}${path.sep}`))
        .sort((a, b) => b.cwd.length - a.cwd.length)[0];
      if (!match) {
        continue;
      }
      const relative = path.relative(match.cwd, session.cwd);
      return {
        repo: match,
        subpath: relative && relative !== "." ? relative : ""
      };
    }
    return null;
  }

  function repoOptionsWithDefault(
    repos: Array<{ label: string; cwd: string }>,
    preferredRepo: { label: string; cwd: string } | null
  ): {
    options: Array<{
      text: { type: "plain_text"; text: string };
      description: { type: "plain_text"; text: string };
      value: string;
    }>;
    initialOption?: {
      text: { type: "plain_text"; text: string };
      description: { type: "plain_text"; text: string };
      value: string;
    };
  } {
    if (!preferredRepo) {
      return {
        options: slackRepoOptions(repos)
      };
    }
    const reordered = [preferredRepo, ...repos.filter((repo) => repo.cwd !== preferredRepo.cwd)];
    const options = slackRepoOptions(reordered);
    return {
      options,
      initialOption: options.find((option) => option.value === preferredRepo.cwd)
    };
  }

  async function buildRegisterRepoView(input: { teamId: string; channelId: string; actor: string }): Promise<Record<string, unknown>> {
    const repos = await availableRepos();
    const preferred = findDefaultRepoSelection(input.channelId, repos);
    const { options, initialOption } = repoOptionsWithDefault(repos, preferred?.repo ?? null);
    return {
      type: "modal",
      callback_id: "hero_register_repo",
      title: {
        type: "plain_text",
        text: "Choose Repo"
      },
      submit: {
        type: "plain_text",
        text: "Start"
      },
      close: {
        type: "plain_text",
        text: "Cancel"
      },
      private_metadata: JSON.stringify(input),
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "Which repo should this channel open? Each repo maps to a workspace path, and the selected runtime will start there."
          }
        },
        {
          type: "input",
          block_id: "repo",
          label: {
            type: "plain_text",
            text: "Repo"
          },
          element: {
            type: "static_select",
            action_id: "repo_select",
            placeholder: {
              type: "plain_text",
              text: "Choose a repo"
            },
            ...(initialOption ? { initial_option: initialOption } : {}),
            options
          }
        },
        {
          type: "input",
          block_id: "subpath",
          optional: true,
          label: {
            type: "plain_text",
            text: "Repo Subpath"
          },
          element: {
            type: "plain_text_input",
            action_id: "subpath_input",
            ...(preferred?.subpath ? { initial_value: preferred.subpath } : {}),
            placeholder: {
              type: "plain_text",
              text: "Optional relative path inside the selected repo"
            }
          }
        }
      ]
    };
  }

  function runtimeOptions(): Array<{ text: { type: string; text: string }; value: RuntimeId }> {
    return [
      { text: { type: "plain_text", text: "Codex" }, value: "codex" },
      { text: { type: "plain_text", text: "Claude Code" }, value: "claude-code" },
      { text: { type: "plain_text", text: "Operator Shell" }, value: "operator-shell" }
    ];
  }

  function sandboxOptions(): Array<{ text: { type: string; text: string }; value: SandboxProfileId }> {
    return [
      { text: { type: "plain_text", text: "Operator (full access)" }, value: "operator" },
      { text: { type: "plain_text", text: "Repo Write + Shell" }, value: "repo_write_with_shell" },
      { text: { type: "plain_text", text: "Repo Write" }, value: "repo_write" },
      { text: { type: "plain_text", text: "Read Only" }, value: "read_only" }
    ];
  }

  function taskHomeOptions(): Array<{ text: { type: string; text: string }; value: TaskHomeKind }> {
    return [
      { text: { type: "plain_text", text: "Canvas" }, value: "canvas" },
      { text: { type: "plain_text", text: "None" }, value: "none" }
    ];
  }

  function encodeCanvasOptionValue(input: { canvasId: string; label: string }): string {
    return JSON.stringify(input);
  }

  function decodeCanvasOptionValue(value: string): { canvasId: string; label: string } | null {
    try {
      const parsed = JSON.parse(value) as { canvasId?: unknown; label?: unknown };
      if (typeof parsed.canvasId !== "string" || !parsed.canvasId.trim() || typeof parsed.label !== "string" || !parsed.label.trim()) {
        return null;
      }
      return {
        canvasId: parsed.canvasId.trim(),
        label: parsed.label.trim()
      };
    } catch {
      return null;
    }
  }

  async function taskCanvasOptions(channelId: string, client: SlackWebClientLike): Promise<
    Array<{
      text: { type: "plain_text"; text: string };
      value: string;
    }>
  > {
    if (!client.apiCall) {
      return [];
    }
    const canvases = await listSlackChannelCanvases({ channelId } as Pick<SessionRecord, "channelId">, {
      apiCall: client.apiCall.bind(client)
    });
    return canvases.slice(0, 100).map((canvas) => ({
      text: {
        type: "plain_text",
        text: slackPlainText(canvas.label)
      },
      value: encodeCanvasOptionValue(canvas)
    }));
  }

  async function resolveTaskHomeConfigForCwd(
    cwd: string,
    taskConfig: SessionRecord["taskConfig"]
  ): Promise<SessionRecord["taskConfig"]> {
    if (taskConfig.homeKind !== "canvas") {
      return taskConfig;
    }
    const requestedLabel = normalizeTaskHomeLabel(taskConfig.homeLabel);
    return {
      ...taskConfig,
      homeLabel: requestedLabel
    };
  }

  async function provisionTaskBoard(args: {
    command: HeroCommandPayload;
    client: SlackWebClientLike;
    taskConfig: SessionRecord["taskConfig"];
    existingCanvasValue?: string;
    newCanvasLabel?: string;
  }): Promise<{
    taskConfig: SessionRecord["taskConfig"];
    taskSource: SessionTaskSource | null;
    slackCanvas: SessionSlackCanvasState | null;
    warning?: string | null;
  }> {
    const taskConfig = await resolveTaskHomeConfigForCwd("", args.taskConfig);
    return provisionTaskBoardForSession({
      command: args.command,
      client: args.client.apiCall
        ? {
            apiCall: args.client.apiCall.bind(args.client)
          }
        : null,
      taskConfig,
      selectedExistingCanvas: decodeCanvasOptionValue(args.existingCanvasValue ?? ""),
      newCanvasLabel: args.newCanvasLabel
    });
  }

  async function buildHeroControlView(input: {
    teamId: string;
    channelId: string;
    actor: string;
  }): Promise<Record<string, unknown>> {
    const repos = await availableRepos();
    const preferred = findDefaultRepoSelection(input.channelId, repos);
    const { options: repoOptions, initialOption: initialRepoOption } = repoOptionsWithDefault(repos, preferred?.repo ?? null);
    const initialCanvasRepo =
      preferred?.repo ??
      repos.find((repo) => repo.cwd === initialRepoOption?.value) ??
      repos[0] ??
      null;
    const preferredCanvasOptions = initialCanvasRepo ? await taskCanvasOptions(input.channelId, slackClient) : [];
    const preferredCanvasLabel =
      system.store
        .listChannelSessions(input.channelId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .find((session) => session.taskConfig.homeKind === "canvas")?.taskConfig.homeLabel ?? null;
    const initialCanvasOption =
      preferredCanvasOptions.find((option) => decodeCanvasOptionValue(option.value)?.label === preferredCanvasLabel) ?? preferredCanvasOptions[0];
    return {
      type: "modal",
      callback_id: "hero_control_center",
      title: {
        type: "plain_text",
        text: "Register Hero"
      },
      submit: {
        type: "plain_text",
        text: "Register"
      },
      close: {
        type: "plain_text",
        text: "Cancel"
      },
      private_metadata: JSON.stringify(input),
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "Set up a tmux-backed Hero session for this channel. Choose the repo, runtime, and sandbox level you want the session to start with."
          }
        },
        ...(repos.length > repoOptions.length
          ? [
              {
                type: "context",
                elements: [
                  {
                    type: "mrkdwn",
                    text: `Showing the first ${repoOptions.length} repo options. Narrow the allowed repo roots if you need a smaller picker.`
                  }
                ]
              }
            ]
          : []),
        {
          type: "input",
          block_id: "repo",
          optional: true,
          label: {
            type: "plain_text",
            text: "Repo"
          },
          element: {
            type: "static_select",
            action_id: "repo_select",
            placeholder: {
              type: "plain_text",
              text: "Choose a repo"
            },
            ...(initialRepoOption ? { initial_option: initialRepoOption } : {}),
            options: repoOptions
          }
        },
        {
          type: "input",
          block_id: "subpath",
          optional: true,
          label: {
            type: "plain_text",
            text: "Repo Subpath"
          },
          element: {
            type: "plain_text_input",
            action_id: "subpath_input",
            ...(preferred?.subpath ? { initial_value: preferred.subpath } : {}),
            placeholder: {
              type: "plain_text",
              text: "Optional relative path inside the selected repo"
            }
          }
        },
        {
          type: "input",
          block_id: "runtime",
          optional: true,
          label: {
            type: "plain_text",
            text: "Runtime"
          },
          element: {
            type: "static_select",
            action_id: "runtime_select",
            initial_option: runtimeOptions()[0],
            options: runtimeOptions()
          }
        },
        {
          type: "input",
          block_id: "sandbox",
          optional: true,
          label: {
            type: "plain_text",
            text: "Sandbox"
          },
          element: {
            type: "static_select",
            action_id: "sandbox_select",
            initial_option: sandboxOptions()[0],
            options: sandboxOptions()
          }
        },
        {
          type: "input",
          block_id: "task_home",
          optional: true,
          label: {
            type: "plain_text",
            text: "Task Home"
          },
          element: {
            type: "static_select",
            action_id: "task_home_select",
            initial_option: taskHomeOptions()[0],
            options: taskHomeOptions()
          }
        },
        {
          type: "input",
          block_id: "task_canvas_existing",
          optional: true,
          label: {
            type: "plain_text",
            text: "Existing Canvas"
          },
          element: {
            type: "static_select",
            action_id: "task_canvas_existing_select",
            placeholder: {
              type: "plain_text",
              text: preferredCanvasOptions.length > 0 ? "Reuse an existing canvas" : "No existing canvases found"
            },
            ...(initialCanvasOption ? { initial_option: initialCanvasOption } : {}),
            options:
              preferredCanvasOptions.length > 0
                ? preferredCanvasOptions
                : [
                    {
                      text: {
                        type: "plain_text",
                        text: "No existing canvases found"
                      },
                      value: "__none__"
                    }
                  ]
          }
        },
        {
          type: "input",
          block_id: "task_canvas",
          optional: true,
          label: {
            type: "plain_text",
            text: "New Canvas Name"
          },
          element: {
            type: "plain_text_input",
            action_id: "task_canvas_input",
            initial_value: preferredCanvasOptions.length > 0 ? "" : "Hero Tasks",
            placeholder: {
              type: "plain_text",
              text: preferredCanvasOptions.length > 0 ? "Optional. Leave blank to reuse the selected canvas." : "Create a new repo task canvas label"
            }
          }
        }
      ]
    };
  }

  async function buildContinueLoopView(input: {
    sessionId: string;
    actor: string;
  }): Promise<Record<string, unknown>> {
    const session = system.sessionStatus(input.sessionId);
    const activeLoop = session.continueLoop;
    const prompts = (await inputGetContinuePrompts()).slice(0, 100);
    const initialPrompt = slackInputText(activeLoop?.message ?? prompts[0]?.text ?? "");
    const intervalMinutes = activeLoop ? Math.max(1, Math.round(activeLoop.intervalMs / 60_000)) : 20;
    const introText = activeLoop
      ? [
          "An active continue loop already exists for this session.",
          `Current status: ${activeLoop.remainingRuns} remaining run(s), ${activeLoop.completedRuns} completed run(s), every ${intervalMinutes} minute(s), next run at ${activeLoop.nextRunAt}.`,
          "Submit below only if you want to replace that schedule.",
          "For lightweight management, use `/hero continue --inspect`, `/hero continue --extend-hours N`, `/hero continue --shorten-hours N`, or `/hero continue --cancel`."
        ].join("\n")
      : "Queue a continue loop for this session. Leave the prompt as-is to reuse the last saved wording, or pick a saved prompt below.";
    return {
      type: "modal",
      callback_id: "hero_continue_loop",
      title: {
        type: "plain_text",
        text: "Continue Loop"
      },
      submit: {
        type: "plain_text",
        text: activeLoop ? "Replace" : "Queue"
      },
      close: {
        type: "plain_text",
        text: "Cancel"
      },
      private_metadata: JSON.stringify(input),
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: introText
          }
        },
        ...(prompts.length > 0
          ? [
              {
                type: "input",
                block_id: "saved_prompt",
                optional: true,
                label: {
                  type: "plain_text",
                  text: "Saved Prompt"
                },
                element: {
                  type: "static_select",
                  action_id: "saved_prompt_select",
                  placeholder: {
                    type: "plain_text",
                    text: "Choose a saved prompt"
                  },
                  options: prompts.map((prompt) => ({
                    text: {
                      type: "plain_text",
                      text: slackPlainText(prompt.text)
                    },
                    value: prompt.id
                  }))
                }
              }
            ]
          : []),
        {
          type: "input",
          block_id: "prompt",
          label: {
            type: "plain_text",
            text: "Prompt"
          },
          element: {
            type: "plain_text_input",
            action_id: "prompt_input",
            multiline: true,
            initial_value: initialPrompt,
            placeholder: {
              type: "plain_text",
              text: "Prompt to send on each continue run"
            }
          }
        },
        {
          type: "input",
          block_id: "hours",
          label: {
            type: "plain_text",
            text: "Hours"
          },
          element: {
            type: "plain_text_input",
            action_id: "hours_input",
            initial_value: "2",
            placeholder: {
              type: "plain_text",
              text: "2"
            }
          }
        },
        {
          type: "input",
          block_id: "interval_minutes",
          label: {
            type: "plain_text",
            text: "Interval Minutes"
          },
          element: {
            type: "plain_text_input",
            action_id: "interval_minutes_input",
            initial_value: String(intervalMinutes),
            placeholder: {
              type: "plain_text",
              text: "20"
            }
          }
        }
      ]
    };
  }

  async function inputGetContinuePrompts(): Promise<ContinuePromptRecord[]> {
    return input.getContinuePrompts ? input.getContinuePrompts() : [];
  }

  async function openSlackView(
    client: SlackWebClientLike,
    triggerId: string,
    view: Record<string, unknown>,
    fallbackMessage: string
  ): Promise<string | null> {
    try {
      await client.views?.open({
        trigger_id: triggerId,
        view
      });
      return null;
    } catch (error) {
      const detail = (error as Error).message?.trim() || "Slack could not open the modal.";
      return `${fallbackMessage}\n${detail}`;
    }
  }

  async function joinChannelIfSupported(client: SlackWebClientLike, channelId: string): Promise<void> {
    try {
      await client.conversations?.join({ channel: channelId });
    } catch (error) {
      const code =
        typeof error === "object" && error && "data" in error
          ? String(((error as { data?: { error?: unknown } }).data?.error ?? ""))
          : "";
      if (code === "method_not_supported_for_channel_type" || code === "already_in_channel") {
        return;
      }
      throw error;
    }
  }

  function resolveRepoCwd(selectedRepoPath: string, subpathRaw: string): { label: string; cwd: string } {
    let baseCwd = "";
    try {
      baseCwd = system.sandbox.validateRepo(selectedRepoPath.trim());
    } catch {
      throw new Error("Unknown repo selection.");
    }
    return resolveRepoSelection(baseCwd, subpathRaw);
  }

  async function assertUsableRepo(cwd: string): Promise<void> {
    const stat = await fs.stat(cwd);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${cwd}`);
    }
  }

  function formatMaybeIso(value: string | null | undefined): string {
    return value && value.trim() ? value : "none";
  }

  function buildSessionDoctorReport(session: SessionRecord): string {
    const execution = system.executionRef(session);
    const continueLoop = session.continueLoop;
    return [
      `session_id: ${session.sessionId}`,
      `thread_ts: ${session.threadTs}`,
      `status: ${session.status}`,
      `runtime: ${session.runtime}`,
      `cwd: ${session.cwd}`,
      `sandbox: ${session.sandboxProfile}`,
      `execution_url: ${execution.executionUrl}`,
      `execution_target: ${execution.executionTarget}`,
      `last_error: ${session.lastError ?? "none"}`,
      `fresh_setup_required: ${session.runtimeCrashNotifiedAt ? "yes" : "no"}`,
      `continue_loop: ${continueLoop ? "active" : "inactive"}`,
      continueLoop ? `continue_message: ${continueLoop.message}` : "continue_message: none",
      continueLoop ? `continue_remaining_runs: ${continueLoop.remainingRuns}` : "continue_remaining_runs: 0",
      continueLoop ? `continue_completed_runs: ${continueLoop.completedRuns}` : "continue_completed_runs: 0",
      continueLoop ? `continue_total_runs: ${continueLoop.totalRuns}` : "continue_total_runs: 0",
      continueLoop ? `continue_next_run_at: ${continueLoop.nextRunAt}` : "continue_next_run_at: none",
      continueLoop ? `continue_started_at: ${continueLoop.startedAt}` : "continue_started_at: none",
      `heartbeat_last_input_at: ${formatMaybeIso(session.heartbeat.lastInputAt)}`,
      `heartbeat_last_output_at: ${formatMaybeIso(session.heartbeat.lastOutputAt)}`,
      `heartbeat_last_slack_post_at: ${formatMaybeIso(session.heartbeat.lastSlackPostAt)}`,
      `heartbeat_last_tmux_seen_at: ${formatMaybeIso(session.heartbeat.lastTmuxSeenAt)}`,
      `heartbeat_last_process_seen_at: ${formatMaybeIso(session.heartbeat.lastProcessSeenAt)}`,
      `heartbeat_fail_count: ${session.heartbeat.heartbeatFailCount}`
    ].join("\n");
  }

  function clearScheduledContinue(sessionId: string): boolean {
    const scheduled = scheduledContinue.get(sessionId);
    if (!scheduled) {
      return false;
    }
    timers.clearTimeout(scheduled.handle);
    scheduledContinue.delete(sessionId);
    return true;
  }

  async function persistContinueLoop(sessionId: string, continueLoop: ContinueLoopState | null): Promise<void> {
    await system.store.updateSession(sessionId, { continueLoop });
  }

  async function postSessionThreadNotice(session: SessionRecord, text: string): Promise<void> {
    const messageText = slackEphemeralText(text);
    try {
      await slackClient.chat.postMessage({
        channel: session.channelId,
        thread_ts: session.threadTs,
        text: messageText
      });
    } catch (error) {
      if (slackApiErrorCode(error) === "invalid_thread_ts") {
        try {
          await slackClient.chat.postMessage({
            channel: session.channelId,
            text: messageText
          });
          return;
        } catch (fallbackError) {
          await system.recordSystemNote(
            session.sessionId,
            "slack.session_thread_notice_post_failed",
            (fallbackError as Error).message,
            {
              "hero.event": "slack.session_thread_notice_post_failed"
            }
          );
          return;
        }
      }
      await system.recordSystemNote(
        session.sessionId,
        "slack.session_thread_notice_post_failed",
        (error as Error).message,
        {
          "hero.event": "slack.session_thread_notice_post_failed"
        }
      );
    }
  }

  async function syncContinueLoopScheduleState(
    session: SessionRecord,
    loop: ContinueLoopState,
    status: "active" | "completed" | "cancelled",
    notes: string,
    options: { notifyWarning?: boolean } = {}
  ): Promise<string | null> {
    let result;
    try {
      result = await syncContinueLoopScheduleCanvas({
        session,
        loop,
        status,
        notes,
        client: canvasSyncClient(slackClient)
      });
    } catch (error) {
      const warning = buildScheduleWarningMessage(`Schedule canvas sync failed: ${(error as Error).message}`);
      await system.recordSystemNote(session.sessionId, "schedule.canvas_sync_failed", (error as Error).message, {
        "hero.event": "schedule.canvas_sync_failed"
      });
      if (options.notifyWarning) {
        const previousWarning = continueScheduleWarnings.get(session.sessionId);
        if (previousWarning !== warning) {
          continueScheduleWarnings.set(session.sessionId, warning);
          await postSessionThreadNotice(session, warning);
        }
      }
      return warning;
    }
    const warning = result.warning ? buildScheduleWarningMessage(result.warning) : null;
    if (!warning) {
      continueScheduleWarnings.delete(session.sessionId);
      return null;
    }
    if (options.notifyWarning) {
      const previousWarning = continueScheduleWarnings.get(session.sessionId);
      if (previousWarning !== warning) {
        continueScheduleWarnings.set(session.sessionId, warning);
        await postSessionThreadNotice(session, warning);
      }
    }
    return warning;
  }

  function buildContinueLoopSummaryPrompt(loop: ContinueLoopState, endedAt: string): string {
    const intervalMinutes = Math.max(1, Math.round(loop.intervalMs / 60_000));
    return [
      "The scheduled continue loop has ended.",
      "Send the Slack final reply now.",
      "Explicitly say that the continue loop has ended.",
      `Include concise stats: total runs ${loop.totalRuns}, completed runs ${loop.completedRuns}, interval minutes ${intervalMinutes}, started at ${loop.startedAt}, ended at ${endedAt}.`,
      "Then summarize the concrete end result of the loop: what changed, what was decided, what was tested, and the ultimate outcome.",
      "Keep it concise, high-signal, and Slack-ready."
    ].join(" ");
  }

  function formatContinueLoopStatus(session: SessionRecord, loop: ContinueLoopState): string {
    const intervalMinutes = Math.max(1, Math.round(loop.intervalMs / 60_000));
    return [
      `Continue loop is active for ${session.sessionId}.`,
      `message: ${loop.message}`,
      `remaining runs: ${loop.remainingRuns}`,
      `completed runs: ${loop.completedRuns}`,
      `total runs: ${loop.totalRuns}`,
      `interval minutes: ${intervalMinutes}`,
      `next run at: ${loop.nextRunAt}`,
      `started at: ${loop.startedAt}`
    ].join("\n");
  }

  function computeContinueLoopDeltaRuns(hours: number, intervalMs: number): number {
    const deltaRuns = Math.floor((hours * 60 * 60 * 1_000) / intervalMs);
    if (deltaRuns <= 0) {
      const intervalMinutes = Math.max(1, Math.round(intervalMs / 60_000));
      throw new Error(`Requested change is smaller than one scheduled run at ${intervalMinutes} minute intervals.`);
    }
    return deltaRuns;
  }

  function computeContinueLoopRetryDelayMs(intervalMs: number): number {
    return Math.max(5_000, Math.min(intervalMs, 60_000));
  }

  async function requestContinueLoopSummary(sessionId: string, actor: string, loop: ContinueLoopState, endedAt: string): Promise<void> {
    let session: SessionRecord;
    try {
      session = system.sessionStatus(sessionId);
    } catch {
      return;
    }
    await processThreadInput(session, actor, buildContinueLoopSummaryPrompt(loop, endedAt), { awaitQueuedDrain: true });
  }

  function parseContinueLoopSummaryStats(input: string | null | undefined): {
    totalRuns: number;
    completedRuns: number;
    intervalMinutes: number;
    startedAt: string;
    endedAt: string;
  } | null {
    if (!input || !/scheduled continue loop has ended/i.test(input)) {
      return null;
    }
    const match = input.match(/Include concise stats:\s*total runs\s+(\d+),\s*completed runs\s+(\d+),\s*interval minutes\s+(\d+),\s*started at\s+([^,]+),\s*ended at\s+(.+?)(?:\.\s*(?:Then summarize|Keep it concise|$))/i);
    if (!match) {
      return null;
    }
    return {
      totalRuns: Number.parseInt(match[1] ?? "", 10),
      completedRuns: Number.parseInt(match[2] ?? "", 10),
      intervalMinutes: Number.parseInt(match[3] ?? "", 10),
      startedAt: (match[4] ?? "").trim(),
      endedAt: (match[5] ?? "").trim()
    };
  }

  function scheduleContinueLoop(session: SessionRecord, loop: ContinueLoopState): void {
    clearScheduledContinue(session.sessionId);
    if (loop.remainingRuns <= 0) {
      void persistContinueLoop(session.sessionId, null);
      return;
    }
    const delayMs = Math.max(0, new Date(loop.nextRunAt).getTime() - now());
    const handle = timers.setTimeout(() => {
      const scheduled = scheduledContinue.get(session.sessionId);
      if (!scheduled) {
        return;
      }
      const latestSession = system.sessionStatus(session.sessionId);
      void processThreadInput(latestSession, scheduled.state.actor, scheduled.state.message, { awaitQueuedDrain: true })
        .then(() => {
          const current = scheduledContinue.get(session.sessionId);
          if (!current) {
            return;
          }
          const nextRemainingRuns = current.state.remainingRuns - 1;
          const nextCompletedRuns = current.state.completedRuns + 1;
          if (nextRemainingRuns <= 0) {
            scheduledContinue.delete(session.sessionId);
            const completedLoop: ContinueLoopState = {
              ...current.state,
              remainingRuns: 0,
              completedRuns: nextCompletedRuns
            };
            const endedAt = new Date(now()).toISOString();
            void syncContinueLoopScheduleState(
              latestSession,
              completedLoop,
              "completed",
              "Completed automatically after the final scheduled run.",
              { notifyWarning: true }
            );
            void persistContinueLoop(session.sessionId, null).then(() =>
              requestContinueLoopSummary(session.sessionId, current.state.actor, completedLoop, endedAt)
            );
            return;
          }
          const nextLoop: ContinueLoopState = {
            ...current.state,
            remainingRuns: nextRemainingRuns,
            completedRuns: nextCompletedRuns,
            nextRunAt: new Date(now() + current.state.intervalMs).toISOString()
          };
          void persistContinueLoop(session.sessionId, nextLoop)
            .then(() =>
              syncContinueLoopScheduleState(
                system.sessionStatus(session.sessionId),
                nextLoop,
                "active",
                "Scheduled follow-up is still active.",
                { notifyWarning: true }
              )
            )
            .then(() => {
              const refreshedSession = system.sessionStatus(session.sessionId);
              scheduleContinueLoop(refreshedSession, nextLoop);
            });
        })
        .catch((error) => {
          const detail = error instanceof Error ? error.message : String(error);
          const retryDelayMs = computeContinueLoopRetryDelayMs(scheduled.state.intervalMs);
          const retryLoop: ContinueLoopState = {
            ...scheduled.state,
            nextRunAt: new Date(now() + retryDelayMs).toISOString()
          };
          void system.store
            .updateSession(session.sessionId, {
              status: "degraded",
              lastError: detail
            })
            .then(() =>
              persistContinueLoop(session.sessionId, retryLoop).then(() =>
                syncContinueLoopScheduleState(
                  system.sessionStatus(session.sessionId),
                  retryLoop,
                  "active",
                  `Waiting to retry after a failed scheduled dispatch: ${detail}`,
                  { notifyWarning: true }
                )
              )
            )
            .then(async () => {
              await handleSessionRuntimeFailure({
                sessionId: session.sessionId,
                detail,
                requiresNewSetup: /tmux session missing/i.test(detail)
              });
              const refreshedSession = system.sessionStatus(session.sessionId);
              scheduleContinueLoop(refreshedSession, retryLoop);
            });
        });
    }, delayMs);
    scheduledContinue.set(session.sessionId, {
      handle,
      state: loop
    });
  }

  async function handleContinueRequest(args: ContinueRequestInput): Promise<{ text: string }> {
    const session = system.sessionStatus(args.sessionId);
    if (args.cancel) {
      const cleared = clearScheduledContinue(session.sessionId);
      await persistContinueLoop(session.sessionId, null);
      const warning =
        session.continueLoop
          ? await syncContinueLoopScheduleState(session, session.continueLoop, "cancelled", "Cancelled before the scheduled loop finished.")
          : null;
      return {
        text: [cleared ? `Cancelled scheduled continue loop for ${session.sessionId}.` : "No scheduled continue loop was active.", warning]
          .filter(Boolean)
          .join("\n")
      };
    }
    if (args.inspect) {
      return {
        text: session.continueLoop ? formatContinueLoopStatus(session, session.continueLoop) : "No scheduled continue loop is active."
      };
    }
    if (args.extendHours !== null && args.extendHours !== undefined) {
      if (!session.continueLoop) {
        return {
          text: "No scheduled continue loop is active."
        };
      }
      const deltaRuns = computeContinueLoopDeltaRuns(args.extendHours, session.continueLoop.intervalMs);
      const nextLoop: ContinueLoopState = {
        ...session.continueLoop,
        message: args.message.trim() && args.message.trim() !== "continue" ? args.message.trim() : session.continueLoop.message,
        remainingRuns: session.continueLoop.remainingRuns + deltaRuns,
        totalRuns: session.continueLoop.totalRuns + deltaRuns
      };
      await persistContinueLoop(session.sessionId, nextLoop);
      const updatedSession = system.sessionStatus(session.sessionId);
      const warning = await syncContinueLoopScheduleState(
        updatedSession,
        nextLoop,
        "active",
        `Extended by ${args.extendHours} hour(s).`,
        { notifyWarning: true }
      );
      scheduleContinueLoop(updatedSession, nextLoop);
      return {
        text: [`Extended the scheduled continue loop by ${args.extendHours} hour(s).`, formatContinueLoopStatus(updatedSession, nextLoop), warning]
          .filter(Boolean)
          .join("\n")
      };
    }
    if (args.shortenHours !== null && args.shortenHours !== undefined) {
      if (!session.continueLoop) {
        return {
          text: "No scheduled continue loop is active."
        };
      }
      const deltaRuns = computeContinueLoopDeltaRuns(args.shortenHours, session.continueLoop.intervalMs);
      const nextRemainingRuns = Math.max(0, session.continueLoop.remainingRuns - deltaRuns);
      if (nextRemainingRuns <= 0) {
        clearScheduledContinue(session.sessionId);
        await persistContinueLoop(session.sessionId, null);
        const warning = await syncContinueLoopScheduleState(
          session,
          session.continueLoop,
          "cancelled",
          `Shortened by ${args.shortenHours} hour(s), leaving no scheduled runs.`,
          { notifyWarning: true }
        );
        return {
          text: [`Shortened the scheduled continue loop by ${args.shortenHours} hour(s) and cancelled the remaining schedule.`, warning]
            .filter(Boolean)
            .join("\n")
        };
      }
      const nextLoop: ContinueLoopState = {
        ...session.continueLoop,
        message: args.message.trim() && args.message.trim() !== "continue" ? args.message.trim() : session.continueLoop.message,
        remainingRuns: nextRemainingRuns,
        totalRuns: session.continueLoop.completedRuns + nextRemainingRuns
      };
      await persistContinueLoop(session.sessionId, nextLoop);
      const updatedSession = system.sessionStatus(session.sessionId);
      const warning = await syncContinueLoopScheduleState(
        updatedSession,
        nextLoop,
        "active",
        `Shortened by ${args.shortenHours} hour(s).`,
        { notifyWarning: true }
      );
      scheduleContinueLoop(updatedSession, nextLoop);
      return {
        text: [`Shortened the scheduled continue loop by ${args.shortenHours} hour(s).`, formatContinueLoopStatus(updatedSession, nextLoop), warning]
          .filter(Boolean)
          .join("\n")
      };
    }

    const continueMessage = args.message.trim() || "continue";
    await processThreadInput(session, args.actor, continueMessage, {
      awaitQueuedDrain: args.awaitQueuedDrain ?? false
    });

    if (args.hours !== null && args.hours !== undefined && args.intervalMinutes !== null && args.intervalMinutes !== undefined) {
      const intervalMs = args.intervalMinutes * 60_000;
      const remainingRuns = Math.floor((args.hours * 60 * 60 * 1_000) / intervalMs);
      const continueLoop: ContinueLoopState | null =
        remainingRuns > 0
          ? {
              actor: args.actor,
              message: continueMessage,
              intervalMs,
              remainingRuns,
              nextRunAt: new Date(now() + intervalMs).toISOString(),
              startedAt: new Date(now()).toISOString(),
              totalRuns: remainingRuns + 1,
              completedRuns: 1
            }
          : null;
      await persistContinueLoop(session.sessionId, continueLoop);
      if (continueLoop) {
        const warning = await syncContinueLoopScheduleState(
          system.sessionStatus(session.sessionId),
          continueLoop,
          "active",
          `Prompt: ${continueMessage}`
        );
        scheduleContinueLoop(system.sessionStatus(session.sessionId), continueLoop);
        if (session.runtime === "codex") {
          rescheduleCodexPlaceholderScanIfScheduled(session.sessionId, continueMessage);
        }
        return {
          text: [
            `Queued \`${continueMessage}\` now and scheduled follow-ups for ${args.hours} hour(s) every ${args.intervalMinutes} minute(s) in session ${session.sessionId}.`,
            warning
          ]
            .filter(Boolean)
            .join("\n")
        };
      }
      return {
        text: `Queued \`${continueMessage}\` now and scheduled follow-ups for ${args.hours} hour(s) every ${args.intervalMinutes} minute(s) in session ${session.sessionId}.`
      };
    }

    return {
      text: [
        `Queued \`${continueMessage}\` for ${session.runtime} in session ${session.sessionId}.`,
        session.continueLoop ? "The existing scheduled continue loop is still active." : null
      ]
        .filter(Boolean)
        .join("\n")
    };
  }

  for (const session of system.store.listSessions()) {
    if (session.slackReplyState && session.status !== "closed" && session.status !== "archived") {
      const restoredTurn = restoreTurnState(session.slackReplyState);
      if (isExpiredBlockedTurn(restoredTurn)) {
        void persistTurnState(session.sessionId, null);
      } else {
        activeRuns.set(session.sessionId, {
          processing: false,
          turns: [restoredTurn]
        });
      }
    }
    if (!session.continueLoop) {
      continue;
    }
    if (session.status === "closed" || session.status === "archived") {
      void persistContinueLoop(session.sessionId, null);
      continue;
    }
    void syncContinueLoopScheduleState(
      session,
      session.continueLoop,
      "active",
      "Restored after app restart.",
      { notifyWarning: true }
    );
    scheduleContinueLoop(session, session.continueLoop);
  }

  for (const session of system.store.listSessions()) {
    const run = activeRuns.get(session.sessionId);
    if (run && run.turns.some((turn) => turn.status === "pending")) {
      void drainProviderQueuedTurns(session.sessionId);
    }
  }

  function chunkSlackMessage(text: string, maxLength = 3900): string[] {
    const normalized = text.trim();
    if (!normalized) {
      return [];
    }
    if (normalized.length <= maxLength) {
      return [normalized];
    }

    const chunks: string[] = [];
    let remaining = normalized;
    while (remaining.length > maxLength) {
      let splitAt = remaining.lastIndexOf("\n\n", maxLength);
      if (splitAt < Math.floor(maxLength / 2)) {
        splitAt = remaining.lastIndexOf("\n", maxLength);
      }
      if (splitAt < Math.floor(maxLength / 2)) {
        splitAt = remaining.lastIndexOf(" ", maxLength);
      }
      if (splitAt <= 0) {
        splitAt = maxLength;
      }
      const next = remaining.slice(0, splitAt).trim();
      if (next) {
        chunks.push(next);
      }
      remaining = remaining.slice(splitAt).trim();
    }
    if (remaining) {
      chunks.push(remaining);
    }
    return chunks;
  }

  function summarizeSlackReply(text: string): string {
    const lines = text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const proseLines = lines.filter(
      (line) =>
        !/^[|+\-]{2,}/.test(line) &&
        !/^[+\-]\s/.test(line) &&
        !/^```/.test(line) &&
        !/^\d+\s+[+\-]/.test(line) &&
        !/^[A-Za-z0-9_./-]+:\d+/.test(line)
    );
    const source = (proseLines.length > 0 ? proseLines : lines).join(" ");
    return source.length <= 420 ? source : `${source.slice(0, 417).trimEnd()}...`;
  }

  function sanitizeSlackReplyText(text: string): string {
    const normalizedText = text
      .replace(/\r/g, "")
      .replace(/\n?Verified with:[^\n]*/gi, "")
      .replace(/\n?Verification:[^\n]*/gi, "")
      .replace(/\n?Tests?:\s[^\n]*/gi, "")
      .replace(/\n?If (?:the|this)[^\n]*restart[^\n]*/gi, "")
      .replace(/\n?Restart(?:ing)? (?:the|this|live)[^\n]*server[^\n]*/gi, "")
      .replace(/\n?Final reply example:[^\n]*/gi, "")
      .replace(/\n?curl -sS -X POST "\\$HERO_SLACK_SIDE_CHANNEL_URL"[^\n]*/g, "");
    const lines = normalizedText.split("\n");
    const cleaned: string[] = [];
    let skippingToolBlock = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        if (!skippingToolBlock && cleaned.at(-1) !== "") {
          cleaned.push("");
        } else if (skippingToolBlock) {
          skippingToolBlock = false;
        }
        continue;
      }
      if (
        /^›\s/.test(trimmed) ||
        /^─{3,}$/.test(trimmed) ||
        /^\d+\s+[+-]/.test(trimmed) ||
        /^```(?:\w+)?$/.test(trimmed) ||
        /^gpt-[\w.-]+\s+.*·/.test(trimmed) ||
        /^\d+\s+background terminal running\b/i.test(trimmed)
      ) {
        continue;
      }
      if (/^(?:•\s+)?(Ran|Running|Explored|Read|Search|Searched|Waited|Updated|Edited|Viewed|Opened|Checked|Applied|Found file|Working \()/i.test(trimmed)) {
        skippingToolBlock = true;
        continue;
      }
      if (skippingToolBlock && /^[│└]/.test(trimmed)) {
        continue;
      }
      if (skippingToolBlock) {
        skippingToolBlock = false;
      }
      if (
        /^(Verified with|Verification:|Tests?:\s|If (?:the|this) .*restart\b|Restart (?:the|this) .*server\b|Restarting (?:the|this|live) .*server\b|Final reply example:)/i.test(trimmed) ||
        /^curl -sS -X POST "\$HERO_SLACK_SIDE_CHANNEL_URL"/.test(trimmed)
      ) {
        continue;
      }
      if (
        /^[\w./-]+\.(?:ts|tsx|js|jsx|json|md|sh|yml|yaml|sql|log|sqlite)[",]?$/.test(trimmed) ||
        /^[\w./-]+\.(?:ts|tsx|js|jsx)\s+--test-name-pattern\b/.test(trimmed) ||
        /^(?:might change at any time|\(Use `?node --trace-warnings)/i.test(trimmed)
      ) {
        continue;
      }
      if (/^(Fixed in|Updated in|Changed in)\s+[`[]?/i.test(trimmed) && cleaned.length > 0) {
        continue;
      }
      cleaned.push(line);
    }
    return cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  function shouldSummarizeSlackReply(text: string): boolean {
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) {
      return false;
    }
    if (lines.length > 14 && isCodeHeavySlackReply(text)) {
      return true;
    }
    return lines.some(
      (line) =>
        /^•\s+Edited\b/i.test(line) ||
        /^[\w./-]+\.(?:ts|tsx|js|jsx)\s+--test-name-pattern\b/.test(line) ||
        /^\d+\s+background terminal running\b/i.test(line) ||
        /^gpt-[\w.-]+\s+.*·/.test(line) ||
        /^(?:Verified with|If the site is already running, restart|Restarting the live )/i.test(line)
    );
  }

  function isCodeHeavySlackReply(text: string): boolean {
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    if (lines.length === 0) {
      return false;
    }
    const codeish = lines.filter(
      (line) =>
        /^[+\-]/.test(line.trim()) ||
        /^```/.test(line.trim()) ||
        /[{}();=<>\[\]]/.test(line) ||
        /^\d+\s+[+\-]/.test(line.trim()) ||
        /^diff\s+--git/.test(line.trim()) ||
        /^\w.*\|/.test(line)
    ).length;
    return codeish / lines.length >= 0.35;
  }

  async function buildSlackProtocolInstructions(session: SessionRecord): Promise<string> {
    const execution = system.executionRef(session);
    const taskSource = session.taskSource ?? buildSessionTaskSource(session.taskConfig);
    const taskBoardSummary = await buildTaskBoardPromptSummary(session);
    const repoLocalInstructions = await readRepoLocalCodexInstructions(session.cwd);
    return [
      "System directive for this managed Slack session.",
      "Slack is the clean chat surface. The execution URL is the raw terminal surface.",
      "Do not rely on terminal output for Slack replies.",
      "When you need to update Slack, send structured HTTP events with curl using the env vars already present in this shell.",
      "Progress update example:",
      "curl -sS -X POST \"$HERO_SLACK_SIDE_CHANNEL_URL\" -H \"Authorization: Bearer $HERO_SLACK_SIDE_CHANNEL_TOKEN\" -H \"Content-Type: application/json\" -d '{\"kind\":\"progress\",\"text\":\"Inspecting the repo and restarting the server\"}'",
      "Final reply example:",
      "curl -sS -X POST \"$HERO_SLACK_SIDE_CHANNEL_URL\" -H \"Authorization: Bearer $HERO_SLACK_SIDE_CHANNEL_TOKEN\" -H \"Content-Type: application/json\" -d '{\"kind\":\"final\",\"text\":\"Clean final answer for Slack\"}'",
      "Final reply with image attachments example:",
      "curl -sS -X POST \"$HERO_SLACK_SIDE_CHANNEL_URL\" -H \"Authorization: Bearer $HERO_SLACK_SIDE_CHANNEL_TOKEN\" -H \"Content-Type: application/json\" -d '{\"kind\":\"final\",\"text\":\"Screenshot attached.\",\"images\":[{\"path\":\"/absolute/path/to/screenshot.png\",\"title\":\"Screenshot\"}]}'",
      "Final reply with video attachments example:",
      "curl -sS -X POST \"$HERO_SLACK_SIDE_CHANNEL_URL\" -H \"Authorization: Bearer $HERO_SLACK_SIDE_CHANNEL_TOKEN\" -H \"Content-Type: application/json\" -d '{\"kind\":\"final\",\"text\":\"Video attached.\",\"videos\":[{\"path\":\"/absolute/path/to/clip.mp4\",\"title\":\"Screen Recording\"}]}'",
      "Rules:",
      "- Send short progress updates while working.",
      "- Send one clean final Slack-ready reply when done.",
      "- For every completed turn, send the Slack reply through the side-channel final event instead of relying on terminal transcript capture.",
      "- If execution completes with no substantive reply, still send a brief final event saying execution finished with no user-facing reply.",
      "- When you need to attach media, include `images` and/or `videos` arrays on the final event. Use absolute file paths for generated files or HTTPS URLs for already-hosted media.",
      "- Use the MCP task server as the canonical interface to the bound Slack canvas.",
      "- The mounted MCP task server is named `hero-task`.",
      `- Registered task source for this session: ${describeSessionTaskSource(taskSource)}.`,
      "- Use `hero_get_or_create_task_home` to confirm the binding, `hero_read_task_home` to read the live markdown, and `hero_write_task_home` to replace or append markdown when you intentionally edit it.",
      "- Treat the Slack canvas as the only source of truth. Preserve the user's formatting and workflow; do not coerce it into a rigid task template unless the user explicitly asks for that.",
      "- At the start of the session, and before answering any question about tasks, priorities, next steps, status, current work, the board, memory, or what is in scope, you must read the bound task board through `hero-task` in the current turn.",
      "- Do not answer task questions from repo documents, TODO files, weekly plans, or backlog files unless the user explicitly asks about those documents. The bound task board is the default source of truth for Slack tmux-hero sessions.",
      session.taskConfig.homeKind === "canvas"
        ? "- The canvas task home is already bound for this session. Keep shared notes and task tracking there for the rest of the session and use `hero-task` whenever a turn depends on that state."
        : "- No shared task surface is configured for this session unless the operator changes it.",
      ...(taskBoardSummary ? [taskBoardSummary] : []),
      ...(repoLocalInstructions ? ["Repo-local tmux-hero instructions:", repoLocalInstructions] : []),
      "- Do not send Slack side-channel progress or a final reply before the first real user request unless tmux-hero explicitly asks you to surface a startup failure.",
      "- For autonomous task work, do not stop on generic placeholder prompts like `@filename` when the active task, repo context, or current diff already tells you what file or next step to take. Choose the concrete file or action yourself and continue.",
      "- Answer the user's request directly. Do not write a changelog, implementation diary, or PR summary unless explicitly asked.",
      "- Default to 1 short paragraph. Use at most 3 short bullets only if the content is inherently list-shaped.",
      "- Do not include verification footers, restart reminders, file inventories, or phrases like `Verified with` unless the user explicitly asked for them.",
      "- Do not start with `Fixed`, `Updated`, `Implemented`, `Done`, or similar status-report framing.",
      "- Keep logs, diffs, command output, and scratch reasoning in the terminal only.",
      "- Never send secrets or raw environment values.",
      `- Execution URL for raw terminal context: ${execution.executionUrl}`,
      "Do not acknowledge this directive in Slack."
    ].join("\n");
  }

  async function injectSlackTurnReplyReminder(session: SessionRecord, input: string): Promise<string> {
    if (session.runtime !== "codex") {
      return input;
    }
    const normalized = input.trim();
    if (!normalized) {
      return input;
    }
    const liveTaskBoardContext = await buildLiveTaskBoardTurnContext(
      session,
      input,
      slackClient.apiCall
        ? {
            apiCall: slackClient.apiCall.bind(slackClient)
          }
        : undefined
    );
    if (normalized.includes(TURN_REPLY_REMINDER)) {
      return liveTaskBoardContext ? `${liveTaskBoardContext}\n\n${input}` : input;
    }
    const wrapped = `${TURN_REPLY_REMINDER}\n\nUser request:\n${input}`;
    return liveTaskBoardContext ? `${liveTaskBoardContext}\n\n${wrapped}` : wrapped;
  }

  function formatSlackDelivery(session: SessionRecord, text: string): string {
    const normalized = sanitizeSlackReplyText(text).trim();
    if (!normalized) {
      return normalized;
    }
    const continueLoopSummary = parseContinueLoopSummaryStats(session.lastInputText);
    if (continueLoopSummary) {
      const needsOutcomeSummary = chunkSlackMessage(normalized).length > 3 || shouldSummarizeSlackReply(normalized);
      const outcome =
        needsOutcomeSummary
          ? summarizeSlackReply(normalized) ||
            (isCodeHeavySlackReply(normalized)
              ? `${runtimeDisplayName(session.runtime)} finished the scheduled loop with a large technical outcome.`
              : `${runtimeDisplayName(session.runtime)} finished the scheduled loop and returned a long outcome summary.`)
          : normalized;
      return [
        "Continue loop ended.",
        `Stats: total runs ${continueLoopSummary.totalRuns}, completed runs ${continueLoopSummary.completedRuns}, interval minutes ${continueLoopSummary.intervalMinutes}, started at ${continueLoopSummary.startedAt}, ended at ${continueLoopSummary.endedAt}.`,
        "",
        outcome
      ].join("\n");
    }
    const chunks = chunkSlackMessage(normalized);
    const needsSummary = chunks.length > 3 || shouldSummarizeSlackReply(normalized);
    if (!needsSummary) {
      return normalized;
    }
    const execution = system.executionRef(session);
    const summary =
      summarizeSlackReply(normalized) ||
      (isCodeHeavySlackReply(normalized)
        ? `${runtimeDisplayName(session.runtime)} produced a large technical response.`
        : `${runtimeDisplayName(session.runtime)} produced a long detailed response.`);
    return [
      `${summary}`,
      "",
      `_Full response kept off Slack for readability._`,
      `execution_url: ${execution.executionUrl}`
    ].join("\n");
  }

  async function postChannelReply(channelId: string, text: string): Promise<string | null> {
    const parts = chunkSlackMessage(text);
    let firstTs: string | null = null;
    for (const part of parts) {
      const post = await slackClient.chat.postMessage({
        channel: channelId,
        text: slackEphemeralText(part)
      });
      firstTs ??= post.ts ?? null;
    }
    return firstTs;
  }

  async function recordSlackDeliveryFailure(sessionId: string, note: string, error: unknown): Promise<void> {
    await system.recordSystemNote(sessionId, note, (error as Error).message, {
      "hero.event": note,
      "hero.slack_error": slackApiErrorCode(error)
    });
  }

  async function postSlackMessageWithFallback(args: {
    sessionId: string;
    channel: string;
    text: string;
    blocks?: Array<Record<string, unknown>>;
    threadTs?: string | null;
    note: string;
  }): Promise<{ ts?: string } | null> {
    try {
      return await slackClient.chat.postMessage({
        channel: args.channel,
        thread_ts: args.threadTs ?? undefined,
        text: args.text,
        blocks: args.blocks
      });
    } catch (error) {
      if (args.threadTs && slackApiErrorCode(error) === "invalid_thread_ts") {
        try {
          return await slackClient.chat.postMessage({
            channel: args.channel,
            text: args.text,
            blocks: args.blocks
          });
        } catch (fallbackError) {
          if (shouldIgnoreSlackDeliveryError(fallbackError)) {
            await recordSlackDeliveryFailure(args.sessionId, args.note, fallbackError);
            return null;
          }
          throw fallbackError;
        }
      }
      if (shouldIgnoreSlackDeliveryError(error)) {
        await recordSlackDeliveryFailure(args.sessionId, args.note, error);
        return null;
      }
      throw error;
    }
  }

  async function postThreadReplyWithFallback(args: {
    sessionId: string;
    channel: string;
    threadTs: string;
    text: string;
    blocks?: Array<Record<string, unknown>>;
  }): Promise<{ ts?: string } | null> {
    return await postSlackMessageWithFallback({
      sessionId: args.sessionId,
      channel: args.channel,
      threadTs: args.threadTs,
      text: args.text,
      blocks: args.blocks,
      note: "slack.thread_reply_post_failed"
    });
  }

  async function updateMessageWithFallback(args: {
    sessionId: string;
    channel: string;
    ts: string;
    text: string;
    blocks?: Array<Record<string, unknown>>;
  }): Promise<string | null> {
    try {
      await slackClient.chat.update({
        channel: args.channel,
        ts: args.ts,
        text: args.text,
        blocks: args.blocks
      });
      return args.ts;
    } catch (error) {
      if (slackApiErrorCode(error) === "invalid_thread_ts") {
        const posted = await postSlackMessageWithFallback({
          sessionId: args.sessionId,
          channel: args.channel,
          text: args.text,
          blocks: args.blocks,
          note: "slack.message_update_failed"
        });
        return posted?.ts ?? args.ts;
      }
      if (shouldIgnoreSlackDeliveryError(error)) {
        await recordSlackDeliveryFailure(args.sessionId, "slack.message_update_failed", error);
        return null;
      }
      throw error;
    }
  }

  async function postWorkingNotice(
    session: Pick<SessionRecord, "sessionId" | "channelId" | "runtime">,
    turn: Pick<TurnRunState, "replyNumber" | "updateNumber">
  ): Promise<string | null> {
    try {
      const post = await slackClient.chat.postMessage({
        channel: session.channelId,
        text: formatWorkingNotice(session.runtime, turn)
      });
      return post.ts ?? null;
    } catch (error) {
      await system.recordSystemNote(
        session.sessionId,
        "slack.working_notice_post_failed",
        (error as Error).message,
        {
          "hero.event": "slack.working_notice_post_failed"
        }
      );
      return null;
    }
  }

  async function deliverChannelReply(
    session: Pick<SessionRecord, "sessionId" | "channelId" | "runtime">,
    channelId: string,
    text: string,
    turn: Pick<TurnRunState, "replyNumber" | "updateNumber">,
    placeholderTs?: string | null,
    images?: RuntimeSlackImage[],
    videos?: RuntimeSlackVideo[],
    options: { forcePrefix?: boolean } = {}
  ): Promise<string | null> {
    const normalizedImages = normalizeReplyImages(images);
    const normalizedVideos = normalizeReplyVideos(videos);
    const replyBody = text.trim() || defaultReplyTextForMedia(normalizedImages, normalizedVideos);
    const replyText =
      options.forcePrefix || turn.replyNumber > 1 || turn.updateNumber > 2
        ? formatReplyText(turn, replyBody)
        : replyBody;
    const parts = chunkSlackMessage(replyText);
    if (parts.length === 0) {
      if (placeholderTs) {
        return await updateMessageWithFallback({
          sessionId: session.sessionId,
          channel: channelId,
          ts: placeholderTs,
          text: formatNoSlackSafeReplyNotice(session.runtime, turn)
        });
      }
      return placeholderTs ?? null;
    }
    const blocks = buildReplyBlocks(parts[0]!, normalizedImages, normalizedVideos);
    if (placeholderTs) {
      const rootTs = await updateMessageWithFallback({
        sessionId: session.sessionId,
        channel: channelId,
        ts: placeholderTs,
        text: slackEphemeralText(parts[0]!),
        blocks
      });
      for (const part of parts.slice(1)) {
        const posted = await postSlackMessageWithFallback({
          sessionId: session.sessionId,
          channel: channelId,
          text: slackEphemeralText(part),
          note: "slack.reply_delivery_failed"
        });
        if (!posted) {
          break;
        }
      }
      return rootTs;
    }
    const first = await postSlackMessageWithFallback({
      sessionId: session.sessionId,
      channel: channelId,
      text: slackEphemeralText(parts[0]!),
      blocks,
      note: "slack.reply_delivery_failed"
    });
    if (!first) {
      return null;
    }
    for (const part of parts.slice(1)) {
      const posted = await postSlackMessageWithFallback({
        sessionId: session.sessionId,
        channel: channelId,
        text: slackEphemeralText(part),
        note: "slack.reply_delivery_failed"
      });
      if (!posted) {
        break;
      }
    }
    return first.ts ?? null;
  }

  async function postNoReplyPrompt(
    session: SessionRecord,
    actor: string,
    turn: Pick<TurnRunState, "replyNumber" | "updateNumber">,
    placeholderTs?: string | null
  ): Promise<void> {
    const text = formatReplyText(turn, `Execution finished with no reply from ${session.runtime}.`);
    const blocks: Array<Record<string, unknown>> = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: slackMrkdwnText(`${text}\n\n_Use the button below to ask ${session.runtime} to send one now._`)
        }
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            style: "primary",
            text: {
              type: "plain_text",
              text: "Ask For Reply"
            },
            action_id: "hero_request_reply",
            value: `${session.sessionId}:${actor}`
          }
        ]
      }
    ];
    if (placeholderTs) {
      await updateMessageWithFallback({
        sessionId: session.sessionId,
        channel: session.channelId,
        ts: placeholderTs,
        text: slackEphemeralText(text),
        blocks
      });
      return;
    }
    await postSlackMessageWithFallback({
      sessionId: session.sessionId,
      channel: session.channelId,
      text: slackEphemeralText(text),
      blocks,
      note: "slack.no_reply_prompt_post_failed"
    });
  }

  function runtimeFailureSlackText(session: SessionRecord, detail: string, requiresNewSetup: boolean): string {
    return [
      "Hero lost the tmux runtime for this session.",
      `session: \`${session.sessionId}\``,
      `detail: \`${detail || "tmux session missing"}\``,
      requiresNewSetup ? "A fresh `/hero` setup is required before new work can continue." : "Hero is waiting for the runtime to recover."
    ].join("\n");
  }

  async function postRuntimeFailureNotice(session: SessionRecord, detail: string, requiresNewSetup: boolean): Promise<void> {
    const text = runtimeFailureSlackText(session, detail, requiresNewSetup);
    const placeholderTs = session.slackReplyState?.placeholderTs ?? null;
    if (placeholderTs) {
      await updateMessageWithFallback({
        sessionId: session.sessionId,
        channel: session.channelId,
        ts: placeholderTs,
        text: slackEphemeralText(text)
      });
      return;
    }
    await postSlackMessageWithFallback({
      sessionId: session.sessionId,
      channel: session.channelId,
      text: slackEphemeralText(text),
      note: "slack.runtime_failure_post_failed"
    });
  }

  async function ensureSlackProtocolPrimed(session: SessionRecord): Promise<SessionRecord> {
    if (session.runtime !== "codex" || session.slackProtocolPrimedAt) {
      return session;
    }
    await system.sendInput(session.sessionId, await buildSlackProtocolInstructions(session));
    const primed = await system.markSlackProtocolPrimed(session.sessionId);
    await system.recordSystemNote(
      primed.sessionId,
      "runtime.slack_protocol_primed",
      "Injected one-time Slack side-channel protocol directive into the Codex session.",
      {
        "hero.event": "runtime.slack_protocol_primed"
      }
    );
    return primed;
  }

  async function postSessionBanner(session: SessionRecord, client: SlackWebClientLike): Promise<void> {
    const execution = system.executionRef(session);
    const canvasUrl = sessionCanvasUrl(session, execution.executionUrl);
    const taskSource = session.taskSource ?? buildSessionTaskSource(session.taskConfig);
    const canvasId = resolveBoundSlackCanvasId(session);
    await client.chat.postMessage({
      channel: session.channelId,
      text: slackEphemeralText([
        `Hero session state: *${session.status}*`,
        `runtime: \`${session.runtime}\``,
        `cwd: \`${session.cwd}\``,
        `sandbox: *${session.sandboxProfile}*`,
        `tasks: *${session.taskConfig.provider}* → \`${session.taskConfig.homeKind}${session.taskConfig.homeLabel ? `:${session.taskConfig.homeLabel}` : ""}\``,
        `task source: \`${describeSessionTaskSource(taskSource)}\``,
        ...(canvasId ? [`slack canvas id: \`${canvasId}\``] : []),
        ...(canvasUrl ? [`slack canvas url: ${canvasUrl}`] : []),
        `session id: ${session.sessionId}`,
        `execution target: \`${execution.executionTarget}\``,
        `execution url: ${execution.executionUrl}`
      ].join("\n"))
    });
    const canvasShareText = await buildCanvasShareText(session, execution.executionUrl);
    if (canvasShareText) {
      await client.chat.postMessage({
        channel: session.channelId,
        text: canvasShareText
      });
    }
  }

  function buildInteractionBlocks(session: SessionRecord, pending: PendingInteraction): Array<Record<string, unknown>> {
    const maxChoiceButtons = 25;
    const blocks: Array<Record<string, unknown>> = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: slackMrkdwnText(`*${pending.title}*\n${pending.detail}`)
        }
      },
      ...(pending.command
        ? [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: slackMrkdwnText(`*Command*\n\`${pending.command}\``)
              }
            }
          ]
        : []),
    ];
    if (pending.kind === "approval") {
      blocks.push({
        type: "actions",
        elements: [
          {
            type: "button",
            style: "primary",
            text: {
              type: "plain_text",
              text: "Approve"
            },
            action_id: "hero_approve",
            value: `${session.sessionId}:${pending.interactionId}`
          },
          {
            type: "button",
            style: "danger",
            text: {
              type: "plain_text",
              text: "Deny"
            },
            action_id: "hero_deny",
            value: `${session.sessionId}:${pending.interactionId}`
          }
        ]
      });
      return blocks;
    }

    const visibleOptions = pending.options.slice(0, maxChoiceButtons);
    const optionButtons = visibleOptions.map((option) => ({
      type: "button",
      text: {
        type: "plain_text",
        text: `${option.id}. ${option.label}`.slice(0, 75)
      },
      action_id: "hero_choose",
      value: `${session.sessionId}:${pending.interactionId}:${option.id}`
    }));
    for (let i = 0; i < optionButtons.length; i += 5) {
      blocks.push({
        type: "actions",
        elements: optionButtons.slice(i, i + 5)
      });
    }
    if (pending.options.length > visibleOptions.length) {
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `Showing the first ${visibleOptions.length} options in Slack. Use the website or terminal surface if you need the full choice list.`
          }
        ]
      });
    }
    return blocks;
  }

  async function postPendingInteraction(session: SessionRecord, pending: PendingInteraction): Promise<void> {
    const post = await slackClient.chat.postMessage({
      channel: session.channelId,
      text: slackEphemeralText(`${pending.title}: ${pending.detail}`),
      blocks: buildInteractionBlocks(session, pending)
    });
    await system.markPendingInteractionPrompted(session.sessionId, post.ts ?? null);
  }

  function buildPlanReviewBlocks(session: SessionRecord, pending: PendingPlanReviewState): Array<Record<string, unknown>> {
    const artifact = session.planningArtifact;
    const title = artifact?.summary.title ?? "Plan Review";
    const summary = artifact?.summary.summary ?? "A planning artifact is ready for review.";
    const detailLines = [
      `*Artifact ID:* \`${pending.artifactId}\``,
      `*Revision:* ${pending.revision}`,
      `*Status:* ${artifact?.status ?? pending.status}`,
      artifact?.summary.requestedBy ? `*Requested by:* <@${artifact.summary.requestedBy}>` : null,
      artifact?.summary.requestedAt ? `*Requested at:* ${artifact.summary.requestedAt}` : null,
      "",
      summary
    ].filter(Boolean);
    return [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: slackMrkdwnText(`*${title}*\n${detailLines.join("\n")}`)
        }
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            style: "primary",
            text: {
              type: "plain_text",
              text: "Approve"
            },
            action_id: "hero_plan_approve",
            value: `${session.sessionId}:${pending.artifactId}:${pending.revision}`
          },
          {
            type: "button",
            text: {
              type: "plain_text",
              text: "Request changes"
            },
            action_id: "hero_plan_changes_requested",
            value: `${session.sessionId}:${pending.artifactId}:${pending.revision}`
          },
          {
            type: "button",
            text: {
              type: "plain_text",
              text: "Continue"
            },
            action_id: "hero_plan_continue",
            value: `${session.sessionId}:${pending.artifactId}:${pending.revision}`
          }
        ]
      }
    ];
  }

  async function postPendingPlanReview(session: SessionRecord, pending: PendingPlanReviewState): Promise<void> {
    const artifact = session.planningArtifact;
    const title = artifact?.summary.title ?? "Plan Review";
    const post = await slackClient.chat.postMessage({
      channel: session.channelId,
      text: slackEphemeralText(`${title}: planning review requested for revision ${pending.revision}.`),
      blocks: buildPlanReviewBlocks(session, pending)
    });
    await system.markPendingPlanReviewPrompted(session.sessionId, post.ts ?? null);
  }

  async function markPendingPlanReviewHandled(
    session: SessionRecord,
    pending: PendingPlanReviewState,
    outcome: "approved" | "changes_requested" | "continued" | "stale",
    actor: string
  ): Promise<void> {
    if (!pending.slackPromptTs) {
      return;
    }
    const artifact = session.planningArtifact;
    const title = artifact?.summary.title ?? "Plan Review";
    const outcomeText =
      outcome === "approved"
        ? `Done. Approved by <@${actor}>.`
        : outcome === "changes_requested"
          ? `Done. Changes requested by <@${actor}>.`
          : outcome === "continued"
            ? `Done. Continue was requested by <@${actor}>.`
            : `Done. This plan review prompt is stale.`;
    await slackClient.chat.update({
      channel: session.channelId,
      ts: pending.slackPromptTs,
      text: slackEphemeralText(`${title}: ${outcomeText}`),
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: slackMrkdwnText(`*${title}*\nArtifact \`${pending.artifactId}\`, revision ${pending.revision}.\n\n_${outcomeText}_`)
          }
        }
      ]
    });
  }

  async function markPendingInteractionHandled(
    session: SessionRecord,
    pending: PendingInteraction,
    outcome: "done" | "denied" | "stale",
    actor: string,
    selectedLabel?: string
  ): Promise<void> {
    if (!pending.slackPromptTs) {
      return;
    }
    const outcomeText =
      outcome === "done"
        ? pending.kind === "choice"
          ? `Done. Selected ${selectedLabel ?? "an option"} by <@${actor}>.`
          : `Done. Approved by <@${actor}>.`
        : outcome === "denied"
          ? `Done. Denied by <@${actor}>.`
          : `Done. This approval prompt is stale.`;
    await slackClient.chat.update({
      channel: session.channelId,
      ts: pending.slackPromptTs,
      text: slackEphemeralText(`${pending.title}: ${outcomeText}`),
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: slackMrkdwnText(`*${pending.title}*\n${pending.detail}\n\n_${outcomeText}_`)
          }
        }
      ]
    });
  }

  async function collectAssistantOutput(
    session: SessionRecord,
    turnId?: string
  ): Promise<{
    captured: StoredTranscriptChunk[];
    reply: string;
    replyImages: RuntimeSlackImage[];
    replyVideos: RuntimeSlackVideo[];
    pendingInteraction: PendingInteraction | null;
    superseded: boolean;
  }> {
    const captured: StoredTranscriptChunk[] = [];
    const autoAnsweredPlaceholderPrompts = new Set<string>();
    const runtime = system.runtimeRegistry.get(session.runtime);
    let idlePolls = 0;
    let latestReply = "";
    let latestReplyImages: RuntimeSlackImage[] = [];
    let latestReplyVideos: RuntimeSlackVideo[] = [];
    let pendingInteraction: PendingInteraction | null = null;
    const deadline = now() + polling.maxWaitMs;
    let firstPoll = true;
    let effectiveInputText: string | null = null;

    while (now() < deadline) {
      if (!firstPoll) {
        await sleepFor(captured.length > 0 ? polling.activePollMs : polling.initialPollMs);
      }
      firstPoll = false;
      const activeRun = activeRuns.get(session.sessionId);
      const currentTurn =
        turnId && activeRun ? activeRun.turns.find((turn) => turn.turnId === turnId) ?? null : activeRun ? (nextPendingTurn(activeRun) ?? null) : null;
      const latestPendingTurn = activeRun ? (nextPendingTurn(activeRun) ?? null) : null;
      if (runtimeAdapter(session.runtime).supportsQueuedTurns() && turnId && !currentTurn && !latestPendingTurn) {
        return {
          captured,
          reply: "",
          replyImages: [],
          replyVideos: [],
          pendingInteraction: null,
          superseded: true
        };
      }
      const supersededByNewerTurn =
        runtimeAdapter(session.runtime).supportsQueuedTurns() &&
        Boolean(turnId) &&
        currentTurn !== null &&
        latestPendingTurn !== null &&
        latestPendingTurn.turnId !== currentTurn.turnId;
      if (supersededByNewerTurn) {
        return {
          captured,
          reply: "",
          replyImages: [],
          replyVideos: [],
          pendingInteraction: null,
          superseded: true
        };
      }
      if (currentTurn?.finalReplyDelivered) {
        return {
          captured,
          reply: "",
          replyImages: [],
          replyVideos: [],
          pendingInteraction: null,
          superseded: true
        };
      }
      if (currentTurn && currentTurn.finalReplyText !== null) {
        return {
          captured,
          reply: currentTurn.finalReplyText,
          replyImages: [...currentTurn.finalReplyImages],
          replyVideos: [...currentTurn.finalReplyVideos],
          pendingInteraction: null,
          superseded: false
        };
      }
      const chunks = await system.captureTranscript(session.sessionId);
      const nonEmpty = chunks.filter((chunk) => chunk.normalizedText.trim().length > 0);
      if (nonEmpty.length > 0) {
        captured.push(...nonEmpty);
        idlePolls = 0;
      } else {
        idlePolls += 1;
      }

      const polledSession = system.sessionStatus(session.sessionId);
      const currentInputText = effectiveInputText ?? currentTurn?.input ?? polledSession.lastInputText ?? session.lastInputText ?? null;
      const replySession = {
        ...polledSession,
        lastInputText: currentInputText
      };
      if (runtimeAdapter(replySession.runtime).supportsPlaceholderPrompts()) {
        const transcript = captured.map((chunk) => chunk.normalizedText).join("\n\n");
        const placeholderPrompt = detectCodexPlaceholderPrompt(transcript, currentInputText);
        if (placeholderPrompt && !autoAnsweredPlaceholderPrompts.has(placeholderPrompt)) {
          const autoAnswer = await resolveCodexPlaceholderAnswer(replySession, placeholderPrompt);
          if (autoAnswer) {
            autoAnsweredPlaceholderPrompts.add(placeholderPrompt);
            effectiveInputText = autoAnswer;
            await system.sendInput(session.sessionId, autoAnswer);
            await system.recordSystemNote(
              session.sessionId,
              "runtime.codex.placeholder_auto_answer",
              `Auto-answered Codex placeholder prompt.\n\nprompt: ${placeholderPrompt}\nanswer: ${autoAnswer}`,
              {
                "hero.event": "runtime.codex.placeholder_auto_answer",
                "hero.codex_prompt": placeholderPrompt,
                "hero.codex_answer": autoAnswer
              }
            );
            idlePolls = 0;
            continue;
          }
        }
      }
      pendingInteraction = await runtime.detectPendingInteraction(replySession, captured);
      if (pendingInteraction) {
        break;
      }
      if (runtimeAdapter(session.runtime).supportsQueuedTurns()) {
        if (!currentTurn?.sawStructuredEvent) {
          latestReply = (await runtime.renderSlackReply(replySession, captured)).trim();
          if (latestReply && (captured.length === 0 || idlePolls >= polling.idlePollsBeforeReply)) {
            break;
          }
        }
        if (idlePolls >= polling.idlePollsBeforeReply && (captured.length > 0 || Boolean(latestReply))) {
          break;
        }
        continue;
      }
      if (currentTurn?.sawStructuredEvent) {
        continue;
      }
      latestReply = (await runtime.renderSlackReply(replySession, captured)).trim();
      if (latestReply && idlePolls >= polling.idlePollsBeforeReply) {
        break;
      }
      if (!latestReply && captured.length > 0 && idlePolls >= polling.idlePollsBeforeReply) {
        break;
      }
    }

    return {
      captured,
      reply: latestReply,
      replyImages: latestReplyImages,
      replyVideos: latestReplyVideos,
      pendingInteraction,
      superseded: false
    };
  }

  async function drainProviderQueuedTurns(sessionId: string): Promise<void> {
    const run = activeRuns.get(sessionId);
    if (!run || run.processing) {
      return;
    }
    run.processing = true;
    let shouldRedrain = true;
    try {
      while (run.turns.length > 0) {
        const turn = nextPendingTurn(run) ?? latestTurn(run);
        if (!turn) {
          break;
        }
        if (turn.status === "blocked") {
          break;
        }
        let session: SessionRecord;
        try {
          session = system.sessionStatus(sessionId);
        } catch {
          activeRuns.delete(sessionId);
          return;
        }
        if (!turn.dispatched) {
          turn.dispatched = true;
          try {
            session = await system.sendInput(sessionId, await injectSlackTurnReplyReminder(session, turn.input));
          } catch (error) {
            turn.dispatched = false;
            shouldRedrain = false;
            throw error;
          }
          void persistLatestTurnState(sessionId);
        }
        const { captured, reply, replyImages, replyVideos, pendingInteraction, superseded } = await collectAssistantOutput(session, turn.turnId);
        if (superseded) {
          run.turns = run.turns.filter((candidate) => candidate.turnId !== turn.turnId);
          void persistLatestTurnState(sessionId);
          continue;
        }
        const latestSession = system.sessionStatus(sessionId);
        if (pendingInteraction) {
          turn.status = "blocked";
          if (turn.placeholderTs) {
            await slackClient.chat.update({
              channel: latestSession.channelId,
              ts: turn.placeholderTs,
              text: formatRuntimeWaitingNotice(latestSession.runtime)
            });
          }
          const current = system.sessionStatus(sessionId);
          const sameInteraction =
            current.pendingInteraction?.kind === pendingInteraction.kind &&
            current.pendingInteraction.fingerprint === pendingInteraction.fingerprint;
          const pendingSession = sameInteraction ? current : await system.setPendingInteraction(sessionId, pendingInteraction);
          if (!sameInteraction || !pendingSession.pendingInteraction?.slackPromptTs) {
            await postPendingInteraction(pendingSession, pendingSession.pendingInteraction ?? pendingInteraction);
          }
          void persistLatestTurnState(sessionId);
          return;
        }
        if (latestSession.pendingInteraction) {
          await system.clearPendingInteraction(sessionId, "running");
        }
        if (hasReplyContent(reply, replyImages, replyVideos)) {
          turn.updateNumber += 1;
          await persistLatestTurnState(sessionId);
          const deliverySession = {
            ...latestSession,
            lastInputText: turn.input
          };
          const deliveredText = reply.trim() ? formatSlackDelivery(deliverySession, reply) : "";
          const rootTs = await deliverChannelReply(
            deliverySession,
            deliverySession.channelId,
            deliveredText,
            turn,
            turn.placeholderTs,
            replyImages,
            replyVideos
          );
          await uploadReplyMedia(deliverySession, replyImages, replyVideos, rootTs);
          await system.recordAssistantReply(sessionId, auditReplyText(reply || deliveredText, replyImages, replyVideos), {
            images: replyImages,
            videos: replyVideos
          });
          run.turns = run.turns.filter((candidate) => candidate.turnId !== turn.turnId);
          if (captured.length > 0) {
            scheduleCodexPlaceholderScan(sessionId, turn.input);
          }
          await persistTurnState(sessionId, null);
        } else {
          turn.status = "blocked";
          turn.updateNumber += 1;
          turn.structuredReplyDeadlineAt = now() + polling.codexStructuredReplyGraceMs;
          await persistTurnState(sessionId, turn);
          await postNoReplyPrompt(latestSession, turn.actor, turn, turn.placeholderTs);
          run.turns = run.turns.filter((candidate) => candidate.turnId !== turn.turnId);
          if (turn.autoRequestMissingReply) {
            scheduleMissingReplyRecovery(sessionId, turn.actor, turn.turnId);
          }
        }
      }
    } finally {
      const latest = activeRuns.get(sessionId);
      if (latest) {
        latest.processing = false;
        if (latest.turns.length === 0) {
          activeRuns.delete(sessionId);
        } else if (
          shouldRedrain &&
          latest.turns.some((turn) => turn.status === "pending") &&
          !latest.turns.some((turn) => turn.status === "blocked")
        ) {
          launchQueuedTurnDrain(sessionId);
        }
      }
    }
  }

  async function enqueueProviderTurn(
    session: SessionRecord,
    actor: string,
    text: string,
    options: { autoRequestMissingReply?: boolean; expectedBlockedTurnId?: string } = {}
  ): Promise<void> {
    await pruneExpiredReplyTurnState(session.sessionId);
    if (options.expectedBlockedTurnId) {
      const currentSession = system.store.getSession(session.sessionId);
      if (
        currentSession?.slackReplyState?.turnId !== options.expectedBlockedTurnId ||
        currentSession.slackReplyState?.status !== "blocked"
      ) {
        return;
      }
    }
    const run = getOrCreateActiveRun(session.sessionId);
    const turn: TurnRunState = {
      turnId: `${now()}_${run.turns.length + 1}`,
      replyNumber: (session.slackReplyCounter ?? 0) + 1,
      updateNumber: 1,
      actor,
      input: text,
      autoRequestMissingReply: options.autoRequestMissingReply ?? false,
      placeholderTs: null,
      dispatched: false,
      structuredReplyDeadlineAt: null,
      status: "pending",
      sawStructuredEvent: false,
      finalReplyDelivered: false,
      finalReplyText: null,
      finalReplyImages: [],
      finalReplyVideos: [],
      lastProgressText: null,
      lastProgressPostedAt: null,
      progressHistory: [],
      progressCount: 0
    };
    run.turns.push(turn);
    turn.placeholderTs = await postWorkingNotice(session, turn);
    await system.store.updateSession(session.sessionId, {
      slackReplyCounter: turn.replyNumber
    });
    await persistLatestTurnState(session.sessionId);
    const hasBlockedTurn = run.turns.some((item) => item.status === "blocked" && item.structuredReplyDeadlineAt === null);
    if (!hasBlockedTurn) {
      const latestSession = system.sessionStatus(session.sessionId);
      turn.dispatched = true;
      try {
        await system.sendInput(session.sessionId, await injectSlackTurnReplyReminder(latestSession, text));
      } catch (error) {
        turn.dispatched = false;
        run.turns = run.turns.filter((candidate) => candidate.turnId !== turn.turnId);
        if (run.turns.length === 0) {
          activeRuns.delete(session.sessionId);
        }
        void persistLatestTurnState(session.sessionId);
        throw error;
      }
    }
    void persistLatestTurnState(session.sessionId);
  }

  async function processThreadInput(
    session: SessionRecord,
    actor: string,
    text: string,
    options: { awaitQueuedDrain?: boolean; autoRequestMissingReply?: boolean; expectedBlockedTurnId?: string } = {}
  ): Promise<void> {
    clearMissingReplyRecovery(session.sessionId);
    if (runtimeAdapter(session.runtime).supportsQueuedTurns()) {
      await enqueueProviderTurn(session, actor, text, {
        autoRequestMissingReply: options.autoRequestMissingReply,
        expectedBlockedTurnId: options.expectedBlockedTurnId
      });
      if (options.awaitQueuedDrain) {
        await waitForQueuedTurnDrain(session.sessionId);
      } else {
        launchQueuedTurnDrain(session.sessionId);
      }
      return;
    }
    await queue.run(session.sessionId, async () => {
      const replyNumber = (session.slackReplyCounter ?? 0) + 1;
      const placeholderTurn: TurnRunState = {
        turnId: `${now()}_1`,
        replyNumber,
        updateNumber: 1,
        actor,
        input: text,
        autoRequestMissingReply: options.autoRequestMissingReply ?? false,
        placeholderTs: null,
        dispatched: true,
        structuredReplyDeadlineAt: null,
        status: "pending",
        sawStructuredEvent: false,
        finalReplyDelivered: false,
        finalReplyText: null,
        finalReplyImages: [],
        finalReplyVideos: [],
        lastProgressText: null,
        lastProgressPostedAt: null,
        progressHistory: [],
        progressCount: 0
      };
      const placeholderTs = await postWorkingNotice(session, placeholderTurn);
      placeholderTurn.placeholderTs = placeholderTs;
      await system.store.updateSession(session.sessionId, {
        slackReplyCounter: replyNumber
      });
      activeRuns.set(session.sessionId, {
        processing: true,
        turns: [placeholderTurn]
      });
      await persistLatestTurnState(session.sessionId);
      try {
        const updatedSession = await system.sendInput(session.sessionId, await injectSlackTurnReplyReminder(session, text));
        const { captured, reply, replyImages, replyVideos, pendingInteraction } = await collectAssistantOutput(updatedSession);
        if (pendingInteraction) {
          if (placeholderTs) {
            await slackClient.chat.update({
              channel: updatedSession.channelId,
              ts: placeholderTs,
              text: formatRuntimeWaitingNotice(updatedSession.runtime)
            });
          }
          const current = system.sessionStatus(updatedSession.sessionId);
          const sameInteraction =
            current.pendingInteraction?.kind === pendingInteraction.kind &&
            current.pendingInteraction.fingerprint === pendingInteraction.fingerprint;
          const pendingSession = sameInteraction ? current : await system.setPendingInteraction(updatedSession.sessionId, pendingInteraction);
          if (!sameInteraction || !pendingSession.pendingInteraction?.slackPromptTs) {
            await postPendingInteraction(pendingSession, pendingSession.pendingInteraction ?? pendingInteraction);
          }
          return;
        }
        if (updatedSession.pendingInteraction) {
          await system.clearPendingInteraction(updatedSession.sessionId, "running");
        }
        const combined = hasReplyContent(reply, replyImages, replyVideos)
          ? reply
          : runtimeAdapter(updatedSession.runtime).supportsQueuedTurns()
            ? captured.length === 0
              ? (await system.runtimeRegistry.get(updatedSession.runtime).renderSlackReply(updatedSession, captured)).trim()
              : ""
            : (await system.runtimeRegistry.get(updatedSession.runtime).renderSlackReply(updatedSession, captured)).trim();
        const deliveredImages = hasReplyContent(reply, replyImages, replyVideos) ? replyImages : [];
        const deliveredVideos = hasReplyContent(reply, replyImages, replyVideos) ? replyVideos : [];
        if (hasReplyContent(combined, deliveredImages, deliveredVideos)) {
          placeholderTurn.updateNumber += 1;
          await persistLatestTurnState(updatedSession.sessionId);
          const deliveredText = combined.trim() ? formatSlackDelivery(updatedSession, combined) : "";
          const rootTs = await deliverChannelReply(
            updatedSession,
            updatedSession.channelId,
            deliveredText,
            placeholderTurn,
            placeholderTs,
            deliveredImages,
            deliveredVideos
          );
          await uploadReplyMedia(updatedSession, deliveredImages, deliveredVideos, rootTs);
          await system.recordAssistantReply(updatedSession.sessionId, auditReplyText(combined || deliveredText, deliveredImages, deliveredVideos), {
            images: deliveredImages,
            videos: deliveredVideos
          });
        } else {
          if (runtimeAdapter(updatedSession.runtime).supportsQueuedTurns()) {
            placeholderTurn.updateNumber += 1;
            await persistLatestTurnState(updatedSession.sessionId);
            await postNoReplyPrompt(updatedSession, actor, placeholderTurn, placeholderTs);
          } else if (placeholderTs) {
            await slackClient.chat.update({
              channel: updatedSession.channelId,
              ts: placeholderTs,
              text: slackEphemeralText(`Input queued for ${updatedSession.runtime} by <@${actor}> at ${nowIso()}`)
            });
          } else {
            await slackClient.chat.postMessage({
              channel: updatedSession.channelId,
              text: slackEphemeralText(`Input queued for ${updatedSession.runtime} by <@${actor}> at ${nowIso()}`)
            });
          }
        }
      } finally {
        activeRuns.delete(session.sessionId);
      }
    });
  }

  async function bindSessionToCanvasUrl(session: SessionRecord, actor: string, text: string): Promise<boolean> {
    const parsed = parseSlackCanvasUrl(text);
    if (!parsed || parsed.teamId !== session.teamId || session.taskConfig.homeKind !== "canvas" || !slackClient.apiCall) {
      return false;
    }
    const canvases = await listSlackChannelCanvases(
      { channelId: session.channelId },
      {
        apiCall: slackClient.apiCall.bind(slackClient)
      }
    );
    const selectedCanvas = canvases.find((canvas) => canvas.canvasId === parsed.canvasId);
    if (!selectedCanvas) {
      await postThreadReplyWithFallback({
        sessionId: session.sessionId,
        channel: session.channelId,
        threadTs: session.threadTs,
        text: `Canvas \`${parsed.canvasId}\` is not attached to this channel.`
      });
      return true;
    }

    const nextTaskSource: SessionTaskSource = {
      kind: "registered_board",
      provider: session.taskConfig.provider,
      registration: "session_instantiation",
      board: {
        kind: "canvas",
        id: selectedCanvas.canvasId,
        label: normalizeTaskHomeLabel(selectedCanvas.label)
      }
    };

    await system.store.updateSession(session.sessionId, {
      taskConfig: {
        ...session.taskConfig,
        homeLabel: normalizeTaskHomeLabel(selectedCanvas.label)
      },
      taskSource: nextTaskSource,
      slackCanvas: {
        canvasId: selectedCanvas.canvasId,
        channelUrl: slackChannelCanvasUrl(session),
        lastSyncedAt: session.slackCanvas?.lastSyncedAt ?? null,
        lastSyncError: null
      }
    });
    const refreshed = system.sessionStatus(session.sessionId);
    await postThreadReplyWithFallback({
      sessionId: refreshed.sessionId,
      channel: refreshed.channelId,
      threadTs: refreshed.threadTs,
      text: [
        "Task board updated for this session.",
        `canvas: \`${selectedCanvas.label}\``,
        `slack canvas id: \`${selectedCanvas.canvasId}\``,
        "Slack canvas is now the only task source for this session."
      ].join("\n")
    });
    await system.sendInput(
      refreshed.sessionId,
      await injectSlackTurnReplyReminder(
        refreshed,
        [
          "The shared task board for this session was updated from a Slack canvas URL.",
          `Use the mounted \`hero-task\` MCP server to re-read the board \`${normalizeTaskHomeLabel(selectedCanvas.label)}\` now, then continue using it as canonical memory.`,
          `Do not ask the user to repeat the canvas URL.`
        ].join("\n")
      )
    );
    return true;
  }

  async function handleBlockAction(args: { action: SlackActionPayload; userId: string }): Promise<void> {
    const { action, userId } = args;
    const actionId = action.action_id;
    const value = action.value ?? "";
    if (
      (
        actionId !== "hero_approve" &&
        actionId !== "hero_deny" &&
        actionId !== "hero_choose" &&
        actionId !== "hero_request_reply" &&
        actionId !== "hero_plan_approve" &&
        actionId !== "hero_plan_changes_requested" &&
        actionId !== "hero_plan_continue"
      ) ||
      !value
    ) {
      return;
    }
    const [sessionId, interactionId, optionId] = value.split(":");
    if (!sessionId) {
      return;
    }
    if (actionId === "hero_request_reply") {
      let session: SessionRecord;
      try {
        session = system.sessionStatus(sessionId);
      } catch {
        return;
      }
      await processThreadInput(session, userId, REQUEST_REPLY_PROMPT);
      return;
    }
    await queue.run(sessionId, async () => {
      let session: SessionRecord;
      try {
        session = system.sessionStatus(sessionId);
      } catch {
        return;
      }
      if (!interactionId) {
        return;
      }
      const isPlanReviewAction = actionId === "hero_plan_approve" || actionId === "hero_plan_changes_requested" || actionId === "hero_plan_continue";
      if (isPlanReviewAction) {
        const artifactId = interactionId;
        const revision = Number.parseInt(optionId ?? "", 10);
        const pending = session.pendingPlanReview;
        if (!pending || pending.artifactId !== artifactId || pending.revision !== revision) {
          const reason = !pending
            ? "No plan review is currently pending for this session."
            : `This plan review button is stale. Current artifact revision: ${pending.artifactId}:${pending.revision}.`;
          await system.recordSystemNote(
            sessionId,
            "planning_review.stale_action",
            `${actionId} ignored for ${artifactId}:${optionId ?? ""} by ${userId}\n\n${reason}`,
            {
              "hero.event": "planning_review.stale_action",
              "hero.actor": userId,
              "hero.action_id": actionId,
              "hero.artifact_id": artifactId,
              "hero.requested_revision": Number.isFinite(revision) ? revision : "",
              "hero.current_artifact_id": pending?.artifactId ?? "",
              "hero.current_revision": pending?.revision ?? ""
            }
          );
          await slackClient.chat.postMessage({
            channel: session.channelId,
            text: "Plan review action was ignored because this Slack action is no longer current. Use the latest prompt in the channel."
          });
          if (pending) {
            await markPendingPlanReviewHandled(session, pending, "stale", userId);
          }
          return;
        }
        const decision =
          actionId === "hero_plan_approve"
            ? "approved"
            : actionId === "hero_plan_changes_requested"
              ? "changes_requested"
              : "continued";
        const currentArtifact = session.planningArtifact;
        const canvasId = resolveBoundSlackCanvasId(session);
        if (!currentArtifact || !canvasId) {
          return;
        }
        const reviewedAt = nowIso();
        const nextArtifact: SessionPlanningArtifactState = {
          ...currentArtifact,
          status: decision,
          fingerprint: planningArtifactFingerprint({
            artifactId: currentArtifact.artifactId,
            revision: currentArtifact.revision,
            status: decision,
            title: currentArtifact.summary.title,
            summary: currentArtifact.summary.summary,
            requestedBy: currentArtifact.summary.requestedBy,
            requestedAt: currentArtifact.summary.requestedAt,
            reviewerId: userId,
            reviewedAt,
            lastAction: decision
          }),
          canvasId,
          summary: {
            ...currentArtifact.summary,
            reviewerId: userId,
            reviewedAt,
            lastAction: decision
          }
        };
        await system.recordSystemNote(
          sessionId,
          "planning_review.decision",
          `${decision} by ${userId}\n\nartifact: ${artifactId}\nrevision: ${revision}`,
          {
            "hero.event": "planning_review.decision",
            "hero.actor": userId,
            "hero.action_id": actionId,
            "hero.artifact_id": artifactId,
            "hero.revision": revision,
            "hero.decision": decision
          }
        );
        const readResult = await readBoundSlackCanvas({
          label: normalizeTaskHomeLabel(session.taskConfig.homeLabel),
          env: {
            ...process.env,
            HERO_TASK_SLACK_CANVAS_ID: canvasId
          },
          client: canvasSyncClient(slackClient) ?? undefined
        });
        const parsedArtifact = parseManagedPlanningArtifactMarkdown(readResult.markdown).artifact;
        if (!parsedArtifact || parsedArtifact.artifactId !== artifactId || parsedArtifact.revision !== revision) {
          await system.recordSystemNote(
            sessionId,
            "planning_review.stale_canvas_revision",
            `Rejected stale planning review action for ${artifactId}:${revision} by ${userId}.`,
            {
              "hero.event": "planning_review.stale_canvas_revision",
              "hero.actor": userId,
              "hero.artifact_id": artifactId,
              "hero.revision": revision
            }
          );
          await slackClient.chat.postMessage({
            channel: session.channelId,
            text: "Plan review action was ignored because the canvas artifact revision is no longer current. Use the latest prompt in the channel."
          });
          await markPendingPlanReviewHandled(session, pending, "stale", userId);
          return;
        }
        const artifactMarkdown = [
          "<!-- hero-plan-block:start -->",
          "## Plan Review",
          `Artifact ID: ${parsedArtifact.artifactId}`,
          `Revision: ${parsedArtifact.revision}`,
          `Status: ${decision}`,
          `Title: ${parsedArtifact.title ?? "None"}`,
          `Summary: ${parsedArtifact.summary ?? "None"}`,
          `Requested By: ${parsedArtifact.requestedBy ?? "None"}`,
          `Requested At: ${parsedArtifact.requestedAt ?? "None"}`,
          `Reviewer: ${userId}`,
          `Reviewed At: ${reviewedAt}`,
          `Last Action: ${decision}`,
          "<!-- hero-plan-block:end -->"
        ].join("\n");
        const nextMarkdown = readResult.markdown.replace(/<!-- hero-plan-block:start -->[\s\S]*?<!-- hero-plan-block:end -->/, artifactMarkdown);
        if (canvasSyncClient(slackClient)) {
          await slackClient.apiCall?.("canvases.edit", {
            canvas_id: canvasId,
            changes: [
              {
                operation: "replace",
                document_content: {
                  type: "markdown",
                  markdown: nextMarkdown
                }
              }
            ]
          });
        }
        await markPendingPlanReviewHandled(session, pending, decision, userId);
        const updated = await system.setPlanningReviewState({
          sessionId,
          planningArtifact: nextArtifact,
          pendingPlanReview: null,
          status: "running"
        });
        const continuationDecision = decision === "continued" ? "continue" : decision;
        const continuationPrompt = [
          "Planning review action was recorded in /hero.",
          "Re-read the current planning artifact through the mounted hero-task MCP server before doing anything else.",
          "Use hero_get_planning_artifact for the current state and trust the MCP artifact over transcript memory.",
          `Latest review decision: ${continuationDecision}.`,
          `Artifact ID: ${nextArtifact.artifactId}.`,
          `Revision: ${nextArtifact.revision}.`,
          `Status: ${nextArtifact.status}.`,
          "After re-reading the artifact, continue the same tmux-backed session from that state."
        ].join("\n");
        await system.sendInput(updated.sessionId, continuationPrompt);
        return;
      }
      const pending = session.pendingInteraction;
      if (!pending || pending.interactionId !== interactionId) {
        const reason = !pending
          ? "No approval is currently pending for this session."
          : `This approval button is stale. Current approval id: ${pending.interactionId}.`;
        await system.recordSystemNote(
          sessionId,
          "interaction.stale_action",
          `${actionId} ignored for ${interactionId} by ${userId}\n\n${reason}`,
          {
            "hero.event": "interaction.stale_action",
            "hero.actor": userId,
            "hero.action_id": actionId,
            "hero.requested_interaction_id": interactionId,
            "hero.current_interaction_id": pending?.interactionId ?? ""
          }
        );
        await slackClient.chat.postMessage({
          channel: session.channelId,
          text: `${actionId === "hero_deny" ? "Deny" : actionId === "hero_approve" ? "Approve" : "Choice"} was ignored because this Slack action is no longer current. Use the latest prompt in the channel.`
        });
        if (pending) {
          await markPendingInteractionHandled(session, pending, "stale", userId);
        }
        return;
      }
      const chosenOption = pending.kind === "choice" ? pending.options.find((option) => option.id === optionId) : null;
      const approved = actionId === "hero_approve" || (actionId === "hero_choose" && Boolean(chosenOption));
      await system.recordInteractionDecision(
        sessionId,
        userId,
        pending.kind === "choice" ? `choose:${chosenOption?.id ?? "unknown"}` : approved ? "approve" : "deny"
      );
      await markPendingInteractionHandled(
        session,
        pending,
        approved ? "done" : "denied",
        userId,
        chosenOption ? `\`${chosenOption.label}\`` : undefined
      );
      const updated = await system.clearPendingInteraction(sessionId, "running");
      const injectedInput =
        pending.kind === "choice"
          ? chosenOption?.input
          : approved
            ? pending.approvalInput
            : pending.denyInput;
      if (!injectedInput) {
        return;
      }
      const nextSession = await system.sendInput(updated.sessionId, await injectSlackTurnReplyReminder(updated, injectedInput));
      const { captured, reply, replyImages, replyVideos, pendingInteraction } = await collectAssistantOutput(nextSession);
      if (pendingInteraction) {
        const pendingSession = await system.setPendingInteraction(nextSession.sessionId, pendingInteraction);
        await postPendingInteraction(pendingSession, pendingSession.pendingInteraction ?? pendingInteraction);
        return;
      }
      const combined = runtimeAdapter(nextSession.runtime).supportsQueuedTurns()
        ? captured.length === 0 && hasReplyContent(reply, replyImages, replyVideos)
          ? reply
          : ""
        : hasReplyContent(reply, replyImages, replyVideos)
          ? reply
          : (await system.runtimeRegistry.get(nextSession.runtime).renderSlackReply(nextSession, captured)).trim();
      const deliveredImages = hasReplyContent(reply, replyImages, replyVideos) ? replyImages : [];
      const deliveredVideos = hasReplyContent(reply, replyImages, replyVideos) ? replyVideos : [];
      const replyState = {
        turnId: `action_${now()}`,
        replyNumber: (nextSession.slackReplyCounter ?? 0) + 1,
        updateNumber: 1,
        actor: userId,
        input: injectedInput,
        autoRequestMissingReply: false,
        placeholderTs: null,
        dispatched: true,
        status: "pending" as const,
        sawStructuredEvent: false,
        finalReplyDelivered: false,
        finalReplyText: null,
        finalReplyImages: [],
        finalReplyVideos: [],
        lastProgressText: null,
        lastProgressPostedAt: null,
        progressHistory: [],
        progressCount: 0
      };
      if (hasReplyContent(combined, deliveredImages, deliveredVideos)) {
        replyState.updateNumber += 1;
        const deliveredText = combined.trim() ? formatSlackDelivery(nextSession, combined) : "";
        const rootTs = await deliverChannelReply(
          nextSession,
          nextSession.channelId,
          deliveredText,
          replyState,
          undefined,
          deliveredImages,
          deliveredVideos
        );
        await uploadReplyMedia(nextSession, deliveredImages, deliveredVideos, rootTs);
        await system.recordAssistantReply(nextSession.sessionId, auditReplyText(combined || deliveredText, deliveredImages, deliveredVideos), {
          images: deliveredImages,
          videos: deliveredVideos
        });
      } else if (runtimeAdapter(nextSession.runtime).supportsQueuedTurns()) {
        replyState.updateNumber = 2;
        await postNoReplyPrompt(nextSession, userId, replyState);
      }
      const run = activeRuns.get(sessionId);
      if (runtimeAdapter(nextSession.runtime).supportsQueuedTurns() && run?.turns.at(-1)?.status === "blocked") {
        run.turns.pop();
        if (run.turns.length === 0) {
          activeRuns.delete(sessionId);
        } else {
          void drainProviderQueuedTurns(sessionId);
        }
        void persistLatestTurnState(sessionId);
      }
    });
  }

  async function registerAndStartChannelSession(
    command: HeroCommandPayload,
    client: SlackWebClientLike,
    cwd: string,
    runtime: RuntimeId = defaultRuntime,
    sandboxProfile: SandboxProfileId = "operator",
    taskConfig: SessionRecord["taskConfig"] = {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    options: {
      forceFresh?: boolean;
      taskSource?: SessionTaskSource | null;
      slackCanvas?: SessionSlackCanvasState | null;
    } = {}
  ): Promise<SessionRecord> {
    const resolvedTaskConfig = await resolveTaskHomeConfigForCwd(cwd, taskConfig);
    const existing = system.store.getActiveSessionByChannel(command.channel_id);
    if (existing) {
      const sameTaskConfig = JSON.stringify(existing.taskConfig) === JSON.stringify(resolvedTaskConfig);
      if (!options.forceFresh && existing.cwd === cwd && existing.runtime === runtime && existing.sandboxProfile === sandboxProfile && sameTaskConfig) {
        return existing;
      }
      await system.destroySession(existing.sessionId);
    }
    await system.store.registerChannel(command.team_id, command.channel_id, command.user_id);
    await joinChannelIfSupported(client, command.channel_id);
    let session = await system.createSession({
      teamId: command.team_id,
      channelId: command.channel_id,
      threadTs: `${now()}.000001`,
      runtime,
      cwd,
      sandboxProfile,
      ownerUserId: command.user_id,
      taskConfig: resolvedTaskConfig,
      taskSource: options.taskSource ?? buildSessionTaskSource(resolvedTaskConfig)
    });
    if (options.slackCanvas) {
      session = await system.store.updateSession(session.sessionId, {
        slackCanvas: options.slackCanvas
      });
    }
    if (client.apiCall) {
      const slackCanvas = await ensureSlackCanvasForSession(session, {
        apiCall: client.apiCall.bind(client)
      });
      if (slackCanvas) {
        session = await system.store.updateSession(session.sessionId, {
          slackCanvas
        });
      }
    }
    await client.chat.postMessage({
      channel: command.channel_id,
      text: slackEphemeralText(`Hero is now attached to this channel.\nruntime: \`${session.runtime}\`\ncwd: \`${session.cwd}\``)
    });
    await postSessionBanner(session, client);
    return ensureSlackProtocolPrimed(session);
  }

  async function handleAutoStartCommand(args: {
    command: HeroCommandPayload;
    respond: (payload: { response_type: "ephemeral"; text: string }) => Promise<unknown>;
    client: SlackWebClientLike;
    cwd: string;
    runtime?: RuntimeId;
    sandboxProfile?: SandboxProfileId;
    taskConfig?: SessionRecord["taskConfig"];
    forceFresh?: boolean;
  }): Promise<void> {
    const { command, respond, client, cwd, runtime = defaultRuntime, sandboxProfile = "operator", taskConfig, forceFresh = true } = args;
    const reply = async (text: string): Promise<void> => {
      await respond({
        response_type: "ephemeral",
        text: slackEphemeralText(text)
      });
    };

    try {
      const requestedTaskConfig =
        taskConfig ?? {
          provider: "mcp",
          homeKind: "canvas",
          homeLabel: "Hero Tasks",
          autoCreateHome: true
        };
      let existingCanvasValue = "";
      let newCanvasLabel = requestedTaskConfig.homeLabel ?? "";
      if (requestedTaskConfig.homeKind === "canvas") {
        const exact = await findReusableTaskBoardForChannel({
          channelId: command.channel_id,
          label: requestedTaskConfig.homeLabel ?? "",
          client: client.apiCall
            ? {
                apiCall: client.apiCall.bind(client)
              }
            : null
        });
        if (exact) {
          existingCanvasValue = encodeCanvasOptionValue(exact);
          newCanvasLabel = "";
        }
      }
      const boardProvision = await provisionTaskBoard({
        command,
        client,
        taskConfig: requestedTaskConfig,
        existingCanvasValue,
        newCanvasLabel
      });
      const session = await registerAndStartChannelSession(
        command,
        client,
        cwd,
        runtime,
        sandboxProfile,
        boardProvision.taskConfig,
        {
          forceFresh,
          taskSource: boardProvision.taskSource,
          slackCanvas: boardProvision.slackCanvas
        }
      );
      const execution = system.executionRef(session);
      const canvasUrl = sessionCanvasUrl(session, execution.executionUrl);
      const taskSource = session.taskSource ?? buildSessionTaskSource(session.taskConfig);
      const canvasId = resolveBoundSlackCanvasId(session);
      await reply(
        [
          "Created a fresh test Hero session.",
          `session_id: ${session.sessionId}`,
          `runtime: ${session.runtime}`,
          `sandbox: ${session.sandboxProfile}`,
          `task_home: ${session.taskConfig.homeKind}${session.taskConfig.homeLabel ? `:${session.taskConfig.homeLabel}` : ""}`,
          `task_source: ${describeSessionTaskSource(taskSource)}`,
          ...(canvasId ? [`slack_canvas_id: ${canvasId}`] : []),
          ...(canvasUrl ? [`canvas_url: ${canvasUrl}`] : []),
          `cwd: ${session.cwd}`,
          `execution_url: ${execution.executionUrl}`
        ].join("\n")
      );
    } catch (error) {
      await reply((error as Error).message);
    }
  }

  async function handleRuntimeSlackEvent(args: {
    sessionId: string;
    token: string;
    payload: unknown;
  }): Promise<{ status: number; body: unknown }> {
    const { sessionId, token, payload } = args;
    let session: SessionRecord;
    try {
      session = system.sessionStatus(sessionId);
    } catch {
      return { status: 404, body: { error: "unknown_session" } };
    }
    if (!token || token !== session.slackSideChannelToken) {
      return { status: 403, body: { error: "invalid_token" } };
    }
    const parsed = parseRuntimeSlackEventPayload(payload);
    if (!parsed) {
      return { status: 400, body: { error: "invalid_payload" } };
    }
    if (!(await validateReplyMedia(parsed.images, parsed.videos))) {
      return { status: 400, body: { error: "invalid_attachment_path" } };
    }

    const activeRun = activeRuns.get(sessionId);
    let currentTurn = activeRun ? (nextPendingTurn(activeRun) ?? latestTurn(activeRun) ?? null) : null;
    const recoveredFromSession = !currentTurn && Boolean(session.slackReplyState);
    if (!currentTurn && session.slackReplyState) {
      currentTurn = restoreTurnState(session.slackReplyState);
      if (currentTurn.structuredReplyDeadlineAt !== null && currentTurn.structuredReplyDeadlineAt < now()) {
        currentTurn = null;
        await persistTurnState(sessionId, null);
      }
    }
    if (!currentTurn) {
      if (parsed.kind === "final") {
        const upgraded = await upgradeEmbeddedReplyMedia({
          text: parsed.text,
          images: parsed.images,
          videos: parsed.videos
        });
        const deliveredText = upgraded.text.trim() ? formatSlackDelivery(session, upgraded.text) : "";
        const messageText = slackEphemeralText(
          deliveredText || upgraded.text || defaultReplyTextForMedia(upgraded.images, upgraded.videos)
        );
        const posted = await postSlackMessageWithFallback({
          sessionId,
          channel: session.channelId,
          threadTs: session.threadTs,
          text: messageText,
          note: "slack.orphan_final_post_failed"
        });
        const rootTs = posted?.ts ?? null;
        await uploadReplyMedia(session, upgraded.images, upgraded.videos, rootTs);
        await system.recordAssistantReply(sessionId, auditReplyText(upgraded.text || deliveredText, upgraded.images, upgraded.videos), {
          images: upgraded.images,
          videos: upgraded.videos
        });
        await system.recordSystemNote(
          sessionId,
          "runtime.side_channel.orphan_final",
          `${parsed.kind}\n\n${parsed.text}`,
          {
            "hero.event": "runtime.side_channel.orphan_final",
            "hero.kind": parsed.kind
          }
        );
        return { status: 200, body: { ok: true, accepted: true, orphan: true } };
      }
      await system.recordSystemNote(
        sessionId,
        "runtime.side_channel.ignored",
        `${parsed.kind}\n\n${parsed.text}`,
        {
          "hero.event": "runtime.side_channel.ignored",
          "hero.kind": parsed.kind
        }
      );
      return { status: 202, body: { ok: true, accepted: false, reason: "no_active_run" } };
    }

    const replacingNoReplyPrompt =
      currentTurn.status === "blocked" && currentTurn.structuredReplyDeadlineAt !== null && !currentTurn.finalReplyDelivered;
    clearMissingReplyRecovery(sessionId);
    currentTurn.sawStructuredEvent = true;
    currentTurn.structuredReplyDeadlineAt = null;
    if (parsed.kind === "progress" && currentTurn.placeholderTs) {
      const currentTime = now();
      const throttled =
        currentTurn.lastProgressPostedAt !== null &&
        currentTime - currentTurn.lastProgressPostedAt < slackPolicy.progressUpdateMinIntervalMs;
      const duplicate = currentTurn.lastProgressText === parsed.text;
      if (!throttled && !duplicate) {
        currentTurn.progressCount += 1;
        currentTurn.progressHistory.push(`${currentTurn.progressCount}. ${parsed.text}`);
        if (!replacingNoReplyPrompt || currentTurn.progressCount > 1) {
          currentTurn.updateNumber += 1;
        }
        currentTurn.placeholderTs = await updateMessageWithFallback({
          sessionId: session.sessionId,
          channel: session.channelId,
          ts: currentTurn.placeholderTs,
          text: formatProgressUpdate(currentTurn.progressHistory, currentTurn.progressCount, session.runtime, currentTurn)
        });
        currentTurn.lastProgressPostedAt = currentTime;
        currentTurn.lastProgressText = parsed.text;
      }
    }
    if (parsed.kind === "final") {
      const upgraded = await upgradeEmbeddedReplyMedia({
        text: parsed.text,
        images: parsed.images,
        videos: parsed.videos
      });
      currentTurn.finalReplyText = upgraded.text;
      currentTurn.finalReplyImages = [...upgraded.images];
      currentTurn.finalReplyVideos = [...upgraded.videos];
      const replyText = currentTurn.finalReplyText ?? "";
      const replyImages = currentTurn.finalReplyImages;
      const replyVideos = currentTurn.finalReplyVideos;
      if (!replacingNoReplyPrompt) {
        currentTurn.updateNumber += 1;
      }
      const deliveredText = replyText.trim() ? formatSlackDelivery(session, replyText) : "";
      const rootTs = await deliverChannelReply(
        session,
        session.channelId,
        deliveredText,
        currentTurn,
        currentTurn.placeholderTs,
        replyImages,
        replyVideos,
        {
          forcePrefix: Boolean(activeRun) && currentTurn.status === "blocked"
        }
      );
      currentTurn.finalReplyDelivered = true;
      if (!recoveredFromSession && currentTurn.replyNumber === 1 && currentTurn.progressCount > 0 && rootTs && deliveredText.trim()) {
        await updateMessageWithFallback({
          sessionId,
          channel: session.channelId,
          ts: rootTs,
          text: slackEphemeralText(deliveredText),
          blocks: buildReplyBlocks(chunkSlackMessage(deliveredText)[0] ?? deliveredText, replyImages, replyVideos)
        });
      }
      await uploadReplyMedia(session, replyImages, replyVideos, rootTs);
      await system.recordAssistantReply(sessionId, auditReplyText(replyText || deliveredText, replyImages, replyVideos), {
        images: replyImages,
        videos: replyVideos
      });
      if (activeRun) {
        activeRun.turns = activeRun.turns.filter((turn) => turn.turnId !== currentTurn?.turnId);
        if (activeRun.turns.length === 0) {
          activeRuns.delete(sessionId);
        }
      }
      await persistTurnState(sessionId, null);
      scheduleCodexPlaceholderScan(sessionId, currentTurn.input);
      await system.recordSystemNote(
        sessionId,
        "runtime.side_channel",
        `${parsed.kind}\n\n${parsed.text}`,
        {
          "hero.event": "runtime.side_channel",
          "hero.kind": parsed.kind
        }
      );
      return { status: 200, body: { ok: true, accepted: true } };
    }

    if (activeRun) {
      await persistLatestTurnState(sessionId);
    } else {
      await persistTurnState(sessionId, currentTurn);
    }

    await system.recordSystemNote(
      sessionId,
      "runtime.side_channel",
      `${parsed.kind}\n\n${parsed.text}`,
      {
        "hero.event": "runtime.side_channel",
        "hero.kind": parsed.kind
      }
    );

    return { status: 200, body: { ok: true, accepted: true } };
  }

  function sessionNeedsNewSetup(session: SessionRecord): boolean {
    return session.status === "degraded" || session.status === "error" || session.lastError === "tmux session missing";
  }

  async function ensureSessionUsable(session: SessionRecord): Promise<boolean> {
    if (!sessionNeedsNewSetup(session)) {
      return true;
    }
    await handleSessionRuntimeFailure({
      sessionId: session.sessionId,
      detail: session.lastError ?? "tmux session missing",
      requiresNewSetup: true
    });
    return false;
  }

  async function handleSessionRuntimeFailure(args: {
    sessionId: string;
    detail: string;
    requiresNewSetup?: boolean;
  }): Promise<void> {
    let session: SessionRecord;
    try {
      session = system.sessionStatus(args.sessionId);
    } catch {
      return;
    }
    if (session.runtimeCrashNotifiedAt) {
      return;
    }
    const requiresNewSetup = args.requiresNewSetup !== false;
    await postRuntimeFailureNotice(session, args.detail, requiresNewSetup);
    const run = activeRuns.get(session.sessionId);
    if (run) {
      run.turns = [];
      activeRuns.delete(session.sessionId);
    }
    await system.store.updateSession(session.sessionId, {
      slackReplyState: null,
      runtimeCrashNotifiedAt: nowIso()
    });
    await system.recordSystemNote(
      session.sessionId,
      "runtime.crash_notified",
      runtimeFailureSlackText(session, args.detail, requiresNewSetup),
      {
        "hero.event": "runtime.crash_notified",
        "hero.requires_new_setup": requiresNewSetup
      }
    );
    // Auto-close the session so it stops accepting new turns. The tmux pane is already
    // gone by the time we get here; system.destroySession is idempotent on a missing
    // pane (tmux.destroySession checks hasSession first), so this just marks the
    // session record `closed` and emits the audit event.
    try {
      await system.destroySession(session.sessionId);
    } catch {
      try {
        await system.store.setStatus(session.sessionId, "closed");
      } catch {
        // session record was already removed — nothing more to do
      }
    }
  }

  async function handleCommand(args: {
    command: HeroCommandPayload;
    respond: (payload: { response_type: "ephemeral"; text: string }) => Promise<unknown>;
    client: SlackWebClientLike;
  }): Promise<void> {
    const { command, respond, client } = args;
    const reply = async (text: string): Promise<void> => {
      await respond({
        response_type: "ephemeral",
        text: slackEphemeralText(text)
      });
    };
    const parts = command.text.trim().split(/\s+/).filter(Boolean);
    const subcommand = (parts[0] ?? "help").toLowerCase();
    const rest = parts.slice(1);
    const threadTs = command.thread_ts;

    try {
      switch (subcommand) {
        case "help":
        case "": {
          if (!command.trigger_id || !client.views) {
            await reply(
              [
                "`/hero register`",
                "`/hero status`",
                "`/hero sessions`",
                "`/hero continue [message] [--hours N --interval-hours N|--interval-minutes N] [--inspect|--extend-hours N|--shorten-hours N|--cancel]`",
                "`/hero clear`",
                "`/hero doctor`",
                "`/hero capture`",
                "`/hero stop`",
                "`/hero end`",
                "`/hero host`"
              ].join("\n")
            );
            return;
          }
          const existing = findSession(command.channel_id, threadTs);
          const fallback = await openSlackView(
            client,
            command.trigger_id,
            existing
              ? await buildContinueLoopView({
                  sessionId: existing.sessionId,
                  actor: command.user_id
                })
              : await buildHeroControlView({
                  teamId: command.team_id,
                  channelId: command.channel_id,
                  actor: command.user_id
                }),
            existing
              ? "Slack could not open the continue form. Try `/hero continue keep going --hours 2 --interval-minutes 20` or use the session URL form."
              : "Slack could not open the register form. Try `/hero register` again or use the website session controls."
          );
          if (fallback) {
            await reply(fallback);
            return;
          }
          return;
        }
        case "register": {
          if (!command.trigger_id || !client.views) {
            await reply("Missing Slack trigger id for the repo picker.");
            return;
          }
          const fallback = await openSlackView(
            client,
            command.trigger_id,
            await buildHeroControlView({
              teamId: command.team_id,
              channelId: command.channel_id,
              actor: command.user_id
            }),
            "Slack could not open the register form. Try `/hero register` again or use the website session controls."
          );
          if (fallback) {
            await reply(fallback);
            return;
          }
          return;
        }
        case "start": {
          const session = await registerAndStartChannelSession(command, client, process.cwd());
          const execution = system.executionRef(session);
          await reply(`Hero is already channel-bound here.\nsession_id: ${session.sessionId}\nexecution_url: ${execution.executionUrl}\nexecution_target: ${execution.executionTarget}`);
          return;
        }
        case "status": {
          const session = findSession(command.channel_id, threadTs ?? rest[0]);
          if (!session) {
            await reply("No active hero session in this channel.");
            return;
          }
          const doctor = await system.doctor();
          const readiness = evaluateDoctorChecks(doctor);
          await reply(
            [
              `status: ${session.status}`,
              `health: ${readiness.ok ? "ok" : "degraded"}`,
              `runtime: ${session.runtime}`,
              `cwd: ${session.cwd}`,
              `sandbox: ${session.sandboxProfile}`,
              `session_id: ${session.sessionId}`,
              `execution_url: ${system.executionRef(session).executionUrl}`,
              `execution_target: ${system.executionRef(session).executionTarget}`,
              `last_error: ${session.lastError ?? "none"}`,
              ...(readiness.ok ? [] : [`failing_checks: ${readiness.failingChecks.join(", ")}`])
            ].join("\n")
          );
          return;
        }
        case "sessions": {
          const sessions = system.store.listChannelSessions(command.channel_id);
          await reply(
            sessions.length
              ? sessions.map((session) => `${session.threadTs} | ${session.runtime} | ${session.status} | ${session.sessionId} | ${system.executionRef(session).executionUrl}`).join("\n")
              : "No hero sessions in this channel."
          );
          return;
        }
        case "continue": {
          const session = findSession(command.channel_id, threadTs);
          if (!session) {
            await reply("No active hero session in this channel.");
            return;
          }
          if (!(await ensureSessionUsable(session))) {
            await reply("The previous tmux session crashed. A fresh `/hero` setup is required for this channel.");
            return;
          }
          if (rest.length === 0 && !threadTs && command.trigger_id && client.views) {
            const fallback = await openSlackView(
              client,
              command.trigger_id,
              await buildContinueLoopView({
                sessionId: session.sessionId,
                actor: command.user_id
              }),
              "Slack could not open the continue form. Try `/hero continue keep going --hours 2 --interval-minutes 20` or `/hero continue --inspect`."
            );
            if (fallback) {
              await reply(fallback);
              return;
            }
            return;
          }
          const continueArgs = parseContinueArgs(rest);
          const result = await handleContinueRequest({
            sessionId: session.sessionId,
            actor: command.user_id,
            message: continueArgs.message,
            awaitQueuedDrain: true,
            hours: continueArgs.hours,
            intervalMinutes: continueArgs.intervalMs === null ? null : Math.round(continueArgs.intervalMs / 60_000),
            cancel: continueArgs.cancel,
            inspect: continueArgs.inspect || (rest.length === 0 && Boolean(session.continueLoop)),
            extendHours: continueArgs.extendHours,
            shortenHours: continueArgs.shortenHours
          });
          await reply(result.text);
          return;
        }
        case "clear": {
          const session = findSession(command.channel_id, threadTs ?? rest[0]);
          if (!session) {
            await reply("No active hero session in this channel.");
            return;
          }
          if (!(await ensureSessionUsable(session))) {
            await reply("The previous tmux session crashed. A fresh `/hero` setup is required for this channel.");
            return;
          }
          await queue.run(session.sessionId, async () => {
            await clearSessionThreadState(session.sessionId);
            const cleared = await system.sendInput(session.sessionId, "/clear");
            await system.recordSystemNote(
              cleared.sessionId,
              "session.clear",
              "Sent /clear to tmux and reset the Hero-side transcript/reply view state.",
              {
                "hero.event": "session.clear",
                "hero.tmux_target": cleared.tmuxTarget
              }
            );
          });
          await reply(`Cleared the current thread for session ${session.sessionId}. Sent \`/clear\` through tmux and reset Hero's local transcript/reply state.`);
          return;
        }
        case "doctor":
        case "health": {
          const session = findSession(command.channel_id, threadTs ?? rest[0]);
          if (session) {
            await reply(buildSessionDoctorReport(session));
            return;
          }
          await reply((await system.doctor()).join("\n"));
          return;
        }
        case "capture": {
          const session = findSession(command.channel_id, threadTs ?? rest[0]);
          if (!session) {
            await reply("No active hero session in this channel.");
            return;
          }
          const captured = await system.captureTranscript(session.sessionId);
          await reply(captured.length ? captured.map((chunk) => chunk.normalizedText).join("\n\n").slice(0, 3900) : "No new transcript output.");
          return;
        }
        case "stop": {
          const session = findSession(command.channel_id, threadTs ?? rest[0]);
          if (!session) {
            await reply("No active hero session in this channel.");
            return;
          }
          await system.stopSession(session.sessionId);
          await reply("Hero session paused.");
          return;
        }
        case "end": {
          const session = findSession(command.channel_id, threadTs ?? rest[0]);
          if (!session) {
            await reply("No active hero session in this channel.");
            return;
          }
          await system.destroySession(session.sessionId);
          await reply("Hero session closed.");
          return;
        }
        case "host":
          if (!isAdmin(command.user_id)) {
            await reply("Admin only.");
            return;
          }
          await reply(`Host configured for http://127.0.0.1:${system.config.websitePort}\nSession execution URLs follow /sessions/<sessionId>.`);
          return;
        default:
          await reply(
            [
              "`/hero register`",
              "`/hero status`",
              "`/hero sessions`",
              "`/hero continue [message] [--hours N --interval-hours N|--interval-minutes N] [--inspect|--extend-hours N|--shorten-hours N|--cancel]`",
              "`/hero doctor`",
              "`/hero capture`",
              "`/hero stop`",
              "`/hero end`",
              "`/hero host`"
            ].join("\n")
          );
      }
    } catch (error) {
      await reply((error as Error).message);
    }
  }

  async function handleViewSubmission(args: {
    payload: ViewSubmissionPayload;
    client: SlackWebClientLike;
  }): Promise<{ response_action: "errors"; errors: Record<string, string> } | void> {
    const { payload, client } = args;
    let metadata:
      | { teamId: string; channelId: string; actor: string }
      | { sessionId: string; actor: string };
    try {
      metadata = JSON.parse(payload.view.private_metadata ?? "") as { teamId: string; channelId: string; actor: string } | { sessionId: string; actor: string };
    } catch {
      return {
        response_action: "errors",
        errors: {
          repo: "Invalid modal state. Re-run `/hero register`."
        }
      };
    }

    const values = payload.view.state?.values;
    if (payload.view.callback_id === "hero_continue_loop") {
      const sessionId = "sessionId" in metadata ? metadata.sessionId : "";
      if (!sessionId) {
        return {
          response_action: "errors",
          errors: {
            prompt: "Invalid modal state. Re-run `/hero continue`."
          }
        };
      }
      const prompts = await inputGetContinuePrompts();
      const selectedPromptId = stringValue(values?.saved_prompt?.saved_prompt_select?.selected_option?.value).trim();
      const selectedPromptText = prompts.find((prompt) => prompt.id === selectedPromptId)?.text ?? "";
      const prompt = stringValue(values?.prompt?.prompt_input?.value).trim() || selectedPromptText;
      const hoursRaw = stringValue(values?.hours?.hours_input?.value).trim();
      const intervalRaw = stringValue(values?.interval_minutes?.interval_minutes_input?.value).trim();
      const hours = Number(hoursRaw);
      const intervalMinutes = Number(intervalRaw);

      if (!prompt) {
        return {
          response_action: "errors",
          errors: {
            prompt: "Enter a prompt or choose a saved prompt."
          }
        };
      }
      if (!Number.isFinite(hours) || hours <= 0) {
        return {
          response_action: "errors",
          errors: {
            hours: "Enter a positive number of hours."
          }
        };
      }
      if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) {
        return {
          response_action: "errors",
          errors: {
            interval_minutes: "Enter a positive interval in minutes."
          }
        };
      }
      const actor = payload.user?.id ?? ("actor" in metadata ? metadata.actor : "slack");
      let session: SessionRecord;
      try {
        session = system.sessionStatus(sessionId);
      } catch {
        return {
          response_action: "errors",
          errors: {
            prompt: "This session is no longer active. Re-run `/hero register` first."
          }
        };
      }
      void (async () => {
        try {
          if (input.rememberContinuePrompt) {
            await input.rememberContinuePrompt(prompt);
          }
          await handleContinueRequest({
            sessionId,
            actor,
            message: prompt,
            hours,
            intervalMinutes
          });
        } catch (error) {
          await slackClient.chat.postMessage({
            channel: session.channelId,
            text: `Could not queue continue loop: ${(error as Error).message}`
          });
        }
      })();
      return;
    }

    const registerMetadata = "channelId" in metadata && "teamId" in metadata ? metadata : null;
    if (!registerMetadata) {
      return {
        response_action: "errors",
        errors: {
          repo: "Invalid modal state. Re-run `/hero register`."
        }
      };
    }

    const selectedRepoPath = stringValue(values?.repo?.repo_select?.selected_option?.value);
    const subpath = stringValue(values?.subpath?.subpath_input?.value);
    const runtimeValue = stringValue(values?.runtime?.runtime_select?.selected_option?.value);
    const sandboxValue = stringValue(values?.sandbox?.sandbox_select?.selected_option?.value);
    const taskHomeValue = stringValue(values?.task_home?.task_home_select?.selected_option?.value);
    const existingTaskCanvasValue = stringValue(values?.task_canvas_existing?.task_canvas_existing_select?.selected_option?.value);
    const taskCanvasValue = stringValue(values?.task_canvas?.task_canvas_input?.value);
    const existingTaskCanvas = decodeCanvasOptionValue(existingTaskCanvasValue);
    const existingTaskHomeLabelForParse = taskCanvasValue.trim() ? "" : (existingTaskCanvas?.label ?? existingTaskCanvasValue);

    let resolved: { label: string; cwd: string; runtime: RuntimeId; sandboxProfile: SandboxProfileId; taskConfig: SessionRecord["taskConfig"] };
    try {
      const parsed = parseHeroControlSelection({
        selectedRepoPath,
        subpath,
        runtime: runtimeValue,
        sandboxProfile: sandboxValue,
        taskHomeKind: taskHomeValue,
        existingTaskHomeLabel: existingTaskHomeLabelForParse,
        taskHomeLabel: taskCanvasValue,
        defaultRuntime
      });
      resolved = {
        label: parsed.label,
        cwd: resolveRepoCwd(parsed.repoPath, subpath).cwd,
        runtime: parsed.runtime,
        sandboxProfile: parsed.sandboxProfile,
        taskConfig: parsed.taskConfig
      };
      await assertUsableRepo(resolved.cwd);
    } catch (error) {
      const message = (error as Error).message;
      return {
        response_action: "errors",
        errors: {
          [message === "Choose a repo."
            ? "repo"
            : message.startsWith("Unsupported runtime")
              ? "runtime"
              : message.startsWith("Unsupported sandbox profile")
                ? "sandbox"
                : message.startsWith("Unsupported task home")
                  ? "task_home"
                : subpath.trim()
                  ? "subpath"
                  : "repo"]: message
        }
      };
    }

    const command = {
      text: "register",
      channel_id: registerMetadata.channelId,
      team_id: payload.team?.id ?? registerMetadata.teamId,
      user_id: payload.user?.id ?? metadata.actor
    };
    const boardProvision = await provisionTaskBoard({
      command,
      client,
      taskConfig: resolved.taskConfig,
      existingCanvasValue: existingTaskCanvasValue,
      newCanvasLabel: taskCanvasValue
    });
    const session = await registerAndStartChannelSession(
      command,
      client,
      resolved.cwd,
      resolved.runtime,
      resolved.sandboxProfile,
      boardProvision.taskConfig,
      {
        taskSource: boardProvision.taskSource,
        slackCanvas: boardProvision.slackCanvas
      }
    );
    const taskSource = session.taskSource ?? buildSessionTaskSource(session.taskConfig);
    const canvasId = resolveBoundSlackCanvasId(session);
    await slackClient.chat.postMessage({
      channel: registerMetadata.channelId,
      text: `Repo selected: \`${resolved.label}\`\nruntime: \`${session.runtime}\`\nsandbox: \`${session.sandboxProfile}\`\ntasks: \`${session.taskConfig.homeKind}${session.taskConfig.homeLabel ? `:${session.taskConfig.homeLabel}` : ""}\`\ntask source: \`${describeSessionTaskSource(taskSource)}\`\n${canvasId ? `slack canvas id: \`${canvasId}\`\n` : ""}${sessionCanvasUrl(session, system.executionRef(session).executionUrl) ? `slack canvas url: ${sessionCanvasUrl(session, system.executionRef(session).executionUrl)}\n` : ""}cwd: \`${session.cwd}\``
    });
    if (boardProvision.warning) {
      await slackClient.chat.postMessage({
        channel: registerMetadata.channelId,
        text: boardProvision.warning
      });
    }
  }

  async function handleAppMention(args: { event: HeroEventPayload; body: { event_id?: string } }): Promise<void> {
    const { event, body } = args;
    if (typeof event.text !== "string" || typeof event.user !== "string") {
      return;
    }
    if (body.event_id && !(await system.store.markEventProcessed(body.event_id))) {
      return;
    }
    const session = findSession(event.channel, event.thread_ts);
    if (!session) {
      return;
    }
    if (!(await ensureSessionUsable(session))) {
      return;
    }
    if (typeof event.text === "string" && (await bindSessionToCanvasUrl(session, event.user, event.text))) {
      return;
    }
    await processThreadInput(session, event.user, await buildInboundSlackTurnInput(session, event), {
      awaitQueuedDrain: true,
      autoRequestMissingReply: true
    });
  }

  async function handleMessage(args: { event: HeroEventPayload; body: { event_id?: string } }): Promise<void> {
    const { event, body } = args;
    if (!isSupportedUserMessageSubtype(event.subtype) || typeof event.user !== "string") {
      return;
    }
    if (typeof event.text !== "string" && (!Array.isArray(event.files) || event.files.length === 0)) {
      return;
    }
    if (body.event_id && !(await system.store.markEventProcessed(body.event_id))) {
      return;
    }
    const session = findSession(event.channel, event.thread_ts);
    if (!session) {
      return;
    }
    if (!(await ensureSessionUsable(session))) {
      return;
    }
    if (typeof event.text === "string" && (await bindSessionToCanvasUrl(session, event.user, event.text))) {
      return;
    }
    await processThreadInput(session, event.user, await buildInboundSlackTurnInput(session, event), {
      awaitQueuedDrain: true,
      autoRequestMissingReply: true
    });
  }

  async function handleSessionInput(args: {
    sessionId: string;
    actor: string;
    input: string;
  }): Promise<void> {
    let session = system.sessionStatus(args.sessionId);
    if (!(await ensureSessionUsable(session))) {
      return;
    }
    if (session.pendingInteraction) {
      await system.recordInteractionDecision(args.sessionId, args.actor, `manual:${session.pendingInteraction.kind}`);
      session = await system.clearPendingInteraction(args.sessionId, "running");
    }
    await processThreadInput(session, args.actor, args.input, { awaitQueuedDrain: true });
  }

  return {
    handleCommand,
    handleAutoStartCommand,
    handleViewSubmission,
    handleContinueRequest,
    handleAppMention,
    handleMessage,
    handleSessionInput,
    handleBlockAction,
    handleRuntimeSlackEvent,
    handleSessionRuntimeFailure
  };
}
