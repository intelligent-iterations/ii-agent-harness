import fs from "node:fs/promises";
import path from "node:path";

import { buildSessionTaskSource } from "./taskSource.js";
import type {
  AuditRecord,
  HeroRegisteredChannel,
  HeroState,
  PendingPlanReviewState,
  SessionCreateInput,
  SessionPlanningArtifactState,
  SessionRecord,
  SessionStatus
} from "./types.js";
import { createId, nowIso, toTmuxSessionName } from "./utils.js";

const EMPTY_STATE: HeroState = {
  registeredChannels: [],
  sessions: [],
  audit: [],
  processedEventIds: []
};

function cloneStateValue<T>(value: T): T {
  return structuredClone(value);
}

function normalizePlanningArtifact(value: SessionPlanningArtifactState | null | undefined): SessionPlanningArtifactState | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (!value.artifactId || typeof value.artifactId !== "string") {
    return null;
  }
  return {
    artifactId: value.artifactId,
    revision: Number.isFinite(value.revision) && value.revision > 0 ? Math.trunc(value.revision) : 1,
    status: value.status,
    fingerprint: typeof value.fingerprint === "string" ? value.fingerprint : "",
    canvasId: typeof value.canvasId === "string" ? value.canvasId : null,
    summary: {
      title: typeof value.summary?.title === "string" ? value.summary.title : null,
      summary: typeof value.summary?.summary === "string" ? value.summary.summary : null,
      requestedBy: typeof value.summary?.requestedBy === "string" ? value.summary.requestedBy : null,
      requestedAt: typeof value.summary?.requestedAt === "string" ? value.summary.requestedAt : null,
      reviewerId: typeof value.summary?.reviewerId === "string" ? value.summary.reviewerId : null,
      reviewedAt: typeof value.summary?.reviewedAt === "string" ? value.summary.reviewedAt : null,
      lastAction: value.summary?.lastAction ?? null
    }
  };
}

function normalizePendingPlanReview(value: PendingPlanReviewState | null | undefined): PendingPlanReviewState | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (!value.artifactId || typeof value.artifactId !== "string") {
    return null;
  }
  const allowedActions = Array.isArray(value.allowedActions)
    ? value.allowedActions.filter((action): action is PendingPlanReviewState["allowedActions"][number] =>
        action === "approve" || action === "changes_requested" || action === "continue"
      )
    : [];
  return {
    artifactId: value.artifactId,
    revision: Number.isFinite(value.revision) && value.revision > 0 ? Math.trunc(value.revision) : 1,
    fingerprint: typeof value.fingerprint === "string" ? value.fingerprint : "",
    status: value.status,
    slackPromptTs: typeof value.slackPromptTs === "string" ? value.slackPromptTs : null,
    requestedAt: typeof value.requestedAt === "string" ? value.requestedAt : nowIso(),
    allowedActions
  };
}

function normalizeSessionRecord(session: SessionRecord): SessionRecord {
  return {
    ...session,
    planningArtifact: normalizePlanningArtifact(session.planningArtifact),
    pendingPlanReview: normalizePendingPlanReview(session.pendingPlanReview)
  };
}

function normalizeHeroState(state: HeroState): HeroState {
  return {
    ...state,
    sessions: Array.isArray(state.sessions) ? state.sessions.map((session) => normalizeSessionRecord(session)) : [],
    registeredChannels: Array.isArray(state.registeredChannels) ? state.registeredChannels : [],
    audit: Array.isArray(state.audit) ? state.audit : [],
    processedEventIds: Array.isArray(state.processedEventIds) ? state.processedEventIds : []
  };
}

