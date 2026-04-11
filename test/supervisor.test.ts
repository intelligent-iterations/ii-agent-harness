import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDefaultSandboxProfiles } from "../src/sandbox.js";
import { RuntimeRegistry, type RuntimeAdapter } from "../src/runtime.js";
import { HeroStateStore } from "../src/stateStore.js";
import { HeroSupervisor } from "../src/supervisor.js";
import type { HeroConfig, PendingInteraction, RuntimeHeartbeat, SessionRecord } from "../src/types.js";
import type { StoredTranscriptChunk } from "../src/transcript.js";

class FakeRuntime implements RuntimeAdapter {
  constructor(
    public readonly id: "claude-code",
    private readonly healthy: boolean
  ) {}

  buildLaunchSpec(): never {
    throw new Error("not used");
  }

  async start(): Promise<void> {}
  async sendInput(): Promise<void> {}
  async renderSlackReply(_session: SessionRecord, _captured: StoredTranscriptChunk[]): Promise<string> {
    return "";
  }
  async detectPendingInteraction(_session: SessionRecord, _captured: StoredTranscriptChunk[]): Promise<PendingInteraction | null> {
    return null;
  }
  async stop(): Promise<void> {}
  async destroy(): Promise<void> {}
  supportsQueuedTurns(): boolean {
    return false;
  }
  supportsPlaceholderPrompts(): boolean {
    return false;
  }

  async heartbeat(_session: SessionRecord): Promise<RuntimeHeartbeat> {
    return {
      healthy: this.healthy,
      detail: this.healthy ? "ok" : "tmux session missing",
      observedAt: new Date().toISOString()
    };
  }
}

async function createFixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-supervisor-"));
  const stateFile = path.join(dir, "state.json");
  const config: HeroConfig = {
    stateFile,
    auditDbFile: path.join(dir, "audit.sqlite"),
    repoRoots: new Map([["workspace", dir]]),
    sandboxProfiles: createDefaultSandboxProfiles("/bin/zsh"),
    heartbeatTimeoutMs: 60_000,
    retentionGraceMs: 1_000,
    defaultShell: "/bin/zsh",
    websitePort: 4318,
    runtimeProviders: {
      codex: { command: "codex", args: [] },
      claudeCode: { command: "claude-private-codex", args: [] },
      operatorShell: { command: "/bin/zsh", args: ["-l"] }
    }
  };
  const store = new HeroStateStore(stateFile);
  await store.init();
  return { dir, config, store };
}

test("supervisor marks unhealthy sessions degraded", async () => {
  const { dir, config, store } = await createFixture();
  const session = await store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const registry = new RuntimeRegistry();
  registry.register(new FakeRuntime("claude-code", false));
  const supervisor = new HeroSupervisor(config, store, registry);

  const result = await supervisor.runOnce();
  assert.deepEqual(result.degraded, [session.sessionId]);
  assert.equal(store.getSession(session.sessionId)?.status, "degraded");
});

test("supervisor archives expired sessions", async () => {
  const { dir, config, store } = await createFixture();
  const session = await store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1",
    retentionExpiresAt: new Date(Date.now() - 5_000).toISOString()
  });

  const registry = new RuntimeRegistry();
  registry.register(new FakeRuntime("claude-code", true));
  const supervisor = new HeroSupervisor(config, store, registry);

  const result = await supervisor.runOnce();
  assert.deepEqual(result.archived, [session.sessionId]);
  assert.equal(store.getSession(session.sessionId)?.status, "archived");
});

test("supervisor clears stale crash state when a degraded session recovers", async () => {
  const { dir, config, store } = await createFixture();
  const session = await store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  await store.updateSession(session.sessionId, {
    status: "degraded",
    lastError: "tmux session missing",
    runtimeCrashNotifiedAt: "2026-04-04T18:00:00.000Z"
  });

  const registry = new RuntimeRegistry();
  registry.register(new FakeRuntime("claude-code", true));
  const supervisor = new HeroSupervisor(config, store, registry);

  const result = await supervisor.runOnce();
  assert.deepEqual(result.healthy, [session.sessionId]);
  assert.equal(store.getSession(session.sessionId)?.status, "idle");
  assert.equal(store.getSession(session.sessionId)?.lastError, null);
  assert.equal(store.getSession(session.sessionId)?.runtimeCrashNotifiedAt, null);
  assert.equal(store.getSession(session.sessionId)?.recoveryCount, 1);
  assert.equal(store.getSession(session.sessionId)?.heartbeat.heartbeatFailCount, 0);
});
