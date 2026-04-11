import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AuditDatabase } from "../src/auditDb.js";
import type { SessionRecord } from "../src/types.js";

function createSession(dir: string): SessionRecord {
  const now = new Date().toISOString();
  return {
    sessionId: "sess_1",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "claude-code",
    tmuxSession: "hero_T1_C1_1_1",
    tmuxTarget: "hero_T1_C1_1_1:0.0",
    cwd: dir,
    sandboxProfile: "repo_write",
    status: "ready",
    ownerUserId: "U1",
    collaborators: [],
    recoveryCount: 0,
    retentionExpiresAt: null,
    lastError: null,
    slackSideChannelToken: "slackside_test",
    slackProtocolPrimedAt: null,
    slackReplyCounter: 0,
    slackReplyState: null,
    runtimeCrashNotifiedAt: null,
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    transcriptCursor: { paneLine: 0 },
    heartbeat: {
      lastTmuxSeenAt: null,
      lastProcessSeenAt: null,
      lastOutputAt: null,
      lastInputAt: null,
      lastSlackPostAt: null,
      heartbeatFailCount: 0
    },
    createdAt: now,
    updatedAt: now
  };
}

test("audit db records sessions, messages, and spans", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-audit-"));
  const db = new AuditDatabase(path.join(dir, "audit.sqlite"));
  db.init();
  const session = createSession(dir);

  db.recordEvent({
    session,
    name: "message.user",
    kind: "internal",
    direction: "input",
    role: "user",
    body: "hello world",
    attributes: {
      "hero.event": "message.user"
    }
  });

  const sessions = db.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.messageCount, 1);

  const messages = db.listMessages(session.sessionId);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.body, "hello world");

  const spans = db.listSpans(session.sessionId);
  assert.equal(spans.length, 1);
  assert.match(spans[0]?.attributesJson ?? "", /messaging\.system/);
});
