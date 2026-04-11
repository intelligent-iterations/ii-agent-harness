import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { notifyRestartedSessions } from "../src/server.js";
import { TmuxSlackHeroSystem, createDefaultHeroConfig } from "../src/system.js";

class FakeRestartSlackClient {
  public posts: Array<{ channel: string; text: string }> = [];
  public apiCalls: Array<{ method: string; options?: Record<string, unknown> }> = [];
  public failCanvasEdit = false;
  public failingChannels = new Set<string>();

  chat = {
    postMessage: async (args: { channel: string; text: string }) => {
      if (this.failingChannels.has(args.channel)) {
        const failure = new Error("Slack error: channel_not_found") as Error & { data?: { error: string } };
        failure.data = { error: "channel_not_found" };
        throw failure;
      }
      this.posts.push(args);
      return { ok: true };
    }
  };

  apiCall = async (method: string, options?: Record<string, unknown>) => {
    this.apiCalls.push({ method, options });
    if (method === "conversations.canvases.create") {
      const channelId = String(options?.channel_id ?? "");
      return { ok: true, canvas_id: `F_${channelId}` };
    }
    if (method === "canvases.edit" || method === "canvases.access.set") {
      if (this.failCanvasEdit && method === "canvases.edit") {
        const failure = new Error("Slack error: canvas_not_found") as Error & { data?: { error: string } };
        failure.data = { error: "canvas_not_found" };
        throw failure;
      }
      return { ok: true };
    }
    if (method === "conversations.info") {
      const channelId = String(options?.channel ?? "");
      return {
        ok: true,
        channel: {
          properties: {
            canvas: {
              id: `F_${channelId}`
            }
          }
        }
      };
    }
    throw new Error(`Unexpected apiCall: ${method}`);
  };
}

test("notifyRestartedSessions restores the active session canvas per channel", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-server-restart-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");

  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();
  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;

  const oldSession = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: repoDir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(oldSession.sessionId, { status: "idle" });

  const newSession = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.2",
    runtime: "codex",
    cwd: repoDir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(newSession.sessionId, { status: "running" });

  const slackClient = new FakeRestartSlackClient();
  await notifyRestartedSessions({
    system,
    sessions: [oldSession, newSession],
    websitePort: 4318,
    slackClient
  });

  assert.equal(slackClient.posts.length, 2);
  assert.equal(slackClient.posts[0]?.text.includes(`Active session restored: \`${newSession.sessionId}\``), true);
  assert.equal(slackClient.posts[0]?.text.includes("slack canvas id: `F_C1`"), true);
  assert.equal(slackClient.posts[0]?.text.includes("slack canvas: <https://app.slack.com/client/T1/C1|Open Slack canvas>"), true);
  assert.equal(slackClient.posts[1]?.text.includes("Canvas restored for this session."), true);
  assert.equal(slackClient.apiCalls.some((call) => call.method === "conversations.canvases.create"), true);
  assert.equal(system.store.getActiveSessionByChannel("C1")?.slackCanvas?.canvasId, "F_C1");
});

test("notifyRestartedSessions tolerates canvas restore failures and still posts restart status", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-server-restart-canvas-failure-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");

  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();
  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;

  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: repoDir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, { status: "running" });

  const slackClient = new FakeRestartSlackClient();
  slackClient.failCanvasEdit = true;

  await notifyRestartedSessions({
    system,
    sessions: [session],
    websitePort: 4318,
    slackClient
  });

  assert.equal(slackClient.posts.some((post) => post.text.includes("Hero app restarted.")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes(`Active session restored: \`${session.sessionId}\``)), true);
});

