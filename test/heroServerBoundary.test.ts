import assert from "node:assert/strict";
import test from "node:test";

import { loadHeroServerConfig } from "../src/config.js";
import { evaluateDoctorChecks, TmuxSlackHeroSystem, createDefaultHeroConfig } from "../src/system.js";

test("hero server config reads HERO_* namespace instead of root slack wrapper env", () => {
  process.env.HERO_SLACK_BOT_TOKEN = "xoxb-hero";
  process.env.HERO_SLACK_APP_TOKEN = "xapp-hero";
  process.env.HERO_ALLOWED_REPO_ROOTS = "workspace=/tmp";
  process.env.HERO_ADMIN_USER_IDS = "U1,U2";

  const config = loadHeroServerConfig();
  assert.equal(config.slackBotToken, "xoxb-hero");
  assert.equal(config.slackAppToken, "xapp-hero");
  assert.equal(config.adminUserIds.has("U1"), true);
  assert.equal(config.hero.repoRoots.get("workspace"), "/tmp");
});

test("hero doctor reports missing repo roots instead of throwing", async () => {
  const config = createDefaultHeroConfig("/tmp/hero-doctor-test");
  config.repoRoots = new Map([["missing", "/definitely/missing/hero-root"]]);

  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const checks = await system.doctor();
  assert.equal(checks.some((check) => check === "repo_root_missing:missing=/definitely/missing/hero-root"), true);
});

test("system construction does not export HERO_TASK_BOARD_STORE_DIR into the global env", () => {
  const previous = process.env.HERO_TASK_BOARD_STORE_DIR;
  process.env.HERO_TASK_BOARD_STORE_DIR = "/tmp/should-not-be-overwritten";

  const config = createDefaultHeroConfig("/tmp/hero-env-isolation");
  void new TmuxSlackHeroSystem(config);

  assert.equal(process.env.HERO_TASK_BOARD_STORE_DIR, "/tmp/should-not-be-overwritten");

  if (previous === undefined) {
    delete process.env.HERO_TASK_BOARD_STORE_DIR;
  } else {
    process.env.HERO_TASK_BOARD_STORE_DIR = previous;
  }
});

test("hero server config no longer carries a local task-board store setting", () => {
  const previousBot = process.env.HERO_SLACK_BOT_TOKEN;
  const previousApp = process.env.HERO_SLACK_APP_TOKEN;
  const previousRoots = process.env.HERO_ALLOWED_REPO_ROOTS;
  const previousTaskBoardStore = process.env.HERO_TASK_BOARD_STORE_DIR;
  process.env.HERO_SLACK_BOT_TOKEN = "xoxb-hero";
  process.env.HERO_SLACK_APP_TOKEN = "xapp-hero";
  process.env.HERO_ALLOWED_REPO_ROOTS = "workspace=/tmp";
  process.env.HERO_TASK_BOARD_STORE_DIR = "/tmp/unused-task-board-store";

  const config = loadHeroServerConfig();

  assert.equal("taskBoardStoreDir" in config.hero, false);

  if (previousBot === undefined) {
    delete process.env.HERO_SLACK_BOT_TOKEN;
  } else {
    process.env.HERO_SLACK_BOT_TOKEN = previousBot;
  }
  if (previousApp === undefined) {
    delete process.env.HERO_SLACK_APP_TOKEN;
  } else {
    process.env.HERO_SLACK_APP_TOKEN = previousApp;
  }
  if (previousRoots === undefined) {
    delete process.env.HERO_ALLOWED_REPO_ROOTS;
  } else {
    process.env.HERO_ALLOWED_REPO_ROOTS = previousRoots;
  }
  if (previousTaskBoardStore === undefined) {
    delete process.env.HERO_TASK_BOARD_STORE_DIR;
  } else {
    process.env.HERO_TASK_BOARD_STORE_DIR = previousTaskBoardStore;
  }
});

test("evaluateDoctorChecks marks missing prerequisites as not ready", () => {
  assert.deepEqual(
    evaluateDoctorChecks([
      "state_dir=/tmp/hero",
      "repo_root_missing:workspace=/definitely/missing",
      "slack_canvas_read_missing:missing_scope:F123",
      "website_port=4318"
    ]),
    {
      ok: false,
      failingChecks: ["repo_root_missing:workspace=/definitely/missing", "slack_canvas_read_missing:missing_scope:F123"]
    }
  );

  assert.deepEqual(
    evaluateDoctorChecks([
      "state_dir=/tmp/hero",
      "repo_root:workspace=/tmp/hero",
      "website_port=4318"
    ]),
    {
      ok: true,
      failingChecks: []
    }
  );
});

