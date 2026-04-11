import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { test, expect } from "@playwright/test";

import { AuditDatabase } from "../src/auditDb.js";
import type { SessionRecord } from "../src/types.js";
import { HeroWebsite } from "../src/website.js";

test("hero website renders sessions and conversation history", async ({ page }) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-website-browser-"));
  const auditDb = new AuditDatabase(path.join(dir, "audit.sqlite"));
  auditDb.init();

  const session: SessionRecord = {
    sessionId: "sess_browser",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1000.0001",
    runtime: "codex",
    tmuxSession: "hero_T1_C1_1000_0001",
    tmuxTarget: "hero_T1_C1_1000_0001:0.0",
    cwd: process.cwd(),
    sandboxProfile: "repo_write" as const,
    status: "running" as const,
    ownerUserId: "U1",
    collaborators: [],
    recoveryCount: 0,
    retentionExpiresAt: null,
    lastError: null,
    slackSideChannelToken: "slackside_test",
    slackProtocolPrimedAt: null,
    slackReplyCounter: 0,
    slackReplyState: null,
    runtimeCrashNotifiedAt: null,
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
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  auditDb.recordEvent({
    session,
    name: "session.create",
    kind: "internal",
    direction: "system",
    role: "system",
    body: "session created for browser test",
    attributes: { "hero.event": "session.create" }
  });
  auditDb.recordEvent({
    session,
    name: "message.user",
    kind: "internal",
    direction: "input",
    role: "user",
    body: "# Browser proof input\n\n- first item\n- second item\n\n```ts\nconst ok = true;\n```",
    attributes: { "hero.event": "message.user" }
  });

  const reservedPort = await new Promise<number>((resolve, reject) => {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not resolve browser test port"));
        return;
      }
      const { port } = address;
      probe.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });

  const website = new HeroWebsite(auditDb, reservedPort);
  const server = website.createServer();
  const address = await new Promise<AddressInfo>((resolve) => {
    server.listen(reservedPort, "127.0.0.1", () => {
      resolve(server.address() as AddressInfo);
    });
  });

  try {
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await expect(page.getByRole("heading", { name: "ii-agent-harness" })).toBeVisible();
    await expect(page.getByRole("button", { name: /sess_browser/ })).toBeVisible();
    await expect(page.getByText("Execution URL:")).toBeVisible();
    await page.getByRole("button", { name: "Conversation" }).click();
    await expect(page.getByRole("heading", { name: "Browser proof input" })).toBeVisible();
    await expect(page.getByText("first item")).toBeVisible();
    await expect(page.locator(".code-block")).toContainText("const ok = true;");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await fs.rm(dir, { recursive: true, force: true });
  }

  assert.equal(true, true);
});
