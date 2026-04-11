import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ensureTaskHome,
  loadTaskHome,
  parseTaskHomeMarkdown,
  prepareTaskHomeForSessionStart,
  renderTaskHomeMarkdown,
  setTaskStatus,
  writeTask
} from "../src/taskHome.js";
import type { SessionTaskConfig } from "../src/types.js";

const canvasConfig: SessionTaskConfig = {
  provider: "mcp",
  homeKind: "canvas",
  homeLabel: "Pom Tasks",
  autoCreateHome: true
};

test("ensureTaskHome creates the canvas files on first session start", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-task-home-"));

  const ensured = await ensureTaskHome(dir, canvasConfig);

  assert.ok(ensured);
  assert.equal(ensured?.created, true);
  assert.equal(ensured?.state.label, "Pom Tasks");
  assert.equal(ensured?.state.tasks.length, 0);
  assert.equal((await fs.readFile(ensured!.paths.markdownPath, "utf8")).includes("# Pom Tasks"), true);
  assert.equal((await fs.readFile(ensured!.paths.statePath, "utf8")).includes("\"label\": \"Pom Tasks\""), true);
});

test("task home helpers can write tasks and move them across statuses", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-task-home-update-"));
  const ensured = await ensureTaskHome(dir, canvasConfig);
  assert.ok(ensured);

  const updated = await writeTask(dir, "Pom Tasks", {
    title: "Review the latest bug report",
    status: "queued",
    detail: "Check the latest Slack /hero failure."
  });
  const createdTask = updated.state.tasks.find((task) => task.title === "Review the latest bug report");
  assert.ok(createdTask);

  await setTaskStatus(dir, "Pom Tasks", createdTask!.id, "completed");
  const reloaded = await loadTaskHome(dir, "Pom Tasks");

  assert.equal(reloaded?.state.tasks.some((task) => task.id === createdTask!.id && task.status === "completed"), true);
  assert.equal((await fs.readFile(reloaded!.paths.markdownPath, "utf8")).includes("## Completed"), true);
});

test("prepareTaskHomeForSessionStart keeps a new board empty with the default template", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-task-home-session-start-"));

  const prepared = await prepareTaskHomeForSessionStart(dir, canvasConfig);

  assert.ok(prepared);
  assert.equal(prepared?.state.tasks.length, 0);

  const reloaded = await loadTaskHome(dir, "Pom Tasks");
  assert.equal(reloaded?.state.tasks.length, 0);
});

test("task home markdown preserves multiline task detail across render and parse", () => {
  const markdown = renderTaskHomeMarkdown({
    version: 1,
    kind: "canvas",
    label: "Pom Tasks",
    createdAt: "2026-04-02T00:00:00.000Z",
    updatedAt: "2026-04-02T00:00:00.000Z",
    tasks: [
      {
        id: "task-1",
        title: "Fix the Slack canvas parser",
        status: "active",
        detail: "Preserve task titles separately.\nAdd a regression test for repeated syncs.",
        createdAt: "2026-04-02T00:00:00.000Z",
        updatedAt: "2026-04-02T00:00:00.000Z"
      }
    ]
  });

  assert.match(markdown, /^  Preserve task titles separately\.$/m);
  assert.match(markdown, /^  Add a regression test for repeated syncs\.$/m);

  const parsed = parseTaskHomeMarkdown(markdown, "Pom Tasks");
  assert.deepEqual(parsed.tasks.map((task) => ({ title: task.title, detail: task.detail })), [
    {
      title: "Fix the Slack canvas parser",
      detail: "Preserve task titles separately.\nAdd a regression test for repeated syncs."
    }
  ]);
});
