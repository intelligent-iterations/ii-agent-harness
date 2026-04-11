import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { HeroStateStore } from "../src/stateStore.js";

test("state store creates and updates sessions atomically", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-state-"));
  const store = new HeroStateStore(path.join(dir, "state.json"));
  await store.init();

  const session = await store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "123.456",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  assert.match(session.tmuxSession, /^hero_T1_C1_123_456$/);
  assert.match(session.slackSideChannelToken, /^slackside_/);
  assert.match(session.viewerAccessToken ?? "", /^viewer_/);
  assert.equal(session.slackProtocolPrimedAt, null);
  assert.equal(session.planningArtifact, null);
  assert.equal(session.pendingPlanReview, null);
  assert.equal(session.continueLoop, null);
  assert.equal(session.slackReplyState, null);
  assert.equal(session.runtimeCrashNotifiedAt, null);

  const updated = await store.setStatus(session.sessionId, "ready");
  assert.equal(updated.status, "ready");
  assert.equal(store.getSession(session.sessionId)?.status, "ready");
});

test("state store reset clears sessions and registrations", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-state-reset-"));
  const store = new HeroStateStore(path.join(dir, "state.json"));
  await store.init();

  await store.registerChannel("T1", "C1", "U1");
  await store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "123.456",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  await store.reset();

  assert.deepEqual(store.listSessions(), []);
  assert.equal(store.isChannelRegistered("T1", "C1"), false);
});

test("state store preserves planning artifact fields across reloads", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-state-planning-"));
  const store = new HeroStateStore(path.join(dir, "state.json"));
  await store.init();

  const created = await store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "123.456",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  await store.updateSession(created.sessionId, {
    planningArtifact: {
      artifactId: "plan_1",
      revision: 3,
      status: "in_review",
      fingerprint: "fp-123",
      canvasId: "F_PLAN",
      summary: {
        title: "Hero plan",
        summary: "Review the MCP-first artifact flow.",
        requestedBy: "U1",
        requestedAt: "2026-04-03T00:00:00.000Z",
        reviewerId: null,
        reviewedAt: null,
        lastAction: "requested_review"
      }
    },
    pendingPlanReview: {
      artifactId: "plan_1",
      revision: 3,
      fingerprint: "fp-123",
      status: "in_review",
      slackPromptTs: "1712.001",
      requestedAt: "2026-04-03T00:00:00.000Z",
      allowedActions: ["approve", "changes_requested", "continue"]
    }
  });

  const reloaded = new HeroStateStore(path.join(dir, "state.json"));
  await reloaded.init();
  const session = reloaded.getSession(created.sessionId);

  assert.deepEqual(session?.planningArtifact, {
    artifactId: "plan_1",
    revision: 3,
    status: "in_review",
    fingerprint: "fp-123",
    canvasId: "F_PLAN",
    summary: {
      title: "Hero plan",
      summary: "Review the MCP-first artifact flow.",
      requestedBy: "U1",
      requestedAt: "2026-04-03T00:00:00.000Z",
      reviewerId: null,
      reviewedAt: null,
      lastAction: "requested_review"
    }
  });
  assert.deepEqual(session?.pendingPlanReview, {
    artifactId: "plan_1",
    revision: 3,
    fingerprint: "fp-123",
    status: "in_review",
    slackPromptTs: "1712.001",
    requestedAt: "2026-04-03T00:00:00.000Z",
    allowedActions: ["approve", "changes_requested", "continue"]
  });
});

test("state store returns cloned session snapshots instead of live mutable records", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-state-clone-"));
  const store = new HeroStateStore(path.join(dir, "state.json"));
  await store.init();

  const created = await store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "123.456",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  created.status = "closed";

  const snapshot = store.getSession(created.sessionId);
  assert.equal(snapshot?.status, "creating");

  if (!snapshot) {
    throw new Error("Expected session snapshot");
  }

  snapshot.status = "error";
  assert.equal(store.getSession(created.sessionId)?.status, "creating");
});
