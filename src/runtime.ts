import process from "node:process";
import { fileURLToPath } from "node:url";

import { buildSessionTaskSource, resolveBoundSlackCanvasId } from "./taskSource.js";
import type {
  HeroConfig,
  PendingInteraction,
  RuntimeHeartbeat,
  RuntimeId,
  RuntimeLaunchSpec,
  RuntimeProviderCommandConfig,
  SessionRecord
} from "./types.js";
import type { SandboxPolicyEngine } from "./sandbox.js";
import type { TmuxSessionManager } from "./tmux.js";
import type { StoredTranscriptChunk } from "./transcript.js";
import { normalizeTaskHomeLabel } from "./taskHome.js";
import { createId, nowIso } from "./utils.js";

const HERO_TASK_MCP_SERVER_PATH = fileURLToPath(new URL("./taskMcpServer.ts", import.meta.url));
const HERO_TSX_LOADER_PATH = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function unwrapSlackUserRequest(input: string | null | undefined): string {
  const text = input?.trim() ?? "";
  if (!text) {
    return "";
  }
  const marker = "\nUser request:\n";
  const markerIndex = text.lastIndexOf(marker);
  if (markerIndex === -1) {
    return text;
  }
  return text.slice(markerIndex + marker.length).trim();
}

function inputCandidates(input: string | null | undefined): string[] {
  const candidates = [input?.trim() ?? "", unwrapSlackUserRequest(input)]
    .map((value) => normalizeWhitespace(value))
    .filter(Boolean);
  return [...new Set(candidates)];
}

function readPromptBlock(lines: string[], startIndex: number): { text: string; endIndex: number } {
  const collected: string[] = [];
  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (i === startIndex) {
      collected.push(trimmed.replace(/^›\s*/, ""));
      continue;
    }
    if (!trimmed) {
      return { text: collected.join(" "), endIndex: i - 1 };
    }
    if (/^•\s/.test(trimmed) || /^›\s/.test(trimmed) || isCodexChromeLine(line)) {
      return { text: collected.join(" "), endIndex: i - 1 };
    }
    if (/^\s{2,}\S/.test(line)) {
      collected.push(trimmed);
      continue;
    }
    return { text: collected.join(" "), endIndex: i - 1 };
  }
  return { text: collected.join(" "), endIndex: lines.length - 1 };
}

function linesAfterLatestInput(lines: string[], input: string | null | undefined): string[] {
  const candidates = inputCandidates(input);
  if (candidates.length === 0) {
    return [];
  }
  let inputIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (!line.trim().startsWith("›")) {
      continue;
    }
    const prompt = readPromptBlock(lines, i);
    if (candidates.includes(normalizeWhitespace(prompt.text))) {
      inputIndex = prompt.endIndex;
      break;
    }
  }
  if (inputIndex === -1) {
    return [];
  }
  return lines.slice(inputIndex + 1);
}

function normalizeAssistantBlock(lines: string[]): string {
  let start = 0;
  while (start < lines.length && !lines[start]?.trim()) {
    start += 1;
  }
  let end = lines.length;
  while (end > start && !lines[end - 1]?.trim()) {
    end -= 1;
  }
  const normalized = lines
    .slice(start, end)
    .map((line, index) => {
      if (index === 0) {
        return line.replace(/^\s*•\s*/, "");
      }
      return line.replace(/\s+$/g, "");
    })
    .join("\n")
    .trim();
  if (!normalized || /^Working \(/.test(normalized)) {
    return "";
  }
  return normalized;
}

function isToolActivityBullet(line: string): boolean {
  const trimmed = line.trim();
  return /^(?:•\s+)?(Ran|Running|Explored|Read|Search|Searched|Waited|Updated|Viewed|Opened|Checked|Applied|Found file|Working \()/i.test(trimmed);
}

function stripCodexStatusLines(lines: string[]): string[] {
  return lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return false;
    }
    if (
      /^╭/.test(trimmed) ||
      /^╰/.test(trimmed) ||
      /^│/.test(trimmed) ||
      /^Tip:/.test(trimmed) ||
      /^model:\s/.test(trimmed) ||
      /^directory:\s/.test(trimmed) ||
      /^gpt-[\w.-]+\s+.*·/.test(trimmed)
    ) {
      return false;
    }
    return true;
  });
}

function isCodexChromeLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    !trimmed ||
    /^╭/.test(trimmed) ||
    /^╰/.test(trimmed) ||
    /^│/.test(trimmed) ||
    /^Tip:/.test(trimmed) ||
    /^model:\s/.test(trimmed) ||
    /^directory:\s/.test(trimmed) ||
    /^gpt-[\w.-]+\s+.*·/.test(trimmed)
  );
}

function cleanCodexSlackFallback(text: string, input: string | null | undefined): string {
  const lines = linesAfterLatestInput(text.replace(/\r/g, "").split("\n"), input)
    .map((line) => line.replace(/\s+$/g, ""))
    .filter((line) => !isCodexChromeLine(line));
  if (lines.length === 0) {
    return "";
  }

  const cleaned: string[] = [];
  let skippingToolBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^─{3,}$/.test(trimmed) || /^⋮$/.test(trimmed)) {
      skippingToolBlock = false;
      continue;
    }
    if (isToolActivityBullet(line)) {
      skippingToolBlock = true;
      continue;
    }
    if (skippingToolBlock) {
      if (!trimmed) {
        skippingToolBlock = false;
      }
      continue;
    }
    if (/^[│└]/.test(trimmed) || /^\d+\s+[+-]/.test(trimmed) || /^\.\.\.\s\+\d+\s+lines?$/.test(trimmed)) {
      continue;
    }
    cleaned.push(line);
  }

  const normalized = normalizeAssistantBlock(cleaned);
  if (
    !normalized ||
    inputCandidates(input).includes(normalizeWhitespace(normalized)) ||
    /HERO_SLACK_SIDE_CHANNEL_URL|Final reply example:|curl -sS -X POST "\$HERO_SLACK_SIDE_CHANNEL_URL"/.test(normalized)
  ) {
    return "";
  }
  return normalized;
}

function fallbackCodexTranscriptReply(text: string, input: string | null | undefined): string {
  const lines = stripCodexStatusLines(text.replace(/\r/g, "").split("\n"));
  const normalized = polishCodexReply(lines.join("\n"));
  if (
    !normalized ||
    inputCandidates(input).includes(normalizeWhitespace(normalized)) ||
    /HERO_SLACK_SIDE_CHANNEL_URL|Final reply example:|curl -sS -X POST "\$HERO_SLACK_SIDE_CHANNEL_URL"/.test(normalized)
  ) {
    return "";
  }
  return normalized;
}

function fallbackCodexReplyAfterLatestInput(text: string, input: string | null | undefined): string {
  const lines = linesAfterLatestInput(text.replace(/\r/g, "").split("\n"), input)
    .map((line) => line.replace(/\s+$/g, ""));
  if (lines.length === 0) {
    return "";
  }
  const cleaned: string[] = [];
  let skippingToolBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^─{3,}$/.test(trimmed) || /^⋮$/.test(trimmed)) {
      skippingToolBlock = false;
      continue;
    }
    if (isToolActivityBullet(line)) {
      skippingToolBlock = true;
      continue;
    }
    if (skippingToolBlock) {
      if (!trimmed) {
        skippingToolBlock = false;
      }
      continue;
    }
    if (!trimmed || /^[│└]/.test(trimmed) || /^\d+\s+[+-]/.test(trimmed) || /^›\s/.test(trimmed)) {
      continue;
    }
    cleaned.push(line);
  }
  const normalized = normalizeAssistantBlock(cleaned);
  if (
    !normalized ||
    inputCandidates(input).includes(normalizeWhitespace(normalized)) ||
    /HERO_SLACK_SIDE_CHANNEL_URL|Final reply example:|curl -sS -X POST "\$HERO_SLACK_SIDE_CHANNEL_URL"/.test(normalized)
  ) {
    return "";
  }
  return polishCodexReply(normalized);
}

