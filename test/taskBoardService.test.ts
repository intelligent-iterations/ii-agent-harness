import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  TaskBoardImportPermissionError,
  __testOnly,
  findReusableChannelCanvasByLabel,
  importTaskBoardFromCanvas,
  provisionTaskBoardForSession
} from "../src/taskBoardService.js";

class FakeTaskBoardClient {
  public apiCalls: Array<{ method: string; options?: Record<string, unknown> }> = [];

  constructor(
    private readonly markdownByCanvasId: Map<string, string>,
    private readonly filesInfoErrorByCanvasId = new Map<string, string>()
  ) {}

  async apiCall(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.apiCalls.push({ method, options });
    if (method === "files.info") {
      const canvasId = String(options?.file ?? "");
      const error = this.filesInfoErrorByCanvasId.get(canvasId);
      if (error) {
        const failure = new Error(`Slack error: ${error}`) as Error & { data?: { error: string } };
        failure.data = { error };
        throw failure;
      }
      const markdown = this.markdownByCanvasId.get(canvasId);
      if (!markdown) {
        throw new Error(`Unknown canvas: ${canvasId}`);
      }
      return {
        ok: true,
        file: {
          id: canvasId,
          url_private_download: `data:text/plain;charset=utf-8,${encodeURIComponent(markdown)}`
        }
      };
    }
    if (method === "conversations.canvases.create") {
      return { ok: true, canvas_id: "F_NEW" };
    }
    throw new Error(`Unexpected method: ${method}`);
  }
}

test("findReusableChannelCanvasByLabel only auto-reuses unique exact matches", () => {
  assert.deepEqual(
    findReusableChannelCanvasByLabel(
      [
        { canvasId: "F_1", label: "Hero Tasks" },
        { canvasId: "F_2", label: "Hero Tasks" }
      ],
      "Hero Tasks"
    ),
    null
  );
  assert.deepEqual(
    findReusableChannelCanvasByLabel(
      [
        { canvasId: "F_1", label: "Hero Tasks" },
        { canvasId: "F_2", label: "Pom Tasks" }
      ],
      "Hero Tasks"
    ),
    { canvasId: "F_1", label: "Hero Tasks" }
  );
});

test("provisionTaskBoardForSession binds an existing Slack canvas without creating a mirrored local task store", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-task-board-service-"));
  const client = new FakeTaskBoardClient(
    new Map([
      [
        "F_EXISTING",
        [
          "# Hero Tasks",
          "",
          "_Managed by tmux-slack-hero task home MCP server._",
          "",
          "Updated: 2026-03-29T00:00:00.000Z",
          "",
          "## Active",
          "- [task-1] Fix registration flow",
          "  Keep the board binding real.",
          "",
          "## Queued",
          "- None",
          "",
          "## Blocked",
          "- None",
          "",
          "## Completed",
          "- None",
          ""
        ].join("\n")
      ]
    ])
  );

  const provisioned = await provisionTaskBoardForSession({
    command: {
      team_id: "T1",
      channel_id: "C1"
    },
    client,
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    selectedExistingCanvas: {
      canvasId: "F_EXISTING",
      label: "Hero Tasks"
    },
    newCanvasLabel: ""
  });

  assert.equal(provisioned.taskSource?.board.id, "F_EXISTING");
  assert.equal(provisioned.slackCanvas?.canvasId, "F_EXISTING");
  assert.equal(provisioned.slackCanvas?.lastSyncError, null);
  assert.equal(provisioned.warning, null);
});

