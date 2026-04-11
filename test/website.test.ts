import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AuditDatabase } from "../src/auditDb.js";
import { HeroWebsite, renderHtml } from "../src/website.js";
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
    viewerAccessToken: "viewer_test",
    slackProtocolPrimedAt: null,
    slackReplyCounter: 0,
    slackReplyState: null,
    runtimeCrashNotifiedAt: null,
    slackCanvas: {
      canvasId: "F_CANVAS",
      channelUrl: "https://app.slack.com/client/T1/C1",
      lastSyncedAt: null,
      lastSyncError: null
    },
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

test("website html includes audit shell headings", () => {
  const html = renderHtml();
  assert.match(html, /tmux-slack-hero/);
  assert.match(html, /Conversation/);
  assert.match(html, /Spans/);
  assert.match(html, /Execution URL/);
  assert.match(html, /Operator Snapshot/);
});

test("website html does not hardcode Codex-specific waiting copy in the reply composer", () => {
  const html = renderHtml();
  assert.doesNotMatch(html, /When Codex is waiting/);
  assert.match(html, /When the runtime is waiting/);
  assert.match(html, /function runtimeDisplayName\(runtime\)/);
});

test("website api serves sessions and messages", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-web-"));
  const db = new AuditDatabase(path.join(dir, "audit.sqlite"));
  db.init();
  const session = createSession(dir);
  let submittedInput: { sessionId: string; input: string } | null = null;
  db.recordEvent({
    session,
    name: "message.user",
    kind: "internal",
    direction: "input",
    role: "user",
    body: "hello website"
  });
  db.recordEvent({
    session,
    name: "message.assistant",
    kind: "internal",
    direction: "output",
    role: "assistant",
    body: "Agent reply for website"
  });

  const website = new HeroWebsite(db, 4318, {
    listSessionStates: () => [session],
    getSessionState: () => ({
      ...session,
      status: "waiting_user",
      pendingInteraction: {
        kind: "choice",
        interactionId: "choice_1",
        fingerprint: "pick one",
        title: "Codex needs your choice",
        detail: "Choose how to continue.",
        command: null,
        requestedAt: session.createdAt,
        options: [
          { id: "1", label: "Continue", input: "1" },
          { id: "2", label: "Cancel", input: "2" }
        ]
      }
    }),
    readCanvas: async () => ({
      label: "Hero Tasks",
      markdown: "# Hero Tasks\n\nSlack-only canvas body.\n"
    }),
    handleSessionInput: async (input) => {
      submittedInput = input;
      return { ok: true };
    }
  });
  const server = website.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not resolve test server address");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const sessions = (await fetch(`${baseUrl}/api/sessions`).then((res) => res.json())) as Array<{
    sessionId: string;
    executionUrl: string;
    executionTarget: string;
    pendingInteraction: { kind: string } | null;
    taskSource: { kind: string; board?: { label?: string } } | null;
    canvasUrl: string | null;
  }>;
  const messages = (await fetch(`${baseUrl}/api/sessions/${session.sessionId}/messages`).then((res) => res.json())) as Array<{ body: string }>;
  const canvas = (await fetch(`${baseUrl}/api/sessions/${session.sessionId}/canvas`).then((res) => res.json())) as {
    markdown: string;
    canvasUrl: string;
  };
  const inputResponse = await fetch(`${baseUrl}/api/sessions/${session.sessionId}/input`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      input: "1"
    })
  }).then((res) => res.json());
  const sessionPage = await fetch(`${baseUrl}/sessions/${session.sessionId}`).then((res) => res.text());
  const canvasPage = await fetch(`${baseUrl}/sessions/${session.sessionId}/canvas`).then((res) => res.text());
  const sharedPage = await fetch(`${baseUrl}/session-access/${session.viewerAccessToken}`).then((res) => res.text());
  const sharedCanvasPage = await fetch(`${baseUrl}/session-access/${session.viewerAccessToken}/canvas`).then((res) => res.text());

  assert.equal(sessions[0]?.sessionId, session.sessionId);
  assert.match(sessions[0]?.executionUrl ?? "", /\/session-access\/viewer_test$/);
  assert.equal(sessions[0]?.executionTarget, "tmux:sess_1");
  assert.equal(sessions[0]?.pendingInteraction?.kind, "choice");
  assert.equal(sessions[0]?.taskSource?.kind, "registered_board");
  assert.equal(sessions[0]?.taskSource?.board?.label, "Hero Tasks");
  assert.match(sessions[0]?.canvasUrl ?? "", /\/session-access\/viewer_test\/canvas$/);
  assert.match(canvas.markdown, /# Hero Tasks/);
  assert.match(canvas.canvasUrl, /\/session-access\/viewer_test\/canvas$/);
  assert.equal(messages.some((message) => message.body === "hello website"), true);
  assert.deepEqual(inputResponse, { ok: true });
  assert.deepEqual(submittedInput, { sessionId: "sess_1", input: "1" });
  assert.match(sessionPage, /Execution URL/);
  assert.match(sessionPage, /Continue Loop/);
  assert.match(sessionPage, /Agent Replies/);
  assert.match(sessionPage, /Task Source/);
  assert.match(sessionPage, /id="continue-interval-minutes" type="number" min="1" step="1" value="20"/);
  assert.match(canvasPage, /Canvas View/);
  assert.match(canvasPage, /# Hero Tasks/);
  assert.match(sharedPage, /Shared Session View/);
  assert.match(sharedPage, /Agent reply for website/);
  assert.match(sharedPage, /Open shared canvas view/);
  assert.match(sharedCanvasPage, /Canvas View/);
  assert.match(sharedCanvasPage, /Back to session/);

  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test("website tokenized session-access APIs read and write through the viewer token", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-web-session-access-api-"));
  const db = new AuditDatabase(path.join(dir, "audit.sqlite"));
  db.init();
  const session = createSession(dir);
  let submittedInput: { sessionId: string; input: string } | null = null;
  let continueRequest:
    | { sessionId: string; prompt: string; hours: number | null; intervalMinutes: number | null; savePrompt: boolean }
    | null = null;
  let continueCancel: { sessionId: string } | null = null;

  db.recordEvent({
    session,
    name: "message.user",
    kind: "internal",
    direction: "input",
    role: "user",
    body: "hello token"
  });

  const website = new HeroWebsite(db, 4318, {
    listSessionStates: () => [session],
    getSessionState: () => session,
    readCanvas: async () => ({
      label: "Hero Tasks",
      markdown: "# Hero Tasks\n\nToken canvas body.\n"
    }),
    readTranscript: async (sessionId) => [`transcript for ${sessionId}`],
    handleSessionInput: async (input) => {
      submittedInput = input;
      return { ok: true };
    },
    handleContinueRequest: async (input) => {
      continueRequest = input;
      return { text: "Continue loop queued." };
    },
    handleContinueCancel: async (input) => {
      continueCancel = input;
      return { text: "Continue loop cancelled." };
    }
  });
  const server = website.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not resolve test server address");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const sessionInfo = await fetch(`${baseUrl}/api/session-access/${session.viewerAccessToken}/session`).then((res) => res.json()) as {
    sessionId: string;
    executionUrl: string;
    canvasUrl: string | null;
  };
  const messages = await fetch(`${baseUrl}/api/session-access/${session.viewerAccessToken}/messages`).then((res) => res.json()) as Array<{ body: string }>;
  const spans = await fetch(`${baseUrl}/api/session-access/${session.viewerAccessToken}/spans`).then((res) => res.json()) as Array<unknown>;
  const transcript = await fetch(`${baseUrl}/api/session-access/${session.viewerAccessToken}/transcript`).then((res) => res.json()) as { text: string };
  const canvas = await fetch(`${baseUrl}/api/session-access/${session.viewerAccessToken}/canvas`).then((res) => res.json()) as {
    markdown: string;
    canvasUrl: string;
  };
  const inputResponse = await fetch(`${baseUrl}/api/session-access/${session.viewerAccessToken}/input`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      input: "please continue"
    })
  }).then((res) => res.json());
  const continueResponse = await fetch(`${baseUrl}/api/session-access/${session.viewerAccessToken}/continue`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      prompt: "keep working",
      hours: 2,
      intervalMinutes: 20,
      savePrompt: true
    })
  }).then((res) => res.json());
  const cancelResponse = await fetch(`${baseUrl}/api/session-access/${session.viewerAccessToken}/continue`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      cancel: true
    })
  }).then((res) => res.json());
  const missing = await fetch(`${baseUrl}/api/session-access/viewer_missing/session`);

  assert.equal(sessionInfo.sessionId, session.sessionId);
  assert.match(sessionInfo.executionUrl, /\/session-access\/viewer_test$/);
  assert.match(sessionInfo.canvasUrl ?? "", /\/session-access\/viewer_test\/canvas$/);
  assert.equal(messages.some((message) => message.body === "hello token"), true);
  assert.equal(spans.length > 0, true);
  assert.match(transcript.text, /transcript for sess_1/);
  assert.match(canvas.markdown, /Token canvas body/);
  assert.match(canvas.canvasUrl, /\/session-access\/viewer_test\/canvas$/);
  assert.deepEqual(inputResponse, { ok: true });
  assert.deepEqual(submittedInput, { sessionId: session.sessionId, input: "please continue" });
  assert.deepEqual(continueResponse, { ok: true, message: "Continue loop queued." });
  assert.deepEqual(continueRequest, {
    sessionId: session.sessionId,
    prompt: "keep working",
    hours: 2,
    intervalMinutes: 20,
    savePrompt: true
  });
  assert.deepEqual(cancelResponse, { ok: true, message: "Continue loop cancelled." });
  assert.deepEqual(continueCancel, { sessionId: session.sessionId });
  assert.equal(missing.status, 404);

  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test("website canvas routes use the resolved task-source canvas id when slackCanvas id is blank", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-web-resolved-canvas-id-"));
  const db = new AuditDatabase(path.join(dir, "audit.sqlite"));
  db.init();

  const session = {
    ...createSession(dir),
    slackCanvas: {
      canvasId: "",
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
        id: "F_BOUND",
        label: "Hero Tasks"
      }
    }
  };
  let readCanvasCalls = 0;
  const website = new HeroWebsite(db, 4318, {
    getSessionState: () => session,
    readCanvas: async () => {
      readCanvasCalls += 1;
      return {
        label: "Hero Tasks",
        markdown: "# Hero Tasks\n\nResolved canvas body.\n"
      };
    }
  });
  const server = website.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not resolve test server address");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const canvasApi = await fetch(`${baseUrl}/api/sessions/${session.sessionId}/canvas`);
  const canvasPage = await fetch(`${baseUrl}/sessions/${session.sessionId}/canvas`);

  assert.equal(canvasApi.status, 200);
  assert.equal(canvasPage.status, 200);
  assert.equal(readCanvasCalls, 2);
  assert.match(await canvasPage.text(), /Resolved canvas body/);

  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test("website serves transcript api and runtime side-channel ingress", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-web-side-channel-"));
  const db = new AuditDatabase(path.join(dir, "audit.sqlite"));
  db.init();

  let handlerArgs: { sessionId: string; token: string; payload: unknown } | null = null;
  const website = new HeroWebsite(db, 4318, {
    readTranscript: async (sessionId) => [`transcript for ${sessionId}`, "line two"],
    handleRuntimeSlackEvent: async (args) => {
      handlerArgs = args;
      return { status: 200, body: { ok: true } };
    }
  });
  const server = website.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not resolve test server address");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const transcript = (await fetch(`${baseUrl}/api/sessions/sess_1/transcript`).then((res) => res.json())) as { text: string };
  const sideChannelResponse = await fetch(`${baseUrl}/api/internal/sessions/sess_1/slack`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer token_123"
    },
    body: JSON.stringify({
      kind: "progress",
      text: "Working"
    })
  }).then((res) => res.json());

  assert.match(transcript.text, /transcript for sess_1/);
  assert.deepEqual(sideChannelResponse, { ok: true });
  assert.deepEqual(handlerArgs, {
    sessionId: "sess_1",
    token: "token_123",
    payload: {
      kind: "progress",
      text: "Working"
    }
  });

  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test("website serves continue prompts and queues continue requests", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-web-continue-"));
  const db = new AuditDatabase(path.join(dir, "audit.sqlite"));
  db.init();

  let continueRequest:
    | { sessionId: string; prompt: string; hours: number | null; intervalMinutes: number | null; savePrompt: boolean }
    | null = null;
  let continueCancel: { sessionId: string } | null = null;
  const website = new HeroWebsite(db, 4318, {
    getContinuePrompts: async () => [
      {
        id: "continue_prompt_1",
        text: "Keep pushing the queue flow every two minutes.",
        createdAt: "2026-03-25T00:00:00.000Z",
        updatedAt: "2026-03-25T00:00:00.000Z",
        lastUsedAt: "2026-03-25T00:00:00.000Z"
      }
    ],
    handleContinueRequest: async (input) => {
      continueRequest = input;
      return { text: "queued from website" };
    },
    handleContinueCancel: async (input) => {
      continueCancel = input;
      return { text: "cancelled from website" };
    }
  });
  const server = website.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not resolve test server address");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const prompts = (await fetch(`${baseUrl}/api/continue-prompts`).then((res) => res.json())) as Array<{ text: string }>;
  const continueResponse = await fetch(`${baseUrl}/api/sessions/sess_1/continue`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      prompt: "Run the queue flow again and keep Slack clean.",
      hours: 2,
      intervalMinutes: 2,
      savePrompt: true
    })
  }).then((res) => res.json());
  const cancelResponse = await fetch(`${baseUrl}/api/sessions/sess_1/continue`, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      cancel: true
    })
  }).then((res) => res.json());

  assert.equal(prompts[0]?.text, "Keep pushing the queue flow every two minutes.");
  assert.deepEqual(continueResponse, { ok: true, message: "queued from website" });
  assert.deepEqual(cancelResponse, { ok: true, message: "cancelled from website" });
  assert.deepEqual(continueRequest, {
    sessionId: "sess_1",
    prompt: "Run the queue flow again and keep Slack clean.",
    hours: 2,
    intervalMinutes: 2,
    savePrompt: true
  });
  assert.deepEqual(continueCancel, { sessionId: "sess_1" });

  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});
