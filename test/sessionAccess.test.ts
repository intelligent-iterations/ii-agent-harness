import assert from "node:assert/strict";
import test from "node:test";

import { resolveSessionByViewerToken, sessionCanvasViewerPath, sessionViewerPath } from "../src/sessionAccess.js";

test("session viewer paths prefer the viewer token when present", () => {
  assert.equal(
    sessionViewerPath({
      sessionId: "sess_1",
      viewerAccessToken: "viewer_123"
    }),
    "/session-access/viewer_123"
  );
  assert.equal(
    sessionCanvasViewerPath({
      sessionId: "sess_1",
      viewerAccessToken: "viewer_123"
    }),
    "/session-access/viewer_123/canvas"
  );
});

test("session viewer paths fall back to raw session routes when no viewer token exists", () => {
  assert.equal(
    sessionViewerPath({
      sessionId: "sess_1",
      viewerAccessToken: ""
    }),
    "/sessions/sess_1"
  );
  assert.equal(
    sessionCanvasViewerPath({
      sessionId: "sess_1",
      viewerAccessToken: null
    }),
    "/sessions/sess_1/canvas"
  );
});

test("resolveSessionByViewerToken finds active sessions and ignores closed ones", () => {
  assert.equal(
    resolveSessionByViewerToken("viewer_live", [
      { viewerAccessToken: "viewer_old", status: "closed" },
      { viewerAccessToken: "viewer_live", status: "running" }
    ])?.viewerAccessToken,
    "viewer_live"
  );
  assert.equal(
    resolveSessionByViewerToken("viewer_old", [
      { viewerAccessToken: "viewer_old", status: "closed" }
    ]),
    null
  );
});