test("notifyRestartedSessions shows the resolved task-source canvas id when slackCanvas id is blank", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-server-restart-resolved-canvas-id-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");

  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();
  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;

  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: repoDir,
    sandboxProfile: "operator",
    ownerUserId: "U1",
    taskSource: {
      kind: "registered_board",
      provider: "mcp",
      registration: "session_instantiation",
      board: {
        kind: "canvas",
        id: "F_BOUND",
        label: "Hero Tasks"
      }
    }
  });
  await system.store.updateSession(session.sessionId, {
    status: "running",
    slackCanvas: {
      canvasId: "",
      channelUrl: "https://app.slack.com/client/T1/C1",
      lastSyncedAt: null,
      lastSyncError: null
    }
  });

  const posts: Array<{ channel: string; text: string }> = [];
  await notifyRestartedSessions({
    system,
    sessions: [system.store.getSession(session.sessionId)!],
    websitePort: 4318,
    slackClient: {
      chat: {
        postMessage: async (args: { channel: string; text: string }) => {
          posts.push(args);
          return { ok: true };
        }
      }
    }
  });

  assert.equal(posts.some((post) => post.text.includes("slack canvas id: `F_BOUND`")), true);
});

test("notifyRestartedSessions reports degraded restart state when doctor has failing checks", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-server-restart-degraded-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");

  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config, {
    slackCanvasReadProbe: {
      checkCanvasRead: async () => ({ ok: false, error: "missing_scope" })
    }
  });
  await system.init();
  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;

  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: repoDir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    status: "running",
    slackCanvas: {
      canvasId: "F_C1",
      channelUrl: "https://app.slack.com/client/T1/C1",
      lastSyncedAt: null,
      lastSyncError: null
    }
  });

  const slackClient = new FakeRestartSlackClient();
  await notifyRestartedSessions({
    system,
    sessions: [session],
    websitePort: 4318,
    slackClient
  });

  assert.equal(slackClient.posts.some((post) => post.text.includes("Hero app restarted in degraded mode.")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("failing_checks: slack_canvas_read_missing:missing_scope:F_C1")), true);
});

test("notifyRestartedSessions does not rewrite an existing Slack canvas during restart", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-server-restart-existing-canvas-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");

  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();
  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;

  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: repoDir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    status: "running",
    slackCanvas: {
      canvasId: "F_EXISTING",
      channelUrl: "https://app.slack.com/client/T1/C1",
      lastSyncedAt: "2026-03-30T00:00:00.000Z",
      lastSyncError: null
    }
  });

  const slackClient = new FakeRestartSlackClient();
  await notifyRestartedSessions({
    system,
    sessions: [session],
    websitePort: 4318,
    slackClient
  });

  assert.equal(slackClient.apiCalls.some((call) => call.method === "canvases.edit"), false);
  assert.equal(slackClient.apiCalls.some((call) => call.method === "canvases.access.set"), true);
});

test("notifyRestartedSessions tolerates channel_not_found restart posts and keeps bootstrapping", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-server-restart-channel-not-found-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");

  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();
  await system.store.registerChannel("T1", "C_BAD", "U1");
  await system.store.registerChannel("T1", "C_GOOD", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;

  const badSession = await system.createSession({
    teamId: "T1",
    channelId: "C_BAD",
    threadTs: "1.1",
    runtime: "codex",
    cwd: repoDir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  const goodSession = await system.createSession({
    teamId: "T1",
    channelId: "C_GOOD",
    threadTs: "1.2",
    runtime: "codex",
    cwd: repoDir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(badSession.sessionId, { status: "running" });
  await system.store.updateSession(goodSession.sessionId, { status: "running" });

  const slackClient = new FakeRestartSlackClient();
  slackClient.failingChannels.add("C_BAD");

  await notifyRestartedSessions({
    system,
    sessions: [badSession, goodSession],
    websitePort: 4318,
    slackClient
  });

  assert.equal(slackClient.posts.some((post) => post.channel === "C_GOOD" && post.text.includes("Hero app restarted.")), true);
  assert.equal(slackClient.posts.some((post) => post.channel === "C_BAD"), false);
  assert.equal(system.auditDb.listMessages(badSession.sessionId).some((message) => message.metadataJson?.includes("restart.status_post_failed")), true);
});
