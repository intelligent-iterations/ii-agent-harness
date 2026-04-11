import fs from "node:fs/promises";
import path from "node:path";

import { WebClient } from "@slack/web-api";

import { AuditDatabase } from "./auditDb.js";
import { createDefaultSandboxProfiles, SandboxPolicyEngine } from "./sandbox.js";
import { buildDefaultRuntimeRegistry, RuntimeRegistry } from "./runtime.js";
import { HeroStateStore } from "./stateStore.js";
import { HeroSupervisor } from "./supervisor.js";
import { resolveBoundSlackCanvasId } from "./taskSource.js";
import { TmuxSessionManager } from "./tmux.js";
import { TranscriptStore, type StoredTranscriptChunk } from "./transcript.js";
import type {
  HeroConfig,
  HeroExecutionRef,
  PendingInteraction,
  PendingPlanReviewState,
  RuntimeId,
  RuntimeSlackImage,
  RuntimeSlackVideo,
  SandboxProfileId,
  SessionCreateInput,
  SessionPlanningArtifactState,
  SessionRecord
} from "./types.js";

export function evaluateDoctorChecks(checks: string[]): { ok: boolean; failingChecks: string[] } {
  const failingChecks = checks.filter((check) => check.includes("_missing:"));
  return {
    ok: failingChecks.length === 0,
    failingChecks
  };
}

interface SlackCanvasReadProbe {
  checkCanvasRead(canvasId: string): Promise<{ ok: boolean; error: string | null }>;
}

function slackApiErrorCode(error: unknown): string {
  if (typeof error === "object" && error && "data" in error) {
    const value = (error as { data?: { error?: unknown } }).data?.error;
    if (typeof value === "string") {
      return value;
    }
  }
  return error instanceof Error ? error.message : "unknown_error";
}

function defaultSlackCanvasReadProbe(): SlackCanvasReadProbe | null {
  const token = process.env.HERO_SLACK_BOT_TOKEN?.trim();
  if (!token) {
    return null;
  }
  const client = new WebClient(token);
  return {
    async checkCanvasRead(canvasId: string): Promise<{ ok: boolean; error: string | null }> {
      try {
        const info = (await client.apiCall("files.info", {
          file: canvasId
        })) as { ok?: boolean };
        return {
          ok: Boolean(info.ok),
          error: info.ok ? null : "files.info_not_ok"
        };
      } catch (error) {
        return {
          ok: false,
          error: slackApiErrorCode(error)
        };
      }
    }
  };
}

function defaultAttachmentAuditText(imageCount: number, videoCount: number): string {
  const parts: string[] = [];
  if (imageCount > 0) {
    parts.push(imageCount === 1 ? "Image attached." : "Images attached.");
  }
  if (videoCount > 0) {
    parts.push(videoCount === 1 ? "Video attached." : "Videos attached.");
  }
  return parts.join(" ");
}

export class TmuxSlackHeroSystem {
  readonly store: HeroStateStore;
  readonly sandbox: SandboxPolicyEngine;
  readonly tmux: TmuxSessionManager;
  readonly runtimeRegistry: RuntimeRegistry;
  readonly supervisor: HeroSupervisor;
  readonly transcripts: TranscriptStore;
  readonly auditDb: AuditDatabase;
  private readonly slackCanvasReadProbe: SlackCanvasReadProbe | null;

  constructor(readonly config: HeroConfig, options: { slackCanvasReadProbe?: SlackCanvasReadProbe | null } = {}) {
    this.store = new HeroStateStore(config.stateFile);
    this.auditDb = new AuditDatabase(config.auditDbFile);
    this.sandbox = new SandboxPolicyEngine(config);
    this.tmux = new TmuxSessionManager();
    this.runtimeRegistry = buildDefaultRuntimeRegistry({
      config,
      tmux: this.tmux,
      sandbox: this.sandbox
    });
    this.supervisor = new HeroSupervisor(config, this.store, this.runtimeRegistry);
    this.transcripts = new TranscriptStore(path.dirname(config.stateFile));
    this.slackCanvasReadProbe = options.slackCanvasReadProbe ?? defaultSlackCanvasReadProbe();
  }

  async init(): Promise<void> {
    await this.store.init();
    this.auditDb.init();
  }

