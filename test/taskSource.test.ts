import assert from "node:assert/strict";
import test from "node:test";

import { buildSessionTaskSource, isRegisteredSlackCanvasId, resolveBoundSlackCanvasId } from "../src/taskSource.js";

test("isRegisteredSlackCanvasId accepts real Slack canvas ids and rejects placeholders", () => {
  assert.equal(isRegisteredSlackCanvasId("F12345"), true);
  assert.equal(isRegisteredSlackCanvasId("canvas:hero-tasks"), false);
  assert.equal(isRegisteredSlackCanvasId(""), false);
  assert.equal(isRegisteredSlackCanvasId(undefined), false);
});

test("resolveBoundSlackCanvasId prefers the explicit session Slack canvas id", () => {
  assert.equal(
    resolveBoundSlackCanvasId({
      slackCanvas: {
        canvasId: "F_SYNCED",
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
          id: "F_FALLBACK",
          label: "Hero Tasks"
        }
      }
    } as const),
    "F_SYNCED"
  );
});

test("resolveBoundSlackCanvasId falls back to a real registered board id", () => {
  assert.equal(
    resolveBoundSlackCanvasId({
      slackCanvas: null,
      taskSource: {
        kind: "registered_board",
        provider: "mcp",
        registration: "session_instantiation",
        board: {
          kind: "canvas",
          id: "F_BOUND",
          label: "Hero Tasks"
        }
      }
    } as const),
    "F_BOUND"
  );
});

test("resolveBoundSlackCanvasId ignores placeholder task-source ids", () => {
  assert.equal(
    resolveBoundSlackCanvasId({
      slackCanvas: null,
      taskSource: {
        kind: "registered_board",
        provider: "mcp",
        registration: "session_instantiation",
        board: {
          kind: "canvas",
          id: "canvas:hero-tasks",
          label: "Hero Tasks"
        }
      }
    } as const),
    ""
  );
});

test("buildSessionTaskSource does not invent a synthetic canvas id before binding", () => {
  assert.deepEqual(
    buildSessionTaskSource({
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    }),
    {
      kind: "registered_board",
      provider: "mcp",
      registration: "session_instantiation",
      board: {
        kind: "canvas",
        id: "",
        label: "Hero Tasks"
      }
    }
  );
});