export class HeroStateStore {
  private state: HeroState = cloneStateValue(EMPTY_STATE);
  private flushChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      this.state = normalizeHeroState(JSON.parse(raw) as HeroState);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      this.state = structuredClone(EMPTY_STATE);
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    const next = this.flushChain.then(async () => {
      const tempFile = `${this.filePath}.tmp`;
      await fs.writeFile(tempFile, JSON.stringify(this.state, null, 2), "utf8");
      await fs.rename(tempFile, this.filePath);
    });
    this.flushChain = next.catch(() => undefined);
    await next;
  }

  listSessions(): SessionRecord[] {
    return cloneStateValue(this.state.sessions);
  }

  listChannelSessions(channelId: string): SessionRecord[] {
    return cloneStateValue(this.state.sessions.filter((session) => session.channelId === channelId));
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const session = this.state.sessions.find((item) => item.sessionId === sessionId);
    return session ? cloneStateValue(session) : undefined;
  }

  getSessionByThread(channelId: string, threadTs: string): SessionRecord | undefined {
    const session = this.state.sessions.find((item) => item.channelId === channelId && item.threadTs === threadTs);
    return session ? cloneStateValue(session) : undefined;
  }

  getActiveSessionByChannel(channelId: string): SessionRecord | undefined {
    const active = this.state.sessions.filter(
      (session) =>
        session.channelId === channelId &&
        session.status !== "closed" &&
        session.status !== "archived"
    );
    const latest = active.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return latest ? cloneStateValue(latest) : undefined;
  }

  isChannelRegistered(teamId: string, channelId: string): boolean {
    return this.state.registeredChannels.some((channel) => channel.teamId === teamId && channel.channelId === channelId);
  }

  async registerChannel(teamId: string, channelId: string, createdBy: string): Promise<HeroRegisteredChannel> {
    const existing = this.state.registeredChannels.find((channel) => channel.teamId === teamId && channel.channelId === channelId);
    if (existing) {
      return existing;
    }
    const channel: HeroRegisteredChannel = {
      teamId,
      channelId,
      createdBy,
      createdAt: nowIso()
    };
    this.state.registeredChannels.push(channel);
    await this.flush();
    return cloneStateValue(channel);
  }

  async createSession(input: SessionCreateInput): Promise<SessionRecord> {
    const ts = nowIso();
    const sessionId = createId("sess");
    const tmuxSession = toTmuxSessionName(input);
    const taskConfig = input.taskConfig ?? {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    };
    const record: SessionRecord = {
      sessionId,
      teamId: input.teamId,
      channelId: input.channelId,
      threadTs: input.threadTs,
      runtime: input.runtime,
      tmuxSession,
      tmuxTarget: `${tmuxSession}:0.0`,
      cwd: input.cwd,
      sandboxProfile: input.sandboxProfile,
      status: "creating",
      ownerUserId: input.ownerUserId,
      collaborators: input.collaborators ?? [],
      recoveryCount: 0,
      retentionExpiresAt: input.retentionExpiresAt ?? null,
      lastError: null,
      slackSideChannelToken: createId("slackside"),
      viewerAccessToken: createId("viewer"),
      slackProtocolPrimedAt: null,
      pendingInteraction: null,
      planningArtifact: null,
      pendingPlanReview: null,
      continueLoop: null,
      slackReplyCounter: 0,
      slackReplyState: null,
      runtimeCrashNotifiedAt: null,
      slackCanvas: null,
      taskConfig,
      taskSource: input.taskSource ?? buildSessionTaskSource(taskConfig),
      transcriptCursor: {
        paneLine: 0
      },
      heartbeat: {
        lastTmuxSeenAt: null,
        lastProcessSeenAt: null,
        lastOutputAt: null,
        lastInputAt: null,
        lastSlackPostAt: null,
        heartbeatFailCount: 0
      },
      createdAt: ts,
      updatedAt: ts
    };

    this.state.sessions.push(record);
    await this.flush();
    return cloneStateValue(record);
  }

  async updateSession(sessionId: string, patch: Partial<SessionRecord>): Promise<SessionRecord> {
    const session = this.state.sessions.find((item) => item.sessionId === sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${sessionId}`);
    }
    Object.assign(session, patch, { updatedAt: nowIso() });
    await this.flush();
    return cloneStateValue(session);
  }

  async setStatus(sessionId: string, status: SessionStatus, lastError?: string | null): Promise<SessionRecord> {
    return this.updateSession(sessionId, {
      status,
      lastError: lastError ?? null
    });
  }

  async appendAudit(input: Omit<AuditRecord, "id" | "ts">): Promise<AuditRecord> {
    const entry: AuditRecord = {
      id: createId("audit"),
      ts: nowIso(),
      ...input
    };
    this.state.audit.push(entry);
    this.state.audit = this.state.audit.slice(-2000);
    await this.flush();
    return cloneStateValue(entry);
  }

  async markEventProcessed(eventId: string): Promise<boolean> {
    if (this.state.processedEventIds.includes(eventId)) {
      return false;
    }
    this.state.processedEventIds.push(eventId);
    this.state.processedEventIds = this.state.processedEventIds.slice(-4000);
    await this.flush();
    return true;
  }

  async reset(): Promise<void> {
    this.state = structuredClone(EMPTY_STATE);
    await this.flush();
  }
}