  async createSession(input: SessionCreateInput): Promise<SessionRecord> {
    const cwd = this.sandbox.validateRepo(input.cwd);
    this.sandbox.getProfile(input.sandboxProfile);
    const session = await this.store.createSession({
      ...input,
      cwd
    });
    const runtime = this.runtimeRegistry.get(input.runtime);
    try {
      await runtime.start(session);
      const ready = await this.store.setStatus(session.sessionId, "ready");
      const launchSpec = runtime.buildLaunchSpec(ready);
      this.auditDb.recordEvent({
        session: ready,
        name: "session.create",
        kind: "internal",
        direction: "system",
        role: "system",
        body: `session created for runtime ${ready.runtime}`,
        attributes: {
          "hero.event": "session.create"
        }
      });
      this.auditDb.recordEvent({
        session: ready,
        name: "runtime.launch",
        kind: "internal",
        direction: "system",
        role: "system",
        body: `tmux launch argv\n${[launchSpec.command, ...launchSpec.args].join(" ")}`,
        attributes: {
          "hero.event": "runtime.launch",
          "hero.tmux_target": ready.tmuxTarget,
          "hero.runtime.command": launchSpec.command,
          "hero.runtime.args": JSON.stringify(launchSpec.args)
        }
      });
      return ready;
    } catch (error) {
      await this.store.setStatus(session.sessionId, "error", (error as Error).message);
      throw error;
    }
  }

  async sendInput(sessionId: string, input: string): Promise<SessionRecord> {
    const session = this.requireSession(sessionId);
    const runtime = this.runtimeRegistry.get(session.runtime);
    await runtime.sendInput(session, input);
    const updated = await this.store.updateSession(sessionId, {
      status: "running",
      lastInputText: input,
      heartbeat: {
        ...session.heartbeat,
        lastInputAt: new Date().toISOString()
      }
    });
    this.auditDb.recordEvent({
      session: updated,
      name: "message.user",
      kind: "internal",
      direction: "input",
      role: "user",
      body: input,
      attributes: {
        "hero.event": "message.user"
      }
    });
    this.auditDb.recordEvent({
      session: updated,
      name: "message.dispatch",
      kind: "internal",
      direction: "system",
      role: "system",
      body: [
        `tmux send-keys -> ${updated.tmuxTarget}`,
        "",
        input
      ].join("\n"),
      attributes: {
        "hero.event": "message.dispatch",
        "hero.tmux_target": updated.tmuxTarget,
        "hero.transport": "tmux.send-keys",
        "hero.input_length": String(input.length)
      }
    });
    return updated;
  }

  async stopSession(sessionId: string): Promise<SessionRecord> {
    const session = this.requireSession(sessionId);
    const runtime = this.runtimeRegistry.get(session.runtime);
    await runtime.stop(session);
    const updated = await this.store.setStatus(sessionId, "paused");
    this.auditDb.recordEvent({
      session: updated,
      name: "session.stop",
      kind: "internal",
      direction: "system",
      role: "system",
      body: "session paused",
      attributes: {
        "hero.event": "session.stop"
      }
    });
    return updated;
  }

  async destroySession(sessionId: string): Promise<SessionRecord> {
    const session = this.requireSession(sessionId);
    const runtime = this.runtimeRegistry.get(session.runtime);
    await runtime.destroy(session);
    const updated = await this.store.setStatus(sessionId, "closed");
    this.auditDb.recordEvent({
      session: updated,
      name: "session.destroy",
      kind: "internal",
      direction: "system",
      role: "system",
      body: "session closed",
      attributes: {
        "hero.event": "session.destroy"
      }
    });
    return updated;
  }

  sessionStatus(sessionId: string): SessionRecord {
    return this.requireSession(sessionId);
  }

  async captureTranscript(sessionId: string): Promise<StoredTranscriptChunk[]> {
    const session = this.requireSession(sessionId);
    const chunks = await this.tmux.capture(session.tmuxTarget, session.transcriptCursor);
    if (chunks.length === 0) {
      return [];
    }
    const stored = await this.transcripts.appendChunks(session, chunks);
    const lastChunk = chunks[chunks.length - 1]!;
    const updated = await this.store.updateSession(sessionId, {
      transcriptCursor: lastChunk.nextCursor,
      heartbeat: {
        ...session.heartbeat,
        lastOutputAt: new Date().toISOString()
      }
    });
    return stored;
  }

