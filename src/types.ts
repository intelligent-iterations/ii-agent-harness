export type RuntimeId = "claude-code" | "codex" | "operator-shell";

export type SandboxProfileId = "read_only" | "repo_write" | "repo_write_with_shell" | "operator";

export type TaskHomeKind = "canvas" | "none";

export interface SessionTaskConfig {
  provider: "mcp";
  homeKind: TaskHomeKind;
  homeLabel: string | null;
  autoCreateHome: boolean;
}

export interface RegisteredBoardTaskSource {
  kind: "registered_board";
  provider: "mcp";
  registration: "session_instantiation";
  board: {
    kind: "canvas";
    id: string;
    label: string;
  };
}

export type SessionTaskSource = RegisteredBoardTaskSource;

export type SessionStatus =
  | "creating"
  | "ready"
  | "running"
  | "idle"
  | "waiting_approval"
  | "waiting_user"
  | "paused"
  | "degraded"
  | "recovering"
  | "error"
  | "closing"
  | "closed"
  | "archived";

export interface PendingApprovalInteraction {
  kind: "approval";
  interactionId: string;
  fingerprint: string;
  title: string;
  detail: string;
  command: string | null;
  requestedAt: string;
  approvalInput: string;
  denyInput: string;
  slackPromptTs?: string | null;
}

export interface PendingChoiceOption {
  id: string;
  label: string;
  input: string;
}

export interface PendingChoiceInteraction {
  kind: "choice";
  interactionId: string;
  fingerprint: string;
  title: string;
  detail: string;
  command: string | null;
  requestedAt: string;
  options: PendingChoiceOption[];
  slackPromptTs?: string | null;
}

export type PendingInteraction = PendingApprovalInteraction | PendingChoiceInteraction;

export type PlanningArtifactStatus = "draft" | "in_review" | "approved" | "changes_requested" | "continued";

export interface SessionPlanningArtifactSummary {
  title: string | null;
  summary: string | null;
  requestedBy: string | null;
  requestedAt: string | null;
  reviewerId: string | null;
  reviewedAt: string | null;
  lastAction: "requested_review" | "approved" | "changes_requested" | "continued" | null;
}

export interface SessionPlanningArtifactState {
  artifactId: string;
  revision: number;
  status: PlanningArtifactStatus;
  fingerprint: string;
  canvasId: string | null;
  summary: SessionPlanningArtifactSummary;
}

export interface PendingPlanReviewState {
  artifactId: string;
  revision: number;
  fingerprint: string;
  status: PlanningArtifactStatus;
  slackPromptTs: string | null;
  requestedAt: string;
  allowedActions: Array<"approve" | "changes_requested" | "continue">;
}

export interface HeartbeatState {
  lastTmuxSeenAt: string | null;
  lastProcessSeenAt: string | null;
  lastOutputAt: string | null;
  lastInputAt: string | null;
  lastSlackPostAt: string | null;
  heartbeatFailCount: number;
}

export interface TranscriptCursor {
  paneLine: number;
  lastText?: string;
}

export interface ContinueLoopState {
  actor: string;
  message: string;
  intervalMs: number;
  remainingRuns: number;
  nextRunAt: string;
  startedAt: string;
  totalRuns: number;
  completedRuns: number;
}

export interface RuntimeSlackImage {
  path: string | null;
  url: string | null;
  title: string | null;
  alt: string;
}

export interface RuntimeSlackVideo {
  path: string | null;
  url: string | null;
  title: string | null;
  alt: string;
}

export interface SessionSlackCanvasState {
  canvasId: string;
  channelUrl: string;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
}

export interface SessionSlackReplyState {
  turnId: string;
  replyNumber: number;
  updateNumber: number;
  actor: string;
  input: string;
  autoRequestMissingReply?: boolean;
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

export interface SessionRecord {
  sessionId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  runtime: RuntimeId;
  tmuxSession: string;
  tmuxTarget: string;
  cwd: string;
  sandboxProfile: SandboxProfileId;
  status: SessionStatus;
  ownerUserId: string;
  collaborators: string[];
  recoveryCount: number;
  retentionExpiresAt: string | null;
  lastError: string | null;
  lastInputText?: string | null;
  slackSideChannelToken: string;
  viewerAccessToken?: string | null;
  slackProtocolPrimedAt: string | null;
  pendingInteraction?: PendingInteraction | null;
  planningArtifact?: SessionPlanningArtifactState | null;
  pendingPlanReview?: PendingPlanReviewState | null;
  continueLoop?: ContinueLoopState | null;
  slackReplyCounter: number;
  slackReplyState: SessionSlackReplyState | null;
  runtimeCrashNotifiedAt: string | null;
  slackCanvas?: SessionSlackCanvasState | null;
  taskConfig: SessionTaskConfig;
  taskSource?: SessionTaskSource | null;
  transcriptCursor: TranscriptCursor;
  heartbeat: HeartbeatState;
  createdAt: string;
  updatedAt: string;
}

export interface AuditRecord {
  id: string;
  ts: string;
  actor: string;
  action: string;
  sessionId?: string;
  message: string;
  metadata?: Record<string, string>;
}

export interface HeroRegisteredChannel {
  teamId: string;
  channelId: string;
  createdBy: string;
  createdAt: string;
}

export interface HeroState {
  registeredChannels: HeroRegisteredChannel[];
  sessions: SessionRecord[];
  audit: AuditRecord[];
  processedEventIds: string[];
}

export interface RuntimeProviderCommandConfig {
  command: string;
  args: string[];
}

export interface RuntimeProviderConfig {
  codex: RuntimeProviderCommandConfig;
  claudeCode: RuntimeProviderCommandConfig;
  operatorShell: RuntimeProviderCommandConfig;
}

export interface HeroConfig {
  stateFile: string;
  auditDbFile: string;
  repoRoots: Map<string, string>;
  sandboxProfiles: Map<SandboxProfileId, SandboxProfile>;
  heartbeatTimeoutMs: number;
  retentionGraceMs: number;
  defaultShell: string;
  websitePort: number;
  runtimeProviders: RuntimeProviderConfig;
}

export interface HeroExecutionRef {
  executionUrl: string;
  executionTarget: string;
}

export interface SandboxProfile {
  id: SandboxProfileId;
  allowWrite: boolean;
  allowShell: boolean;
  networkAccess: "inherit" | "deny";
  pathEntries: string[];
  envAllowlist: string[];
}

export interface SessionCreateInput {
  teamId: string;
  channelId: string;
  threadTs: string;
  runtime: RuntimeId;
  cwd: string;
  sandboxProfile: SandboxProfileId;
  ownerUserId: string;
  collaborators?: string[];
  retentionExpiresAt?: string | null;
  taskConfig?: SessionTaskConfig;
  taskSource?: SessionTaskSource | null;
}

export interface TmuxCaptureChunk {
  text: string;
  nextCursor: TranscriptCursor;
}

export interface RuntimeLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface RuntimeHeartbeat {
  healthy: boolean;
  detail: string;
  observedAt: string;
}
