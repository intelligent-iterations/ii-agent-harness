import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createHeroSlackBridge } from "../src/slackBridge.js";
import { TmuxSlackHeroSystem, createDefaultHeroConfig } from "../src/system.js";

class FakeSlackClient {
  public posts: Array<{ channel: string; thread_ts?: string; text: string }> = [];
  public updates: Array<{ channel: string; ts: string; text: string }> = [];

  chat = {
    postMessage: async (args: { channel: string; thread_ts?: string; text: string }) => {
      this.posts.push(args);
      return { ts: `${this.posts.length}.0001` };
    },
    update: async (args: { channel: string; ts: string; text: string }) => {
      this.updates.push(args);
      return { ok: true };
    }
  };

  conversations = {
    join: async (_args: { channel: string }) => ({ ok: true })
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 250): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("hero slack bridge can poll replies with injected zero-wait timing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-polling-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U1"]),
    now: (() => {
      let current = 1_000;
      return () => {
        current += 1;
        return current;
      };
    })(),
    sleep: async () => undefined,
    polling: {
      initialPollMs: 0,
      activePollMs: 0,
      maxWaitMs: 25,
      idlePollsBeforeReply: 1
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  system.runtimeRegistry.get("codex").sendInput = async () => undefined;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "fast deterministic reply";
  system.tmux.capture = async () => [];

  await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  await bridge.handleMessage({
    event: {
      channel: "C1",
      text: "reply now",
      user: "U1",
      ts: "2.1"
    },
    body: {
      event_id: "Ev_fast_poll"
    }
  });

  await waitFor(
    () =>
      slackClient.posts.some((post) => post.text.includes("fast deterministic reply")) ||
      slackClient.updates.some((update) => update.text.includes("fast deterministic reply"))
  );

  assert.equal(
    slackClient.posts.some((post) => post.text.includes("fast deterministic reply")) ||
      slackClient.updates.some((update) => update.text.includes("fast deterministic reply")),
    true
  );
});