  async resetSessionView(sessionId: string): Promise<SessionRecord> {
    const session = this.requireSession(sessionId);
    await this.transcripts.clear(sessionId);
    const updated = await this.store.updateSession(sessionId, {
      status: session.status === "paused" ? "paused" : "ready",
      lastInputText: null,
      slackReplyState: null,
      pendingInteraction: null,
      transcriptCursor: {
        paneLine: 0
      }
    });
    this.auditDb.recordEvent({
      session: updated,
      name: "session.view_reset",
      kind: "internal",
      direction: "system",
      role: "system",
      body: "session transcript cursor and Slack reply state cleared",
      attributes: {
        "hero.event": "session.view_reset"
      }
    });
    return updated;
  }

  async recordAssistantReply(
    sessionId: string,
    body: string,
    options?: { images?: RuntimeSlackImage[]; videos?: RuntimeSlackVideo[] }
  ): Promise<void> {
    const session = this.requireSession(sessionId);
    const text = body.trim();
    const images = options?.images?.filter((image) => image.path || image.url) ?? [];
    const videos = options?.videos?.filter((video) => video.path || video.url) ?? [];
    if (!text && images.length === 0 && videos.length === 0) {
      return;
    }
    const updated = await this.store.updateSession(sessionId, {
      heartbeat: {
        ...session.heartbeat,
        lastSlackPostAt: new Date().toISOString()
      }
    });
    this.auditDb.recordEvent({
      session: updated,
      name: "message.assistant",
      kind: "internal",
      direction: "output",
      role: "assistant",
      body: text || defaultAttachmentAuditText(images.length, videos.length),
      attributes: {
        "hero.event": "message.assistant",
        ...(images.length > 0 || videos.length > 0
          ? {
              "hero.reply_image_count": String(images.length),
              "hero.reply_images": JSON.stringify(images),
              "hero.reply_video_count": String(videos.length),
              "hero.reply_videos": JSON.stringify(videos)
            }
          : {})
      }
    });
  }

  async setPendingInteraction(sessionId: string, pendingInteraction: PendingInteraction): Promise<SessionRecord> {
    const session = this.requireSession(sessionId);
    const updated = await this.store.updateSession(sessionId, {
      status: pendingInteraction.kind === "approval" ? "waiting_approval" : "waiting_user",
      pendingInteraction
    });
    this.auditDb.recordEvent({
      session: updated,
      name: "interaction.pending",
      kind: "internal",
      direction: "system",
      role: "system",
      body: pendingInteraction.detail,
      attributes: {
        "hero.event": "interaction.pending",
        "hero.interaction.kind": pendingInteraction.kind,
        "hero.interaction.id": pendingInteraction.interactionId,
        "hero.interaction.fingerprint": pendingInteraction.fingerprint,
        "hero.command": pendingInteraction.command ?? ""
      }
    });
    return updated;
  }

  async markPendingInteractionPrompted(sessionId: string, slackPromptTs: string | null): Promise<SessionRecord> {
    const session = this.requireSession(sessionId);
    if (!session.pendingInteraction) {
      return session;
    }
    return this.store.updateSession(sessionId, {
      pendingInteraction: {
        ...session.pendingInteraction,
        slackPromptTs
      }
    });
  }

  async clearPendingInteraction(sessionId: string, status: SessionRecord["status"] = "running"): Promise<SessionRecord> {
    return this.store.updateSession(sessionId, {
      status,
      pendingInteraction: null
    });
  }

  async recordInteractionDecision(sessionId: string, actor: string, decision: string): Promise<void> {
    const session = this.requireSession(sessionId);
    const pending = session.pendingInteraction;
    this.auditDb.recordEvent({
      session,
      name: "interaction.decision",
      kind: "internal",
      direction: "system",
      role: "system",
      body: pending
        ? `${decision} by ${actor}\n\n${pending.detail}`
        : `${decision} by ${actor}`,
      attributes: {
        "hero.event": "interaction.decision",
        "hero.interaction.kind": pending?.kind ?? "unknown",
        "hero.interaction.id": pending?.interactionId ?? "",
        "hero.interaction.fingerprint": pending?.fingerprint ?? "",
        "hero.interaction.decision": decision,
        "hero.actor": actor
      }
    });
  }

  async recordSystemNote(sessionId: string, name: string, body: string, attributes?: Record<string, string | number | boolean | null>): Promise<void> {
    const session = this.requireSession(sessionId);
    this.auditDb.recordEvent({
      session,
      name,
      kind: "internal",
      direction: "system",
      role: "system",
      body,
      attributes
    });
  }