test("provisionTaskBoardForSession seeds a new Slack canvas with the managed empty task template", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-task-board-service-new-canvas-"));
  const client = new FakeTaskBoardClient(new Map());

  const provisioned = await provisionTaskBoardForSession({
    command: {
      team_id: "T1",
      channel_id: "C1"
    },
    client,
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    selectedExistingCanvas: null,
    newCanvasLabel: "Fresh Tasks"
  });

  assert.equal(provisioned.taskSource?.board.id, "F_NEW");
  const createCall = client.apiCalls.find((call) => call.method === "conversations.canvases.create");
  assert.ok(createCall);
  const markdown = (createCall?.options?.document_content as { markdown?: unknown } | undefined)?.markdown;
  assert.equal(typeof markdown, "string");
  assert.match(String(markdown), /^# Fresh Tasks$/m);
  assert.match(String(markdown), /^## Active$/m);
  assert.match(String(markdown), /^## Queued$/m);
  assert.match(String(markdown), /^## Blocked$/m);
  assert.match(String(markdown), /^## Completed$/m);
  assert.match(String(markdown), /^- None$/m);
});

test("provisionTaskBoardForSession still binds an existing Slack canvas when files:read is missing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-task-board-service-missing-scope-"));
  const client = new FakeTaskBoardClient(new Map(), new Map([["F_EXISTING", "missing_scope"]]));

  const provisioned = await provisionTaskBoardForSession({
    command: {
      team_id: "T1",
      channel_id: "C1"
    },
    client,
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    selectedExistingCanvas: {
      canvasId: "F_EXISTING",
      label: "Hero Tasks"
    },
    newCanvasLabel: ""
  });

  assert.equal(provisioned.taskSource?.board.id, "F_EXISTING");
  assert.equal(provisioned.slackCanvas?.canvasId, "F_EXISTING");
  assert.equal(provisioned.slackCanvas?.lastSyncError, null);
  assert.equal(provisioned.warning, null);
});

test("importTaskBoardFromCanvas reuses the shared Slack canvas reader for readable boards", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-task-board-import-ok-"));
  const client = new FakeTaskBoardClient(
    new Map([
      [
        "F_EXISTING",
        [
          "# Hero Tasks",
          "",
          "_Managed by tmux-slack-hero task home MCP server._",
          "",
          "Updated: 2026-03-29T00:00:00.000Z",
          "",
          "## Active",
          "- None",
          "",
          "## Queued",
          "- None",
          "",
          "## Blocked",
          "- None",
          "",
          "## Completed",
          "- None",
          ""
        ].join("\n")
      ]
    ])
  );

  await importTaskBoardFromCanvas({
    taskSource: {
      kind: "registered_board",
      provider: "mcp",
      registration: "session_instantiation",
      board: {
        kind: "canvas",
        id: "F_EXISTING",
        label: "Hero Tasks"
      }
    },
    label: "Hero Tasks",
    canvasId: "F_EXISTING",
    client
  });

  assert.equal(client.apiCalls.some((call) => call.method === "files.info" && call.options?.file === "F_EXISTING"), true);
});

test("importTaskBoardFromCanvas maps missing files:read to TaskBoardImportPermissionError", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-task-board-import-missing-scope-"));
  const client = new FakeTaskBoardClient(new Map(), new Map([["F_EXISTING", "missing_scope"]]));

  await assert.rejects(
    importTaskBoardFromCanvas({
      taskSource: {
        kind: "registered_board",
        provider: "mcp",
        registration: "session_instantiation",
        board: {
          kind: "canvas",
          id: "F_EXISTING",
          label: "Hero Tasks"
        }
      },
      label: "Hero Tasks",
      canvasId: "F_EXISTING",
      client
    }),
    (error: unknown) =>
      error instanceof TaskBoardImportPermissionError &&
      error.message === "This Slack app needs files:read to attach an existing task board canvas."
  );
});

test("__testOnly.verifySlackCanvasReadable maps missing files:read to TaskBoardImportPermissionError", async () => {
  const client = new FakeTaskBoardClient(new Map(), new Map([["F_EXISTING", "missing_scope"]]));

  await assert.rejects(
    __testOnly.verifySlackCanvasReadable("F_EXISTING", client),
    (error: unknown) =>
      error instanceof TaskBoardImportPermissionError &&
      error.message === "This Slack app needs files:read to attach an existing task board canvas."
  );
});
