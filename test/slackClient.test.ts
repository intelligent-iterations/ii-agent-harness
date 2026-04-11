import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createFileBackedSlackWebClient,
  resolveEnvValue,
  resolveHeroSlackBotToken
} from "../src/slackClient.js";

test("file-backed slack client rereads HERO_SLACK_BOT_TOKEN from the env file between calls", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-slack-client-"));
  const envFile = path.join(dir, ".env");
  await fs.writeFile(envFile, "HERO_SLACK_BOT_TOKEN=xoxb-first\n", "utf8");

  const seenTokens: string[] = [];
  const client = createFileBackedSlackWebClient({
    envFilePath: envFile,
    createClient: (token) => ({
      apiCall: async () => {
        seenTokens.push(token);
        return { ok: true };
      },
      chat: {
        postMessage: async () => {
          seenTokens.push(token);
          return { ts: "1.0001" };
        },
        update: async () => {
          seenTokens.push(token);
          return { ok: true };
        }
      },
      files: {
        uploadV2: async () => {
          seenTokens.push(token);
          return { ok: true };
        }
      },
      views: {
        open: async () => {
          seenTokens.push(token);
          return { ok: true };
        }
      },
      conversations: {
        join: async () => {
          seenTokens.push(token);
          return { ok: true };
        }
      }
    })
  });

  await client.chat.postMessage({ channel: "C1", text: "first" });
  await fs.writeFile(envFile, "HERO_SLACK_BOT_TOKEN=xoxb-second\n", "utf8");
  await client.apiCall?.("auth.test");

  assert.deepEqual(seenTokens, ["xoxb-first", "xoxb-second"]);
});

test("hero slack bot token resolver prefers the env file over stale process env", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-slack-token-"));
  const envFile = path.join(dir, ".env");
  await fs.writeFile(envFile, "HERO_SLACK_BOT_TOKEN=xoxb-from-file\n", "utf8");

  assert.equal(
    resolveHeroSlackBotToken({
      envFilePath: envFile,
      env: {
        ...process.env,
        HERO_SLACK_BOT_TOKEN: "xoxb-stale-process"
      }
    }),
    "xoxb-from-file"
  );
});

test("env resolver falls back to process env when the file is missing", () => {
  assert.equal(
    resolveEnvValue({
      key: "HERO_SLACK_BOT_TOKEN",
      envFilePath: path.join(os.tmpdir(), "missing-hero-env"),
      env: {
        ...process.env,
        HERO_SLACK_BOT_TOKEN: "xoxb-process"
      }
    }),
    "xoxb-process"
  );
});
