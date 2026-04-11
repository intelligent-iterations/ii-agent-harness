import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TmuxSlackHeroSystem, createDefaultHeroConfig } from "../src/system.js";
import type { SessionRecord } from "../src/types.js";

test("hero system end-to-end local proof updates audit db after create/send/capture", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-proof-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  let sentText = "";
  let cursor = 0;

  system.runtimeRegistry.get("codex").start = async () => undefined;
  system.runtimeRegistry.get("codex").sendInput = async (_session: SessionRecord, input: string) => {
    sentText = input;
  };
  system.tmux.capture = async () => [
    {
      text: `codex reply to: ${sentText}`,
      nextCursor: {
        paneLine: ++cursor
      }
    }
  ];

  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  await system.sendInput(session.sessionId, "hello codex");
  const captured = await system.captureTranscript(session.sessionId);
  await system.recordAssistantReply(session.sessionId, captured[0]?.normalizedText ?? "");

  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.normalizedText, "codex reply to: hello codex");

  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.length >= 3, true);
  assert.equal(messages.some((message) => message.role === "user" && message.body === "hello codex"), true);
  assert.equal(messages.some((message) => message.role === "assistant" && message.body.includes("codex reply")), true);
});