test("hero doctor reports missing Slack canvas read scope when a live bound canvas cannot be read", async () => {
  const config = createDefaultHeroConfig("/tmp/hero-doctor-slack");
  const system = new TmuxSlackHeroSystem(config, {
    slackCanvasReadProbe: {
      checkCanvasRead: async () => ({
        ok: false,
        error: "missing_scope"
      })
    }
  });
  await system.init();
  const session = await system.store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.0001",
    runtime: "operator-shell",
    cwd: "/tmp/hero-doctor-slack",
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    slackCanvas: {
      canvasId: "F123",
      channelUrl: "https://app.slack.com/client/T1/C1",
      lastSyncedAt: null,
      lastSyncError: null
    }
  });

  const checks = await system.doctor();
  assert.equal(checks.includes("slack_canvas_read_missing:missing_scope:F123"), true);
});

test("hero doctor probes the resolved bound canvas id when the direct slackCanvas id is blank", async () => {
  const config = createDefaultHeroConfig("/tmp/hero-doctor-resolved-canvas");
  const seenCanvasIds: string[] = [];
  const system = new TmuxSlackHeroSystem(config, {
    slackCanvasReadProbe: {
      checkCanvasRead: async (canvasId) => {
        seenCanvasIds.push(canvasId);
        return {
          ok: true,
          error: null
        };
      }
    }
  });
  await system.init();
  const session = await system.store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.0002",
    runtime: "operator-shell",
    cwd: "/tmp/hero-doctor-resolved-canvas",
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    slackCanvas: {
      canvasId: "",
      channelUrl: "https://app.slack.com/client/T1/C1",
      lastSyncedAt: null,
      lastSyncError: null
    },
    taskSource: {
      kind: "registered_board",
      provider: "mcp",
      registration: "session_instantiation",
      board: {
        kind: "canvas",
        id: "F_RESOLVED",
        label: "Hero Tasks"
      }
    }
  });

  const checks = await system.doctor();
  assert.deepEqual(seenCanvasIds, ["F_RESOLVED"]);
  assert.equal(checks.includes("slack_canvas_read:F_RESOLVED"), true);
});

test("resetSessionView clears transcript and pending Slack reply state", async () => {
  const config = createDefaultHeroConfig("/tmp/hero-reset-session-view");
  const system = new TmuxSlackHeroSystem(config);
  await system.init();
  const session = await system.store.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.0003",
    runtime: "operator-shell",
    cwd: "/tmp/hero-reset-session-view",
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  await system.transcripts.appendChunks(system.sessionStatus(session.sessionId), [
    {
      text: "old output",
      nextCursor: {
        paneLine: 3
      }
    }
  ]);
  await system.store.updateSession(session.sessionId, {
    status: "waiting_user",
    lastInputText: "old prompt",
    slackReplyState: {
      turnId: "turn_1",
      replyNumber: 1,
      updateNumber: 2,
      actor: "U1",
      input: "old prompt",
      placeholderTs: "1.2",
      dispatched: true,
      structuredReplyDeadlineAt: null,
      status: "pending",
      sawStructuredEvent: false,
      finalReplyDelivered: false,
      finalReplyText: null,
      finalReplyImages: [],
      finalReplyVideos: [],
      lastProgressText: "working",
      lastProgressPostedAt: 1,
      progressHistory: ["1. working"],
      progressCount: 1
    },
    pendingInteraction: {
      kind: "choice",
      interactionId: "choice_1",
      fingerprint: "fp_1",
      title: "Need input",
      detail: "Pick one",
      command: null,
      requestedAt: "2026-04-02T00:00:00.000Z",
      options: [{ id: "a", label: "A", input: "a" }]
    },
    transcriptCursor: {
      paneLine: 3
    }
  });

  const updated = await system.resetSessionView(session.sessionId);

  assert.equal(updated.status, "ready");
  assert.equal(updated.lastInputText ?? null, null);
  assert.equal(updated.slackReplyState, null);
  assert.equal(updated.pendingInteraction ?? null, null);
  assert.deepEqual(updated.transcriptCursor, { paneLine: 0 });
  assert.deepEqual(await system.transcripts.readNormalizedTranscript(session.sessionId), []);
});