  async setPlanningReviewState(args: {
    sessionId: string;
    planningArtifact: SessionPlanningArtifactState | null;
    pendingPlanReview: PendingPlanReviewState | null;
    status?: SessionRecord["status"];
  }): Promise<SessionRecord> {
    return this.store.updateSession(args.sessionId, {
      planningArtifact: args.planningArtifact,
      pendingPlanReview: args.pendingPlanReview,
      ...(args.status ? { status: args.status } : {})
    });
  }

  async markPendingPlanReviewPrompted(sessionId: string, slackPromptTs: string | null): Promise<SessionRecord> {
    const session = this.requireSession(sessionId);
    if (!session.pendingPlanReview) {
      return session;
    }
    return this.store.updateSession(sessionId, {
      pendingPlanReview: {
        ...session.pendingPlanReview,
        slackPromptTs
      }
    });
  }

  async markSlackProtocolPrimed(sessionId: string): Promise<SessionRecord> {
    return this.store.updateSession(sessionId, {
      slackProtocolPrimedAt: new Date().toISOString()
    });
  }

  async doctor(): Promise<string[]> {
    const checks: string[] = [];

    await fs.mkdir(path.dirname(this.config.stateFile), { recursive: true });
    checks.push(`state_dir=${path.dirname(this.config.stateFile)}`);

    for (const [alias, repoRoot] of this.config.repoRoots.entries()) {
      try {
        await fs.access(repoRoot);
        checks.push(`repo_root:${alias}=${repoRoot}`);
      } catch {
        checks.push(`repo_root_missing:${alias}=${repoRoot}`);
      }
    }

    checks.push("tmux_binary=tmux");
    checks.push(`heartbeat_timeout_ms=${this.config.heartbeatTimeoutMs}`);
    checks.push(`transcript_dir=${path.join(path.dirname(this.config.stateFile), "transcripts")}`);
    checks.push(`audit_db=${this.auditDb.resolvePath()}`);
    checks.push(`website_port=${this.config.websitePort}`);

    const activeCanvas = this.store
      .listSessions()
      .filter((session) => session.status !== "closed" && session.status !== "archived")
      .map((session) => resolveBoundSlackCanvasId(session))
      .find((canvasId) => canvasId.length > 0);
    if (activeCanvas && this.slackCanvasReadProbe) {
      const probe = await this.slackCanvasReadProbe.checkCanvasRead(activeCanvas);
      if (probe.ok) {
        checks.push(`slack_canvas_read:${activeCanvas}`);
      } else {
        checks.push(`slack_canvas_read_missing:${probe.error ?? "unknown"}:${activeCanvas}`);
      }
    }
    return checks;
  }

  executionRef(session: Pick<SessionRecord, "sessionId" | "tmuxTarget">): HeroExecutionRef {
    return {
      executionUrl: `http://127.0.0.1:${this.config.websitePort}/sessions/${encodeURIComponent(session.sessionId)}`,
      executionTarget: session.tmuxTarget
    };
  }

  private requireSession(sessionId: string): SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${sessionId}`);
    }
    return session;
  }
}

export function createDefaultHeroConfig(baseDir: string): HeroConfig {
  const defaultShell = "/bin/zsh";
  return {
    stateFile: path.join(baseDir, "data", "hero-state.json"),
    auditDbFile: path.join(baseDir, "data", "hero-audit.sqlite"),
    repoRoots: new Map([["workspace", baseDir]]),
    sandboxProfiles: createDefaultSandboxProfiles(defaultShell),
    heartbeatTimeoutMs: 60_000,
    retentionGraceMs: 60_000,
    defaultShell,
    websitePort: 4318,
    runtimeProviders: {
      codex: {
        command: "codex",
        args: []
      },
      claudeCode: {
        command: "claude-private-codex",
        args: []
      },
      operatorShell: {
        command: defaultShell,
        args: ["-l"]
      }
    }
  };
}

const SUPPORTED_RUNTIME_IDS: RuntimeId[] = ["claude-code", "codex", "operator-shell"];

export function parseRuntimeId(value: string): RuntimeId {
  if (SUPPORTED_RUNTIME_IDS.includes(value as RuntimeId)) {
    return value as RuntimeId;
  }
  throw new Error(`Unsupported runtime: ${value}`);
}

export function parseSandboxProfileId(value: string): SandboxProfileId {
  if (value === "read_only" || value === "repo_write" || value === "repo_write_with_shell" || value === "operator") {
    return value;
  }
  throw new Error(`Unsupported sandbox profile: ${value}`);
}
