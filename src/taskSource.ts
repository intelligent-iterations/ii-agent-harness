import { normalizeTaskHomeLabel } from "./taskHome.js";
import type { SessionRecord, SessionTaskConfig, SessionTaskSource } from "./types.js";

export function buildSessionTaskSource(taskConfig: SessionTaskConfig | null | undefined): SessionTaskSource | null {
  if (!taskConfig || taskConfig.homeKind !== "canvas") {
    return null;
  }
  return {
    kind: "registered_board",
    provider: taskConfig.provider,
    registration: "session_instantiation",
    board: {
      kind: "canvas",
      id: "",
      label: normalizeTaskHomeLabel(taskConfig.homeLabel)
    }
  };
}

export function describeSessionTaskSource(taskSource: SessionTaskSource | null | undefined): string {
  if (!taskSource) {
    return "none";
  }
  return `${taskSource.kind}:${taskSource.board.kind}:${taskSource.board.label}`;
}

export function isRegisteredSlackCanvasId(value: string | null | undefined): value is string {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 && !normalized.startsWith("canvas:");
}

export function resolveBoundSlackCanvasId(
  session: Pick<SessionRecord, "slackCanvas" | "taskSource">
): string {
  const direct = session.slackCanvas?.canvasId?.trim() ?? "";
  if (direct) {
    return direct;
  }
  if (
    session.taskSource?.kind === "registered_board" &&
    session.taskSource.board.kind === "canvas" &&
    isRegisteredSlackCanvasId(session.taskSource.board.id)
  ) {
    return session.taskSource.board.id;
  }
  return "";
}