function splitCodexReplySegments(text: string, input: string | null | undefined): string[] {
  const lines = linesAfterLatestInput(text.replace(/\r/g, "").split("\n"), input)
    .map((line) => line.replace(/\s+$/g, ""))
    .filter((line) => !isCodexChromeLine(line));
  if (lines.length === 0) {
    return [];
  }

  const segments: string[] = [];
  let current: string[] = [];
  let skippingToolBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^›\s/.test(trimmed)) {
      break;
    }
    if (/^─{3,}|^─.*Worked for .*─$/u.test(trimmed) || /^⋮$/.test(trimmed)) {
      const normalized = normalizeAssistantBlock(current);
      if (normalized) {
        segments.push(normalized);
      }
      current = [];
      skippingToolBlock = false;
      continue;
    }
    if (isToolActivityBullet(line)) {
      skippingToolBlock = true;
      continue;
    }
    if (skippingToolBlock) {
      if (!trimmed) {
        skippingToolBlock = false;
      }
      continue;
    }
    if (current.length === 0 && /^\s{2,}\S/.test(line)) {
      continue;
    }
    if (/^[│└]/.test(trimmed) || /^\d+\s+[+-]/.test(trimmed) || /^```(?:\w+)?$/.test(trimmed) || /^\.\.\.\s\+\d+\s+lines?$/.test(trimmed)) {
      continue;
    }
    current.push(line);
  }

  const normalized = normalizeAssistantBlock(current);
  if (normalized) {
    segments.push(normalized);
  }
  const candidates = inputCandidates(input);
  return segments.filter((segment) => !candidates.includes(normalizeWhitespace(segment)));
}

function polishCodexReply(text: string): string {
  const lines = text.replace(/\r/g, "").split("\n");
  const cleaned: string[] = [];
  let skippingToolBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^─{3,}$/.test(trimmed) || /^⋮$/.test(trimmed)) {
      skippingToolBlock = false;
      continue;
    }
    if (isToolActivityBullet(line)) {
      skippingToolBlock = true;
      continue;
    }
    if (skippingToolBlock) {
      if (!trimmed) {
        skippingToolBlock = false;
      }
      continue;
    }
    if (/^[│└]/.test(trimmed) || /^\d+\s+[+-]/.test(trimmed) || /^```(?:\w+)?$/.test(trimmed)) {
      continue;
    }
    cleaned.push(line);
  }
  return normalizeAssistantBlock(cleaned);
}

