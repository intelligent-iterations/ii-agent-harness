import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ContinuePromptStore } from "../src/continuePromptStore.js";

test("continue prompt store persists and reorders prompts by last use", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-continue-prompts-"));
  const store = new ContinuePromptStore(path.join(dir, "hero-continue-prompts.json"));

  const first = await store.rememberPrompt("Keep the queue flow alive.");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await store.rememberPrompt("Summarize only when the transcript gets noisy.");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const reused = await store.rememberPrompt("Keep the queue flow alive.");
  const prompts = await store.list();

  assert.equal(prompts.length, 2);
  assert.equal(prompts[0]?.text, "Keep the queue flow alive.");
  assert.equal(prompts[1]?.text, "Summarize only when the transcript gets noisy.");
  assert.equal(reused.id, first.id);
  assert.notEqual(reused.lastUsedAt, first.lastUsedAt);
  const raw = JSON.parse(await fs.readFile(path.join(dir, "hero-continue-prompts.json"), "utf8")) as { prompts: Array<{ text: string }> };
  assert.equal(raw.prompts.length, 2);
  assert.equal(raw.prompts.some((prompt) => prompt.text === second.text), true);
});
