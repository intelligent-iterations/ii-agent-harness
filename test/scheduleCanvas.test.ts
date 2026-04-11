import assert from "node:assert/strict";
import test from "node:test";

import {
  buildContinueLoopScheduleEntry,
  defaultScheduleCanvasMarkdown,
  parseScheduleCanvas,
  renderScheduleCanvasMarkdown
} from "../src/scheduleCanvas.js";
import type { ContinueLoopState, SessionRecord } from "../src/types.js";

function buildSession(): SessionRecord {
  return {
    sessionId: "sess_1",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    tmuxSession: "tmux",
    tmuxTarget: "tmux:0.0",
    cwd: "/tmp",
    sandboxProfile: "repo_write",
    status: "running",
    ownerUserId: "U1",
    collaborators: [],
    recoveryCount: 0,
    retentionExpiresAt: null,
    lastError: null,
    slackSideChannelToken: "token",
    slackProtocolPrimedAt: null,
    pendingInteraction: null,
    continueLoop: null,
    slackReplyCounter: 0,
    slackReplyState: null,
    runtimeCrashNotifiedAt: null,
    slackCanvas: null,
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    taskSource: null,
    transcriptCursor: {
      paneLine: 0
    },
    heartbeat: {
      lastTmuxSeenAt: null,
      lastProcessSeenAt: null,
      lastOutputAt: null,
      lastInputAt: null,
      lastSlackPostAt: null,
      heartbeatFailCount: 0
    },
    createdAt: "2026-04-02T00:00:00.000Z",
    updatedAt: "2026-04-02T00:00:00.000Z"
  };
}

function buildLoop(): ContinueLoopState {
  return {
    actor: "website",
    message: "keep working",
    intervalMs: 20 * 60_000,
    remainingRuns: 6,
    nextRunAt: "2026-04-02T01:02:18.756Z",
    startedAt: "2026-04-02T00:42:18.756Z",
    totalRuns: 7,
    completedRuns: 1
  };
}

test("defaultScheduleCanvasMarkdown creates the managed schedule table header", () => {
  const markdown = defaultScheduleCanvasMarkdown();
  assert.match(markdown, /^# schedule/m);
  assert.match(markdown, /\| ID \| Kind \| Status \| Interval Minutes \|/);
});

test("renderScheduleCanvasMarkdown round-trips continue loop entries", () => {
  const entry = buildContinueLoopScheduleEntry(buildSession(), buildLoop(), "active", "Prompt: keep working");
  const markdown = renderScheduleCanvasMarkdown([entry]);
  const parsed = parseScheduleCanvas(markdown);

  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.entries.length, 1);
  assert.deepEqual(parsed.entries[0], entry);
});

test("parseScheduleCanvas reports malformed rows", () => {
  const parsed = parseScheduleCanvas([
    "# schedule",
    "",
    "| ID | Kind | Status | Interval Minutes | Started At (UTC) | Next Run At (UTC) | Total Runs | Completed Runs | Target | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| broken | continue_loop | maybe | nope | invalid | invalid | x | y | target | notes |"
  ].join("\n"));

  assert.equal(parsed.entries.length, 0);
  assert.equal(parsed.issues.length > 0, true);
  assert.match(parsed.issues[0] ?? "", /format needs fixing/i);
});

test("parseScheduleCanvas accepts Slack's empty managed schedule canvas html shape", () => {
  const parsed = parseScheduleCanvas([
    "<h1>schedule</h1>",
    "<h1>schedule</h1>",
    "<p><i>Managed by tmux-slack-hero schedule sync. Keep the header row intact and use ISO-8601 UTC timestamps.</i></p>"
  ].join("\n"));

  assert.deepEqual(parsed.entries, []);
  assert.deepEqual(parsed.issues, []);
});
