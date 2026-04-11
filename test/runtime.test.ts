import assert from "node:assert/strict";
import test from "node:test";

import { ClaudeCodeRuntimeAdapter, CodexRuntimeAdapter, detectCodexPlaceholderPrompt } from "../src/runtime.js";
import type { RuntimeProviderCommandConfig, SessionRecord } from "../src/types.js";

class FakeTmux {
  public literalCalls: Array<{ target: string; input: string }> = [];
  public keyCalls: Array<{ target: string; keys: string[] }> = [];

  async sendLiteral(target: string, input: string): Promise<void> {
    this.literalCalls.push({ target, input });
  }

  async sendKeys(target: string, ...keys: string[]): Promise<void> {
    this.keyCalls.push({ target, keys });
  }
}

const codexCommand: RuntimeProviderCommandConfig = {
  command: "codex",
  args: []
};

const claudeCommand: RuntimeProviderCommandConfig = {
  command: "claude-private-codex",
  args: ["--verbose"]
};

function buildSession(runtime: SessionRecord["runtime"] = "codex"): SessionRecord {
  return {
    sessionId: "sess_1",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime,
    tmuxSession: "hero_T1_C1_1_1",
    tmuxTarget: "hero_T1_C1_1_1:0.0",
    cwd: "/tmp/repo",
    sandboxProfile: "operator",
    status: "ready",
    ownerUserId: "U1",
    collaborators: [],
    recoveryCount: 0,
    retentionExpiresAt: null,
    lastError: null,
    lastInputText: null,
    slackSideChannelToken: "slackside_1",
    slackProtocolPrimedAt: null,
    pendingInteraction: null,
    continueLoop: null,
    slackReplyCounter: 0,
    slackReplyState: null,
    runtimeCrashNotifiedAt: null,
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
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
    createdAt: "2026-03-28T00:00:00.000Z",
    updatedAt: "2026-03-28T00:00:00.000Z"
  };
}

test("codex runtime submits prompts with literal paste plus Escape Enter", async () => {
  const tmux = new FakeTmux();
  const adapter = new CodexRuntimeAdapter(
    tmux as any,
    {
      buildLaunchEnv: () => ({})
    } as any,
    4318,
    codexCommand
  );

  await adapter.sendInput(buildSession(), "Reply with exactly READY and nothing else.");

  assert.deepEqual(tmux.literalCalls, [
    {
      target: "hero_T1_C1_1_1:0.0",
      input: "Reply with exactly READY and nothing else."
    }
  ]);
  assert.deepEqual(tmux.keyCalls, [
    {
      target: "hero_T1_C1_1_1:0.0",
      keys: ["Escape"]
    },
    {
      target: "hero_T1_C1_1_1:0.0",
      keys: ["Enter"]
    }
  ]);
});

