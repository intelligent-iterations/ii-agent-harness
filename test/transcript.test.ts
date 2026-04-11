import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TranscriptStore, normalizeTranscriptText } from "../src/transcript.js";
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

test("normalizeTranscriptText strips ANSI and redacts secrets", () => {
  const input = "\u001b[31msecret xoxb-123 gh0? no\u001b[0m\nreal gho_abc123";
  const normalized = normalizeTranscriptText(input);
  assert.equal(normalized.includes("\u001b["), false);
  assert.match(normalized, /\[REDACTED\]/);
});

test("transcript store appends and reads normalized transcript chunks", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-transcript-"));
  const store = new TranscriptStore(dir);
  const session = createSession(dir);

  await store.appendChunks(session, [
    {
      text: "hello \u001b[31mworld\u001b[0m xoxb-123",
      nextCursor: {
        paneLine: 3
      }
    }
  ]);

  const normalized = await store.readNormalizedTranscript(session.sessionId);
  assert.deepEqual(normalized, ["hello world [REDACTED]"]);
});

test("transcript store can clear a session transcript file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-transcript-clear-"));
  const store = new TranscriptStore(dir);
  const session = createSession(dir);

  await store.appendChunks(session, [
    {
      text: "hello world",
      nextCursor: {
        paneLine: 1
      }
    }
  ]);

  await store.clear(session.sessionId);

  const normalized = await store.readNormalizedTranscript(session.sessionId);
  assert.deepEqual(normalized, []);
});
