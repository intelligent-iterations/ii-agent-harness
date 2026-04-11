import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  parseContinueArgs,
  parseHeroControlSelection,
  parseRuntimeSlackEventPayload,
  parseSlackCanvasUrl,
  resolveRepoSelection
} from "../src/slackBridgeModel.js";

test("parseContinueArgs keeps message text and scheduling flags pure and deterministic", () => {
  assert.deepEqual(parseContinueArgs(["keep", "going", "--hours", "2", "--interval-minutes", "15"]), {
    message: "keep going",
    hours: 2,
    intervalMs: 15 * 60 * 1_000,
    cancel: false,
    inspect: false,
    extendHours: null,
    shortenHours: null
  });
  assert.deepEqual(parseContinueArgs(["--cancel"]), {
    message: "continue",
    hours: null,
    intervalMs: null,
    cancel: true,
    inspect: false,
    extendHours: null,
    shortenHours: null
  });
  assert.deepEqual(parseContinueArgs(["--inspect"]), {
    message: "continue",
    hours: null,
    intervalMs: null,
    cancel: false,
    inspect: true,
    extendHours: null,
    shortenHours: null
  });
  assert.deepEqual(parseContinueArgs(["ship", "it", "--extend-hours", "3"]), {
    message: "ship it",
    hours: null,
    intervalMs: null,
    cancel: false,
    inspect: false,
    extendHours: 3,
    shortenHours: null
  });
  assert.throws(() => parseContinueArgs(["--extend-hours", "2", "--shorten-hours", "1"]), /either `--extend-hours` or `--shorten-hours`/);
  assert.throws(() => parseContinueArgs(["--inspect", "--cancel"]), /only one of `--cancel`, `--inspect`, `--extend-hours`, or `--shorten-hours`/);
  assert.throws(() => parseContinueArgs(["--hours", "2"]), /Use `--hours` together/);
});

test("resolveRepoSelection prevents escaping the selected repo", () => {
  const repo = path.join(path.sep, "tmp", "repo");
  assert.deepEqual(resolveRepoSelection(repo, "apps/api"), {
    label: "repo",
    cwd: path.join(repo, "apps", "api")
  });
  assert.throws(() => resolveRepoSelection(repo, "/etc"), /Repo subpath must be relative/);
  assert.throws(() => resolveRepoSelection(repo, "../escape"), /Repo subpath must stay inside the selected repo/);
});

test("parseHeroControlSelection validates runtime and sandbox values", () => {
  assert.deepEqual(
    parseHeroControlSelection({
      selectedRepoPath: "/tmp/repo",
      subpath: "apps/web",
      runtime: "codex",
      sandboxProfile: "repo_write",
      taskHomeKind: "canvas",
      existingTaskHomeLabel: "",
      taskHomeLabel: "Forge Tasks",
      defaultRuntime: "claude-code"
    }),
    {
      repoPath: "/tmp/repo",
      label: "repo",
      cwd: path.join(path.sep, "tmp", "repo", "apps", "web"),
      runtime: "codex",
      sandboxProfile: "repo_write",
      taskConfig: {
        provider: "mcp",
        homeKind: "canvas",
        homeLabel: "Forge Tasks",
        autoCreateHome: true
      }
    }
  );
  assert.throws(
    () =>
      parseHeroControlSelection({
        selectedRepoPath: "/tmp/repo",
        subpath: "",
        runtime: "bad-runtime",
        sandboxProfile: "repo_write",
        taskHomeKind: "canvas",
        existingTaskHomeLabel: "",
        taskHomeLabel: "",
        defaultRuntime: "codex"
      }),
    /Unsupported runtime/
  );
  assert.throws(
    () =>
      parseHeroControlSelection({
        selectedRepoPath: "/tmp/repo",
        subpath: "",
        runtime: "codex",
        sandboxProfile: "bad-sandbox",
        taskHomeKind: "canvas",
        existingTaskHomeLabel: "",
        taskHomeLabel: "",
        defaultRuntime: "codex"
      }),
    /Unsupported sandbox profile/
  );
  assert.throws(
    () =>
      parseHeroControlSelection({
        selectedRepoPath: "/tmp/repo",
        subpath: "",
        runtime: "codex",
        sandboxProfile: "repo_write",
        taskHomeKind: "bad-home",
        existingTaskHomeLabel: "",
        taskHomeLabel: "",
        defaultRuntime: "codex"
      }),
    /Unsupported task home/
  );
});