test("codex runtime launch spec mounts the hero-task MCP server", () => {
  const tmux = new FakeTmux();
  const adapter = new CodexRuntimeAdapter(
    tmux as any,
    {
      buildLaunchEnv: () => ({})
    } as any,
    4318,
    codexCommand
  );

  const session = buildSession();
  const spec = adapter.buildLaunchSpec(session);
  const joinedArgs = spec.args.join(" ");

  assert.match(joinedArgs, new RegExp(`mcp_servers\\.hero-task\\.command="${process.execPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.match(joinedArgs, /mcp_servers\.hero-task\.args=\["--import","[^"]+tsx\/dist\/loader\.mjs"/);
  assert.match(joinedArgs, /mcp_servers\.hero-task\.env\.HERO_TASK_HOME_LABEL="Hero Tasks"/);
  assert.doesNotMatch(joinedArgs, /mcp_servers\.hero-task\.env\.HERO_TASK_SESSION_CWD=/);
  assert.match(spec.env.HERO_TASK_SOURCE_SPEC ?? "", /"kind":"registered_board"/);
  assert.match(spec.env.HERO_TASK_SOURCE_SPEC ?? "", /"label":"Hero Tasks"/);
  assert.equal("HERO_TASK_BOARD_STORE_DIR" in spec.env, false);
});

test("codex runtime forwards the bound Slack canvas id to the hero-task MCP server", () => {
  const tmux = new FakeTmux();
  const adapter = new CodexRuntimeAdapter(
    tmux as any,
    {
      buildLaunchEnv: () => ({})
    } as any,
    4318,
    codexCommand
  );

  const session = {
    ...buildSession(),
    slackCanvas: {
      canvasId: "F_SYNCED",
      channelUrl: "https://app.slack.com/client/T1/C1",
      lastSyncedAt: null,
      lastSyncError: null
    },
    taskSource: {
      kind: "registered_board" as const,
      provider: "mcp" as const,
      registration: "session_instantiation" as const,
      board: {
        kind: "canvas" as const,
        id: "F_SYNCED",
        label: "Hero Tasks"
      }
    }
  };

  const spec = adapter.buildLaunchSpec(session);
  const joinedArgs = spec.args.join(" ");

  assert.match(joinedArgs, /mcp_servers\.hero-task\.env\.HERO_TASK_SLACK_CANVAS_ID="F_SYNCED"/);
});

test("claude runtime launch spec uses configured command and permission mapping", () => {
  const tmux = new FakeTmux();
  const adapter = new ClaudeCodeRuntimeAdapter(
    tmux as any,
    {
      buildLaunchEnv: () => ({ BASE_ENV: "1" })
    } as any,
    4318,
    claudeCommand
  );

  const spec = adapter.buildLaunchSpec(buildSession("claude-code"));

  assert.equal(spec.command, "claude-private-codex");
  assert.deepEqual(spec.args, ["--verbose", "--permission-mode", "bypassPermissions"]);
  assert.equal(spec.env.BASE_ENV, "1");
  assert.equal(spec.env.HERO_SESSION_ID, "sess_1");
  assert.equal(spec.env.HERO_TASK_MCP_REQUIRED, "1");
});

test("claude runtime uses narrower permission mode for repo-write sessions", () => {
  const tmux = new FakeTmux();
  const adapter = new ClaudeCodeRuntimeAdapter(
    tmux as any,
    {
      buildLaunchEnv: () => ({})
    } as any,
    4318,
    claudeCommand
  );

  const session = {
    ...buildSession("claude-code"),
    sandboxProfile: "repo_write" as const
  };
  const spec = adapter.buildLaunchSpec(session);

  assert.deepEqual(spec.args, ["--verbose", "--permission-mode", "acceptEdits"]);
});

test("codex runtime extracts replies when the stored input is the wrapped Slack turn prompt", async () => {
  const tmux = new FakeTmux();
  const adapter = new CodexRuntimeAdapter(
    tmux as any,
    {
      buildLaunchEnv: () => ({})
    } as any,
    4318,
    codexCommand
  );

  const session = {
    ...buildSession(),
    lastInputText: [
      "Slack reply requirement for this turn:",
      "- Before finishing, send the user-facing Slack reply using the Slack side-channel final event.",
      "- If there is truly nothing user-facing to say, send a brief final event saying execution finished with no user-facing reply.",
      "",
      "User request:",
      "hello"
    ].join("\n")
  };

  const reply = await adapter.renderSlackReply(session, [
    {
      ts: "2026-03-28T00:00:01.000Z",
      sessionId: session.sessionId,
      rawText: "forge-dev style transcript",
      normalizedText: ["› hello", "", "• Final clean answer."].join("\n"),
      nextCursorPaneLine: 1
    }
  ]);

  assert.equal(reply, "Final clean answer.");
});

test("codex runtime detects free-text placeholder prompts like @filename after the latest input", () => {
  const transcript = [
    "› continue the refactor",
    "",
    "• Sent.",
    "",
    "› Write tests for @filename"
  ].join("\n");

  assert.equal(detectCodexPlaceholderPrompt(transcript, "continue the refactor"), "Write tests for @filename");
});

test("codex runtime ignores plain follow-up prompts that do not contain placeholders", () => {
  const transcript = [
    "› continue the refactor",
    "",
    "• Sent.",
    "",
    "› Continue"
  ].join("\n");

  assert.equal(detectCodexPlaceholderPrompt(transcript, "continue the refactor"), null);
});
