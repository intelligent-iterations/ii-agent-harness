import type { SessionRecord } from "./types.js";

function normalizeToken(value: string | null | undefined): string {
  return value?.trim() ?? "";
}

export function sessionViewerPath(session: Pick<SessionRecord, "sessionId" | "viewerAccessToken">): string {
  const token = normalizeToken(session.viewerAccessToken);
  if (token) {
    return `/session-access/${encodeURIComponent(token)}`;
  }
  return `/sessions/${encodeURIComponent(session.sessionId)}`;
}

export function sessionCanvasViewerPath(session: Pick<SessionRecord, "sessionId" | "viewerAccessToken">): string {
  return `${sessionViewerPath(session)}/canvas`;
}

export function resolveSessionByViewerToken<T extends Pick<SessionRecord, "viewerAccessToken" | "status">>(
  token: string,
  sessions: T[]
): T | null {
  const normalized = normalizeToken(token);
  if (!normalized) {
    return null;
  }
  return (
    sessions.find(
      (session) =>
        normalizeToken(session.viewerAccessToken) === normalized &&
        session.status !== "closed" &&
        session.status !== "archived"
    ) ?? null
  );
}