function stripCodexChrome(text: string, input: string | null | undefined): string {
  const lines = text.replace(/\r/g, "").split("\n");
  const afterInput = linesAfterLatestInput(lines, input);
  const assistantStart = afterInput.findIndex((line) => line.trim().startsWith("• "));
  if (assistantStart !== -1) {
    const block: string[] = [];
    for (let i = assistantStart; i < afterInput.length; i += 1) {
      const line = afterInput[i] ?? "";
      const trimmed = line.trim();
      if (i > assistantStart && /^›\s/.test(trimmed)) {
        break;
      }
      if (/^•\s*Working \(/.test(trimmed) || /^Working \(/.test(trimmed)) {
        continue;
      }
      if (isCodexChromeLine(line)) {
        if (block.length === 0) {
          continue;
        }
        if (/^gpt-[\w.-]+\s+.*·/.test(trimmed)) {
          break;
        }
        continue;
      }
      block.push(line);
    }
    const normalized = normalizeAssistantBlock(block);
    if (normalized) {
      return normalized;
    }
  }

  const contentLines = stripCodexStatusLines(afterInput).filter((line) => !/^›\s/.test(line.trim()));
  const normalized = normalizeAssistantBlock(contentLines);
  if (normalized && !inputCandidates(input).includes(normalizeWhitespace(normalized))) {
    return normalized;
  }
  return "";
}

function parseCodexApprovalPrompt(text: string, input: string | null | undefined): PendingInteraction | null {
  const lines = linesAfterLatestInput(text.replace(/\r/g, "").split("\n"), input)
    .map((line) => line.replace(/\s+$/g, ""))
    .filter((line) => !isCodexChromeLine(line));
  if (lines.length === 0) {
    return null;
  }

  const body = lines.join("\n").trim();
  if (!body) {
    return null;
  }

  const lower = body.toLowerCase();
  const looksLikeApproval =
    /^•?\s*approval required\b/i.test(body) ||
    /\bapprove or deny\b/i.test(body) ||
    /\ballow (this|the) (command|action|operation)\b/i.test(body) ||
    (/\bpermission required\b/i.test(body) &&
      (lower.includes("command") ||
        lower.includes("run") ||
        lower.includes("execute") ||
        lower.includes("shell") ||
        lower.includes("write") ||
        lower.includes("edit") ||
        lower.includes("create") ||
        lower.includes("delete")));
  if (!looksLikeApproval) {
    return null;
  }

  const commandMatch =
    body.match(/(?:command|run|execute)(?:\s+to)?[:\s]+[`'"]?([^\n`'"]+)[`'"]?/i) ??
    body.match(/[`]([^`\n]+)[`]/) ??
    body.match(/["]([^"\n]+)["]/);
  const command = commandMatch?.[1]?.trim() ?? null;
  const detail = body.replace(/^\s*•\s*/, "").trim();
  const fingerprint = detail.toLowerCase().replace(/\s+/g, " ").trim();

  return {
    kind: "approval",
    interactionId: createId("approval"),
    fingerprint,
    title: "Codex is requesting approval",
    detail,
    command,
    requestedAt: nowIso(),
    approvalInput: "y",
    denyInput: "n",
    slackPromptTs: null
  };
}

function parseChoiceOptions(lines: string[]): Array<{ id: string; label: string; input: string }> {
  const options: Array<{ id: string; label: string; input: string }> = [];
  let current: { id: string; label: string; input: string } | null = null;
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/g, "");
    const trimmed = line.trim();
    const match = /^(\d+)[.)]\s+(.+)$/.exec(trimmed);
    if (match) {
      if (current) {
        options.push(current);
      }
      current = {
        id: match[1]!,
        input: match[1]!,
        label: match[2]!.trim()
      };
      continue;
    }
    if (current && /^\s{2,}\S/.test(line)) {
      current.label = `${current.label} ${trimmed}`.trim();
      continue;
    }
    if (current && !trimmed) {
      continue;
    }
  }
  if (current) {
    options.push(current);
  }
  return options;
}

function parseCodexChoicePrompt(text: string, input: string | null | undefined): PendingInteraction | null {
  const lines = linesAfterLatestInput(text.replace(/\r/g, "").split("\n"), input)
    .map((line) => line.replace(/\s+$/g, ""))
    .filter((line) => !isCodexChromeLine(line));
  if (lines.length === 0) {
    return null;
  }

  const options = parseChoiceOptions(lines);
  if (options.length < 2) {
    return null;
  }

  const firstOptionIndex = lines.findIndex((line) => /^\s*\d+[.)]\s+/.test(line.trim()));
  if (firstOptionIndex === -1) {
    return null;
  }
  const promptLines = lines.slice(0, firstOptionIndex).map((line) => line.trim()).filter(Boolean);
  const detail = [...promptLines, ...options.map((option) => `${option.id}. ${option.label}`)].join("\n").trim();
  if (!detail) {
    return null;
  }

  return {
    kind: "choice",
    interactionId: createId("choice"),
    fingerprint: detail.toLowerCase().replace(/\s+/g, " ").trim(),
    title: "Codex needs your choice",
    detail,
    command: null,
    requestedAt: nowIso(),
    options,
    slackPromptTs: null
  };
}

export function detectCodexPlaceholderPrompt(text: string, input: string | null | undefined): string | null {
  const lines = linesAfterLatestInput(text.replace(/\r/g, "").split("\n"), input)
    .map((line) => line.replace(/\s+$/g, ""))
    .filter((line) => !isCodexChromeLine(line));
  if (lines.length === 0) {
    return null;
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim().startsWith("›")) {
      continue;
    }
    const prompt = readPromptBlock(lines, i).text.trim();
    if (!prompt) {
      continue;
    }
    if (/@[a-z0-9_-]+/i.test(prompt)) {
      return prompt;
    }
  }
  return null;
}

function codexSandboxMode(session: SessionRecord): "read-only" | "workspace-write" | "danger-full-access" {
  if (session.sandboxProfile === "read_only") {
    return "read-only";
  }
  if (session.sandboxProfile === "repo_write") {
    return "workspace-write";
  }
  if (session.sandboxProfile === "repo_write_with_shell") {
    return "workspace-write";
  }
  return "danger-full-access";
}

function codexApprovalPolicy(session: SessionRecord): "on-request" | "never" {
  if (session.sandboxProfile === "operator") {
    return "never";
  }
  return "on-request";
}

function claudePermissionMode(session: SessionRecord): "bypassPermissions" | "acceptEdits" | "default" {
  if (session.sandboxProfile === "operator") {
    return "bypassPermissions";
  }
  if (session.sandboxProfile === "repo_write" || session.sandboxProfile === "repo_write_with_shell") {
    return "acceptEdits";
  }
  return "default";
}

function codexConfigOverride(path: string, value: string): string[] {
  return ["-c", `${path}=${value}`];
}

function buildTaskServerConfig(session: SessionRecord): string[] {
  const label = normalizeTaskHomeLabel(session.taskConfig.homeLabel);
  const canvasId = resolveBoundSlackCanvasId(session);
  return [
    ...codexConfigOverride("mcp_servers.hero-task.command", JSON.stringify(process.execPath)),
    ...codexConfigOverride("mcp_servers.hero-task.args", JSON.stringify(["--import", HERO_TSX_LOADER_PATH, HERO_TASK_MCP_SERVER_PATH])),
    ...codexConfigOverride("mcp_servers.hero-task.env.HERO_TASK_HOME_KIND", JSON.stringify(session.taskConfig.homeKind)),
    ...codexConfigOverride("mcp_servers.hero-task.env.HERO_TASK_HOME_LABEL", JSON.stringify(label)),
    ...codexConfigOverride("mcp_servers.hero-task.env.HERO_TASK_HOME_AUTO_CREATE", JSON.stringify(session.taskConfig.autoCreateHome ? "1" : "0")),
    ...codexConfigOverride("mcp_servers.hero-task.env.HERO_TASK_SLACK_CANVAS_ID", JSON.stringify(canvasId))
  ];
}

function baseRuntimeEnv(session: SessionRecord, sandbox: SandboxPolicyEngine, websitePort: number): Record<string, string> {
  const executionUrl = `http://127.0.0.1:${websitePort}/sessions/${encodeURIComponent(session.sessionId)}`;
  const taskSource = session.taskSource ?? buildSessionTaskSource(session.taskConfig);
  return {
    ...sandbox.buildLaunchEnv(session.sandboxProfile, session.cwd),
    HERO_SESSION_ID: session.sessionId,
    HERO_EXECUTION_URL: executionUrl,
    HERO_SLACK_SIDE_CHANNEL_URL: `http://127.0.0.1:${websitePort}/api/internal/sessions/${encodeURIComponent(session.sessionId)}/slack`,
    HERO_SLACK_SIDE_CHANNEL_TOKEN: session.slackSideChannelToken,
    HERO_TASK_PROVIDER: session.taskConfig.provider,
    HERO_TASK_HOME_KIND: session.taskConfig.homeKind,
    HERO_TASK_HOME_LABEL: session.taskConfig.homeLabel ?? "",
    HERO_TASK_HOME_AUTO_CREATE: session.taskConfig.autoCreateHome ? "1" : "0",
    HERO_TASK_SOURCE_SPEC: JSON.stringify(taskSource),
    HERO_TASK_MCP_REQUIRED: "1"
  };
}

function buildProviderArgv(config: RuntimeProviderCommandConfig, extraArgs: string[] = []): { command: string; args: string[] } {
  return {
    command: config.command,
    args: [...config.args, ...extraArgs]
  };
}

export interface RuntimeAdapter {
  id: RuntimeId;
  buildLaunchSpec(session: SessionRecord): RuntimeLaunchSpec;
  start(session: SessionRecord): Promise<void>;
  sendInput(session: SessionRecord, input: string): Promise<void>;
  renderSlackReply(session: SessionRecord, captured: StoredTranscriptChunk[]): Promise<string>;
  detectPendingInteraction(session: SessionRecord, captured: StoredTranscriptChunk[]): Promise<PendingInteraction | null>;
  heartbeat(session: SessionRecord): Promise<RuntimeHeartbeat>;
  stop(session: SessionRecord): Promise<void>;
  destroy(session: SessionRecord): Promise<void>;
  supportsQueuedTurns(): boolean;
  supportsPlaceholderPrompts(): boolean;
}

abstract class RuntimeProvider implements RuntimeAdapter {
  abstract id: RuntimeId;

  constructor(
    protected readonly tmux: TmuxSessionManager,
    protected readonly sandbox: SandboxPolicyEngine,
    protected readonly websitePort: number,
    protected readonly commandConfig: RuntimeProviderCommandConfig
  ) {}

  abstract buildLaunchSpec(session: SessionRecord): RuntimeLaunchSpec;

  supportsQueuedTurns(): boolean {
    return false;
  }

  supportsPlaceholderPrompts(): boolean {
    return false;
  }

  async start(session: SessionRecord): Promise<void> {
    const spec = this.buildLaunchSpec(session);
    await this.tmux.createSession(
      {
        sessionName: session.tmuxSession,
        target: session.tmuxTarget,
        cwd: session.cwd
      },
      {
        argv: [spec.command, ...spec.args],
        env: spec.env
      }
    );
  }

  async sendInput(session: SessionRecord, input: string): Promise<void> {
    await this.tmux.sendInput(session.tmuxTarget, input);
  }

  async renderSlackReply(_session: SessionRecord, captured: StoredTranscriptChunk[]): Promise<string> {
    return captured
      .map((chunk) => chunk.normalizedText.trim())
      .filter(Boolean)
      .join("\n\n")
      .trim();
  }

  async detectPendingInteraction(_session: SessionRecord, _captured: StoredTranscriptChunk[]): Promise<PendingInteraction | null> {
    return null;
  }

  async heartbeat(session: SessionRecord): Promise<RuntimeHeartbeat> {
    const healthy = await this.tmux.hasSession(session.tmuxSession);
    return {
      healthy,
      detail: healthy ? "tmux session present" : "tmux session missing",
      observedAt: nowIso()
    };
  }

  async stop(session: SessionRecord): Promise<void> {
    await this.tmux.stop(session.tmuxTarget);
  }

  async destroy(session: SessionRecord): Promise<void> {
    await this.tmux.destroySession(session.tmuxSession);
  }
}

export class ClaudeCodeRuntimeAdapter extends RuntimeProvider {
  id: RuntimeId = "claude-code";

  buildLaunchSpec(session: SessionRecord): RuntimeLaunchSpec {
    const permissionMode = claudePermissionMode(session);
    const runtimeArgv = buildProviderArgv(this.commandConfig, ["--permission-mode", permissionMode]);
    return {
      command: runtimeArgv.command,
      args: runtimeArgv.args,
      env: baseRuntimeEnv(session, this.sandbox, this.websitePort)
    };
  }
}

export class CodexRuntimeAdapter extends RuntimeProvider {
  id: RuntimeId = "codex";

  supportsQueuedTurns(): boolean {
    return true;
  }

  supportsPlaceholderPrompts(): boolean {
    return true;
  }

  buildLaunchSpec(session: SessionRecord): RuntimeLaunchSpec {
    const runtimeArgv = buildProviderArgv(this.commandConfig, [
      "--sandbox",
      codexSandboxMode(session),
      "--ask-for-approval",
      codexApprovalPolicy(session),
      "--no-alt-screen",
      ...buildTaskServerConfig(session)
    ]);
    return {
      command: runtimeArgv.command,
      args: runtimeArgv.args,
      env: baseRuntimeEnv(session, this.sandbox, this.websitePort)
    };
  }

  async sendInput(session: SessionRecord, input: string): Promise<void> {
    await this.tmux.sendLiteral(session.tmuxTarget, input);
    await this.tmux.sendKeys(session.tmuxTarget, "Escape");
    await this.tmux.sendKeys(session.tmuxTarget, "Enter");
  }

  async renderSlackReply(session: SessionRecord, captured: StoredTranscriptChunk[]): Promise<string> {
    const transcript = captured.map((chunk) => chunk.normalizedText).join("\n\n");
    const latestSegment = splitCodexReplySegments(transcript, session.lastInputText ?? null).at(-1) ?? "";
    if (latestSegment) {
      return polishCodexReply(latestSegment);
    }
    const interactiveReply = polishCodexReply(stripCodexChrome(transcript, session.lastInputText ?? null));
    if (interactiveReply) {
      return interactiveReply;
    }
    const cleanedFallback = cleanCodexSlackFallback(transcript, session.lastInputText ?? null);
    if (cleanedFallback) {
      return polishCodexReply(cleanedFallback);
    }
    const afterInputFallback = fallbackCodexReplyAfterLatestInput(transcript, session.lastInputText ?? null);
    if (afterInputFallback) {
      return afterInputFallback;
    }
    if (transcript && !transcript.includes("›")) {
      return fallbackCodexTranscriptReply(transcript, session.lastInputText ?? null);
    }
    return "";
  }

  async detectPendingInteraction(session: SessionRecord, captured: StoredTranscriptChunk[]): Promise<PendingInteraction | null> {
    const transcript = captured.map((chunk) => chunk.normalizedText).join("\n\n");
    return parseCodexChoicePrompt(transcript, session.lastInputText ?? null) ?? parseCodexApprovalPrompt(transcript, session.lastInputText ?? null);
  }
}

export class OperatorShellRuntimeAdapter extends RuntimeProvider {
  id: RuntimeId = "operator-shell";

  buildLaunchSpec(session: SessionRecord): RuntimeLaunchSpec {
    const runtimeArgv = buildProviderArgv(this.commandConfig);
    return {
      command: runtimeArgv.command,
      args: runtimeArgv.args,
      env: this.sandbox.buildLaunchEnv(session.sandboxProfile, session.cwd)
    };
  }
}

export class RuntimeRegistry {
  private readonly adapters = new Map<RuntimeId, RuntimeAdapter>();

  register(adapter: RuntimeAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(runtimeId: RuntimeId): RuntimeAdapter {
    const adapter = this.adapters.get(runtimeId);
    if (!adapter) {
      throw new Error(`No runtime adapter registered for ${runtimeId}`);
    }
    return adapter;
  }
}

export function buildDefaultRuntimeRegistry(args: {
  config: HeroConfig;
  tmux: TmuxSessionManager;
  sandbox: SandboxPolicyEngine;
}): RuntimeRegistry {
  const registry = new RuntimeRegistry();
  registry.register(new ClaudeCodeRuntimeAdapter(args.tmux, args.sandbox, args.config.websitePort, args.config.runtimeProviders.claudeCode));
  registry.register(new CodexRuntimeAdapter(args.tmux, args.sandbox, args.config.websitePort, args.config.runtimeProviders.codex));
  registry.register(new OperatorShellRuntimeAdapter(args.tmux, args.sandbox, args.config.websitePort, args.config.runtimeProviders.operatorShell));
  return registry;
}