test("parseHeroControlSelection prefers an existing canvas label over creating a new one", () => {
  assert.deepEqual(
    parseHeroControlSelection({
      selectedRepoPath: "/tmp/repo",
      subpath: "",
      runtime: "codex",
      sandboxProfile: "operator",
      taskHomeKind: "canvas",
      existingTaskHomeLabel: "Shared Tasks",
      taskHomeLabel: "Fresh Tasks",
      defaultRuntime: "codex"
    }).taskConfig,
    {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Shared Tasks",
      autoCreateHome: true
    }
  );
});

test("parseRuntimeSlackEventPayload trims and validates structured side-channel events", () => {
  assert.deepEqual(parseRuntimeSlackEventPayload({ kind: "progress", text: "  inspecting  " }), {
    kind: "progress",
    text: "inspecting",
    images: [],
    videos: []
  });
  assert.deepEqual(
    parseRuntimeSlackEventPayload({
      kind: "final",
      text: "  screenshot attached  ",
      images: [{ path: "/tmp/shot.png", title: "Shot" }, { url: "https://example.com/shot.png", alt: "External shot" }],
      videos: [{ path: "/tmp/clip.mp4", title: "Clip" }, { url: "https://example.com/clip.mp4", alt: "External clip" }]
    }),
    {
      kind: "final",
      text: "screenshot attached",
      images: [
        { path: "/tmp/shot.png", url: null, title: "Shot", alt: "Shot" },
        { path: null, url: "https://example.com/shot.png", title: null, alt: "External shot" }
      ],
      videos: [
        { path: "/tmp/clip.mp4", url: null, title: "Clip", alt: "Clip" },
        { path: null, url: "https://example.com/clip.mp4", title: null, alt: "External clip" }
      ]
    }
  );
  assert.deepEqual(parseRuntimeSlackEventPayload({ kind: "final", text: "   ", images: [{ path: "/tmp/shot.png" }] }), {
    kind: "final",
    text: "",
    images: [{ path: "/tmp/shot.png", url: null, title: null, alt: "Attached image" }],
    videos: []
  });
  assert.deepEqual(parseRuntimeSlackEventPayload({ kind: "final", text: "   ", videos: [{ path: "/tmp/clip.mp4" }] }), {
    kind: "final",
    text: "",
    images: [],
    videos: [{ path: "/tmp/clip.mp4", url: null, title: null, alt: "Attached video" }]
  });
  assert.equal(parseRuntimeSlackEventPayload({ kind: "progress", text: "   " }), null);
  assert.equal(parseRuntimeSlackEventPayload({ kind: "progress", text: "working", images: [{ path: "/tmp/shot.png" }] }), null);
  assert.equal(parseRuntimeSlackEventPayload({ kind: "progress", text: "working", videos: [{ path: "/tmp/clip.mp4" }] }), null);
  assert.equal(parseRuntimeSlackEventPayload({ kind: "final", text: "attached", images: [{ path: "relative.png" }] }), null);
  assert.equal(parseRuntimeSlackEventPayload({ kind: "final", text: "attached", videos: [{ path: "relative.mp4" }] }), null);
  assert.equal(parseRuntimeSlackEventPayload({ kind: "bad", text: "x" }), null);
});

test("parseSlackCanvasUrl accepts plain and Slack-wrapped canvas URLs", () => {
  assert.deepEqual(parseSlackCanvasUrl("https://intelligentit-hfa5923.slack.com/docs/T0A9Y491LQ3/F0AP1CSNZL7"), {
    teamId: "T0A9Y491LQ3",
    canvasId: "F0AP1CSNZL7"
  });
  assert.deepEqual(
    parseSlackCanvasUrl("<https://intelligentit-hfa5923.slack.com/docs/T0A9Y491LQ3/F0AP1CSNZL7|Hero Tasks>"),
    {
      teamId: "T0A9Y491LQ3",
      canvasId: "F0AP1CSNZL7"
    }
  );
  assert.equal(parseSlackCanvasUrl("use this https://example.com/docs/T/F"), null);
});
