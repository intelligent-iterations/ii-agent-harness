import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createHeroSlackBridge } from "../src/slackBridge.js";
import { TmuxSlackHeroSystem, createDefaultHeroConfig } from "../src/system.js";

class FocusedSlackClient {
  public posts: Array<{ ts: string; channel: string; thread_ts?: string; text: string; blocks?: Array<Record<string, unknown>> }> = [];
  public updates: Array<{ channel: string; ts: string; text: string; blocks?: Array<Record<string, unknown>> }> = [];
  public openedViews: Array<{ trigger_id: string; view: Record<string, unknown> }> = [];

  chat = {
    postMessage: async (args: {
      channel: string;
      thread_ts?: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }) => {
      const ts = `${this.posts.length + 1}.0001`;
      this.posts.push({ ts, ...args });
      return { ts };
    },
    update: async (args: {
      channel: string;
      ts: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }) => {
      const existing = this.posts.find((post) => post.ts === args.ts);
      if (existing) {
        existing.text = args.text;
        existing.blocks = args.blocks;
      }
      this.updates.push(args);
      return { ok: true };
    }
  };

  files = {
    uploadV2: async () => ({ ok: true })
  };

  conversations = {
    join: async () => ({ ok: true })
  };

  views = {
    open: async (args: { trigger_id: string; view: Record<string, unknown> }) => {
      this.openedViews.push(args);
      return { ok: true };
    }
  };
}

test("registration modal intro copy stays runtime-agnostic", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-runtime-copy-register-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");

  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FocusedSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  await bridge.handleCommand({
    command: {
      text: "register",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN",
      trigger_id: "trigger-register-runtime-copy"
    },
    respond: async () => undefined,
    client: slackClient
  });

  const openedView = slackClient.openedViews[0]?.view as { blocks?: Array<Record<string, unknown>> } | undefined;
  const introText = String((openedView?.blocks?.[0]?.text as { text?: string } | undefined)?.text ?? "");
  assert.match(introText, /Choose the repo, runtime, and sandbox level/i);
  assert.doesNotMatch(introText, /Codex/i);
});

test("non-codex progress updates keep the runtime name and do not fall back to Codex", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-runtime-copy-progress-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FocusedSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    },
    slackPolicy: {
      progressUpdateMinIntervalMs: 0
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("operator-shell").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "operator-shell",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("operator-shell").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Checking the shell state"
    }
  });
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Shell update delivered."
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(
    slackClient.updates.some((update) => update.text.includes("[Reply 1 | Update 2] _Operator Shell progress (1):_\n1. Checking the shell state")),
    true
  );
  assert.equal(slackClient.updates.some((update) => update.text.includes("_Codex progress")), false);
});

test("non-codex large reply summaries do not inject Codex copy", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-runtime-copy-summary-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FocusedSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("operator-shell").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "operator-shell",
    cwd: dir,
    sandboxProfile: "repo_write_with_shell",
    ownerUserId: "U1"
  });

  const longReply = [
    "I inspected the terminal workflow and found multiple follow-up changes.",
    "",
    "```diff",
    "- old shell workflow",
    "+ new shell workflow",
    "```",
    "",
    ...Array.from({ length: 180 }, (_, idx) => `+ operator-shell change ${idx} with context ${"x".repeat(40)}`)
  ].join("\n");
  system.sendInput = (async () => session) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("operator-shell").renderSlackReply = async () => longReply;

  const postCountBefore = slackClient.posts.length;
  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "show the shell summary",
      user: "U1"
    },
    body: {
      event_id: "Ev-runtime-copy-summary"
    }
  });

  const newPosts = slackClient.posts.slice(postCountBefore);
  assert.equal(newPosts.length, 1);
  assert.match(newPosts[0]?.text ?? "", /I inspected the terminal workflow and found multiple follow-up changes\./);
  assert.match(newPosts[0]?.text ?? "", /Full response kept off Slack for readability/);
  assert.doesNotMatch(newPosts[0]?.text ?? "", /Codex/);
});
