import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createHeroSlackBridge } from "../src/slackBridge.js";
import { TmuxSlackHeroSystem, createDefaultHeroConfig } from "../src/system.js";
import type { SessionRecord } from "../src/types.js";

class FakeSlackClient {
  public posts: Array<{ ts: string; channel: string; thread_ts?: string; text: string; blocks?: Array<Record<string, unknown>> }> = [];
  public updates: Array<{ channel: string; ts: string; text: string; blocks?: Array<Record<string, unknown>> }> = [];
  public uploads: Array<{ channel_id: string; thread_ts?: string; filename?: string; title?: string; file: Buffer }> = [];
  public joins: string[] = [];
  public openedViews: Array<{ trigger_id: string; view: Record<string, unknown> }> = [];
  public apiCalls: Array<{ method: string; options?: Record<string, unknown> }> = [];
  public canvasIdByChannel = new Map<string, string>();
  public canvasesByChannel = new Map<string, Array<{ canvasId: string; label: string }>>();
  public canvasMarkdownById = new Map<string, string>();
  public filesInfoErrorByCanvasId = new Map<string, string>();
  public fileDownloadUrlById = new Map<string, string>();
  public failNextPostError: string | null = null;

  chat: {
    postMessage(args: {
      channel: string;
      thread_ts?: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }): Promise<{ ts?: string }>;
    update(args: {
      channel: string;
      ts: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }): Promise<unknown>;
  } = {
    postMessage: async () => ({ ts: "1.0001" }),
    update: async () => ({ ok: true })
  };

  files = {
    uploadV2: async (args: {
      channel_id: string;
      thread_ts?: string;
      filename?: string;
      title?: string;
      file: Buffer;
    }) => ({ ok: true })
  };

  conversations = {
    join: async (args: { channel: string }) => {
      this.joins.push(args.channel);
      return { ok: true };
    }
  };

  apiCall = async (method: string, options?: Record<string, unknown>) => {
    this.apiCalls.push({ method, options });
    if (method === "conversations.canvases.create") {
      const channelId = String(options?.channel_id ?? "");
      const canvasId = `F_${channelId}_${(this.canvasesByChannel.get(channelId)?.length ?? 0) + 1}`;
      const label = String(options?.title ?? "Hero Tasks");
      const markdown = String((options?.document_content as { markdown?: unknown } | undefined)?.markdown ?? "");
      this.canvasIdByChannel.set(channelId, canvasId);
      this.canvasesByChannel.set(channelId, [...(this.canvasesByChannel.get(channelId) ?? []), { canvasId, label }]);
      this.canvasMarkdownById.set(canvasId, markdown);
      return { ok: true, canvas_id: canvasId };
    }
    if (method === "conversations.info") {
      const channelId = String(options?.channel ?? "");
      const canvases = this.canvasesByChannel.get(channelId) ?? [];
      return {
        ok: true,
        channel: {
          properties: {
            canvas: {
              id: this.canvasIdByChannel.get(channelId) ?? `F_${channelId}`
            },
            tabs: canvases.map((canvas, index) => ({
              id: `tab_${channelId}_${index + 1}`,
              label: canvas.label,
              type: "canvas",
              data: {
                file_id: canvas.canvasId
              }
            }))
          }
        }
      };
    }
    if (method === "canvases.edit") {
      const canvasId = String(options?.canvas_id ?? "");
      const changes = Array.isArray(options?.changes) ? (options?.changes as Array<Record<string, unknown>>) : [];
      const markdown =
        typeof changes[0]?.document_content === "object" &&
        changes[0]?.document_content &&
        typeof (changes[0]?.document_content as { markdown?: unknown }).markdown === "string"
          ? ((changes[0]?.document_content as { markdown: string }).markdown)
          : "";
      if (canvasId && markdown) {
        this.canvasMarkdownById.set(canvasId, markdown);
      }
      return { ok: true };
    }
    if (method === "canvases.access.set") {
      return { ok: true };
    }
    if (method === "files.info") {
      const canvasId = String(options?.file ?? "");
      const error = this.filesInfoErrorByCanvasId.get(canvasId);
      if (error) {
        const failure = new Error(`Slack error: ${error}`) as Error & { data?: { error: string } };
        failure.data = { error };
        throw failure;
      }
      const markdown = this.canvasMarkdownById.get(canvasId);
      if (!markdown) {
        const fileDownloadUrl = this.fileDownloadUrlById.get(canvasId);
        if (fileDownloadUrl) {
          return {
            ok: true,
            file: {
              id: canvasId,
              url_private_download: fileDownloadUrl
            }
          };
        }
        throw new Error(`Unknown canvas file: ${canvasId}`);
      }
      return {
        ok: true,
        file: {
          id: canvasId,
          url_private_download: `data:text/plain;charset=utf-8,${encodeURIComponent(markdown)}`
        }
      };
    }
    throw new Error(`Unexpected apiCall: ${method}`);
  };

  views = {
    open: async (args: { trigger_id: string; view: Record<string, unknown> }) => {
      this.openedViews.push(args);
      return { ok: true };
    }
  };

  constructor() {
    this.chat.postMessage = async (args: {
      channel: string;
      thread_ts?: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }) => {
      if (this.failNextPostError) {
        const errorCode = this.failNextPostError;
        this.failNextPostError = null;
        const failure = new Error(`Slack error: ${errorCode}`) as Error & { data?: { error: string } };
        failure.data = { error: errorCode };
        throw failure;
      }
      const ts = `${this.posts.length + 1}.0001`;
      this.posts.push({ ts, ...args });
      return { ts };
    };
    this.chat.update = async (args: {
      channel: string;
      ts: string;
      text: string;
      blocks?: Array<Record<string, unknown>>;
    }) => {
      const existing = this.posts.find((post) => post.ts === args.ts);
      if (existing) {
        existing.text = args.text;
        existing.blocks = args.blocks;
      }
      this.updates.push(args);
      return { ok: true };
    };
    this.files.uploadV2 = async (args: {
      channel_id: string;
      thread_ts?: string;
      filename?: string;
      title?: string;
      file: Buffer;
    }) => {
      this.uploads.push(args);
      return { ok: true };
    };
  }
}

class FakeTimers {
  private nextId = 1;
  public scheduled = new Map<number, () => void>();

  setTimeout(callback: () => void, _ms: number): number {
    const id = this.nextId++;
    this.scheduled.set(id, callback);
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.scheduled.delete(Number(handle));
  }

  async runNext(): Promise<void> {
    const [id, callback] = this.scheduled.entries().next().value ?? [];
    if (typeof id !== "number" || typeof callback !== "function") {
      throw new Error("No scheduled callback available");
    }
    this.scheduled.delete(id);
    callback();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

class FakeClock {
  private current = 1_000_000;

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

test("hero slack bridge opens the registration modal on bare /hero when no session exists", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  let response = "unset";
  await bridge.handleCommand({
    command: {
      text: "",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN",
      trigger_id: "trigger-1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });
  assert.equal(response, "unset");
  assert.deepEqual(slackClient.joins, []);
  assert.equal(slackClient.openedViews.length, 1);
  const openedView = slackClient.openedViews[0]?.view as { callback_id?: string; title?: { text?: string }; blocks?: unknown } | undefined;
  assert.equal(slackClient.openedViews[0]?.trigger_id, "trigger-1");
  assert.equal(openedView?.callback_id, "hero_control_center");
  assert.equal(openedView?.title?.text, "Register Hero");
  const blocks = openedView?.blocks as Array<Record<string, unknown>>;
  assert.match(String((blocks[0]?.text as { text?: string } | undefined)?.text ?? ""), /Set up a tmux-backed Hero session/i);
  const repoBlock = blocks.find((block) => ((block.label as { text?: string } | undefined)?.text ?? "") === "Repo");
  const runtimeBlock = blocks.find((block) => ((block.label as { text?: string } | undefined)?.text ?? "") === "Runtime");
  const sandboxBlock = blocks.find((block) => ((block.label as { text?: string } | undefined)?.text ?? "") === "Sandbox");
  const taskHomeBlock = blocks.find((block) => ((block.label as { text?: string } | undefined)?.text ?? "") === "Task Home");
  const existingCanvasBlock = blocks.find((block) => ((block.label as { text?: string } | undefined)?.text ?? "") === "Existing Canvas");
  const newCanvasBlock = blocks.find((block) => ((block.label as { text?: string } | undefined)?.text ?? "") === "New Canvas Name");
  assert.ok(repoBlock);
  assert.ok(runtimeBlock);
  assert.ok(sandboxBlock);
  assert.ok(taskHomeBlock);
  assert.ok(existingCanvasBlock);
  assert.ok(newCanvasBlock);
  const options = (((repoBlock?.element as { options?: Array<Record<string, unknown>> } | undefined)?.options) ?? []);
  assert.equal(((options[0]?.text as { text?: string } | undefined)?.text ?? ""), "repo-a");
  assert.equal(((options[0]?.description as { text?: string } | undefined)?.text ?? ""), repoDir);
});

test("hero slack bridge opens the continue modal on bare /hero when a session exists", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-root-continue-open-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  await system.store.registerChannel("T1", "C1", "U_ADMIN");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U_ADMIN"
  });

  let response = "unset";
  await bridge.handleCommand({
    command: {
      text: "",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN",
      trigger_id: "trigger-1b"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.equal(response, "unset");
  const openedView = slackClient.openedViews[0]?.view as { callback_id?: string; title?: { text?: string }; blocks?: Array<Record<string, unknown>> } | undefined;
  assert.equal(openedView?.callback_id, "hero_continue_loop");
  assert.equal(openedView?.title?.text, "Continue Loop");
  const intervalInput = openedView?.blocks?.[openedView.blocks.length - 1]?.element as { initial_value?: string } | undefined;
  assert.equal(intervalInput?.initial_value, "20");
});

test("hero slack bridge opens the registration modal on /hero register", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-register-open-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  let response = "unset";
  await bridge.handleCommand({
    command: {
      text: "register",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN",
      trigger_id: "trigger-2"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.equal(response, "unset");
  assert.equal(slackClient.openedViews[0]?.trigger_id, "trigger-2");
  const openedView = slackClient.openedViews[0]?.view as { callback_id?: string; title?: { text?: string }; blocks?: Array<Record<string, unknown>> } | undefined;
  assert.equal(openedView?.callback_id, "hero_control_center");
  assert.equal(openedView?.title?.text, "Register Hero");
  const introText = String((openedView?.blocks?.[0]?.text as { text?: string } | undefined)?.text ?? "");
  assert.match(introText, /choose the repo, runtime, and sandbox level/i);
  assert.doesNotMatch(introText, /Codex/i);
});

test("hero registration modal defaults to the previously used repo for the channel", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-register-default-repo-"));
  const repoDir = path.join(dir, "repo-a");
  const subdir = path.join(repoDir, "packages", "web");
  await fs.mkdir(subdir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  await system.store.registerChannel("T1", "C1", "U_ADMIN");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: subdir,
    sandboxProfile: "operator",
    ownerUserId: "U_ADMIN"
  });

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  let response = "unset";
  await bridge.handleCommand({
    command: {
      text: "register",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN",
      trigger_id: "trigger-default-repo"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.equal(response, "unset");
  const openedView = slackClient.openedViews[0]?.view as { blocks?: Array<Record<string, unknown>> } | undefined;
  const blocks = openedView?.blocks ?? [];
  const repoElement = blocks[1]?.element as { initial_option?: { value?: string } } | undefined;
  const subpathElement = blocks[2]?.element as { initial_value?: string } | undefined;
  assert.equal(repoElement?.initial_option?.value, repoDir);
  assert.equal(subpathElement?.initial_value, path.join("packages", "web"));
});

test("hero registration modal offers existing task canvases for reuse", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-register-existing-canvas-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "F_SHARED", label: "Shared Tasks" }]);
  slackClient.canvasIdByChannel.set("C1", "F_SHARED");
  slackClient.canvasMarkdownById.set(
    "F_SHARED",
    ["# Shared Tasks", "", "_Managed by tmux-slack-hero task home MCP server._", "", "Updated: 2026-03-29T00:00:00.000Z", "", "## Active", "- None", "", "## Queued", "- None", "", "## Blocked", "- None", "", "## Completed", "- None", ""].join("\n")
  );
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  await bridge.handleCommand({
    command: {
      text: "register",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN",
      trigger_id: "trigger-existing-canvas"
    },
    respond: async () => undefined,
    client: slackClient
  });

  const openedView = slackClient.openedViews[0]?.view as { blocks?: Array<Record<string, unknown>> } | undefined;
  const blocks = openedView?.blocks ?? [];
  const existingCanvasBlock = blocks.find((block) => ((block.label as { text?: string } | undefined)?.text ?? "") === "Existing Canvas");
  const options = (((existingCanvasBlock?.element as { options?: Array<{ value?: string; text?: { text?: string } }> } | undefined)?.options) ?? []);

  assert.equal(options.some((option) => String(option.value ?? "").includes("\"canvasId\":\"F_SHARED\"") && option.text?.text === "Shared Tasks"), true);
});

test("hero registration modal caps repo options and truncates Slack option text safely", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-many-repos-"));
  const roots = new Map<string, string>();
  for (let index = 0; index < 105; index += 1) {
    const repoName = `repo-${String(index).padStart(3, "0")}-${"x".repeat(80)}`;
    const repoDir = path.join(dir, repoName);
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
    roots.set(repoName, repoDir);
  }
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = roots;
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  await bridge.handleCommand({
    command: {
      text: "register",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN",
      trigger_id: "trigger-many"
    },
    respond: async () => undefined,
    client: slackClient
  });

  const openedView = slackClient.openedViews[0]?.view as { blocks?: Array<Record<string, unknown>> } | undefined;
  const blocks = openedView?.blocks ?? [];
  const contextBlock = blocks[1] as { type?: string; elements?: Array<{ text?: string }> } | undefined;
  const repoInput = blocks[2] as { element?: { options?: Array<{ text?: { text?: string }; description?: { text?: string } }> } } | undefined;
  const options = repoInput?.element?.options ?? [];

  assert.equal(contextBlock?.type, "context");
  assert.match(String(contextBlock?.elements?.[0]?.text ?? ""), /Showing the first 100 repo options/);
  assert.equal(options.length, 100);
  assert.ok((options[0]?.text?.text?.length ?? 0) <= 75);
  assert.ok((options[0]?.description?.text?.length ?? 0) <= 75);
});

test("hero slack bridge truncates oversized ephemeral /hero sessions replies safely", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-sessions-truncate-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  for (let index = 0; index < 40; index += 1) {
    await system.createSession({
      teamId: "T1",
      channelId: "C1",
      threadTs: `1.${index + 1}`,
      runtime: "codex",
      cwd: path.join(dir, `repo-${index}-${"x".repeat(70)}`),
      sandboxProfile: "repo_write",
      ownerUserId: "U1"
    });
  }

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "sessions",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.ok(response.length <= 3200);
  assert.match(response, /\.\.\.$/);
});

test("hero control modal submission registers channel with selected runtime and sandbox", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-register-"));
  const repoDir = path.join(dir, "repo-a");
  const appDir = path.join(repoDir, "apps", "api");
  await fs.mkdir(appDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  const response = await bridge.handleViewSubmission({
    payload: {
      team: { id: "T1" },
      user: { id: "U_ADMIN" },
      view: {
        callback_id: "hero_control_center",
        private_metadata: JSON.stringify({
          teamId: "T1",
          channelId: "C1",
          actor: "U_ADMIN"
        }),
        state: {
          values: {
            repo: {
              repo_select: {
                selected_option: {
                  value: repoDir
                }
              }
            },
            subpath: {
              subpath_input: {
                value: "apps/api"
              }
            },
            runtime: {
              runtime_select: {
                selected_option: {
                  value: "operator-shell"
                }
              }
            },
            sandbox: {
              sandbox_select: {
                selected_option: {
                  value: "repo_write_with_shell"
                }
              }
            },
            task_home: {
              task_home_select: {
                selected_option: {
                  value: "canvas"
                }
              }
            },
            task_canvas: {
              task_canvas_input: {
                value: "Forge Tasks"
              }
            }
          }
        }
      }
    },
    client: slackClient
  });

  assert.equal(response, undefined);
  assert.deepEqual(slackClient.joins, ["C1"]);
  const session = system.store.getActiveSessionByChannel("C1");
  assert.equal(session?.cwd, appDir);
  assert.equal(session?.runtime, "operator-shell");
  assert.equal(session?.sandboxProfile, "repo_write_with_shell");
  assert.equal(session?.taskConfig.homeKind, "canvas");
  assert.equal(session?.taskConfig.homeLabel, "Forge Tasks");
  assert.equal(slackClient.posts.some((post) => post.text.includes("Repo selected: `repo-a`")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("tasks: `canvas:Forge Tasks`")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("slack canvas id: `F_C1_1`")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("slack canvas url: https://app.slack.com/client/T1/C1")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("Shared canvas for this session.")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("open: <https://app.slack.com/client/T1/C1|Open Slack canvas>")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("canvas file: `")), false);
  assert.equal(slackClient.posts.some((post) => post.text.includes("path: `")), false);
  assert.equal(slackClient.posts.some((post) => post.text.includes("snapshot:")), false);
  assert.equal(slackClient.apiCalls.some((call) => call.method === "conversations.canvases.create"), true);
  assert.equal(
    slackClient.apiCalls.some(
      (call) =>
        call.method === "canvases.access.set" &&
        Array.isArray(call.options?.channel_ids) &&
        (call.options?.channel_ids as unknown[]).includes("C1") &&
        call.options?.access_level === "write"
    ),
    true
  );
  assert.equal(slackClient.posts.some((post) => post.text.includes(`cwd: \`${appDir}\``)), true);
});

test("hero control modal submission creates a new named canvas when New Canvas Name is provided", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-register-existing-canvas-submit-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "F_SHARED", label: "Shared Tasks" }]);
  slackClient.canvasIdByChannel.set("C1", "F_SHARED");
  slackClient.canvasMarkdownById.set(
    "F_SHARED",
    ["# Shared Tasks", "", "_Managed by tmux-slack-hero task home MCP server._", "", "Updated: 2026-03-29T00:00:00.000Z", "", "## Active", "- None", "", "## Queued", "- None", "", "## Blocked", "- None", "", "## Completed", "- None", ""].join("\n")
  );
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  const response = await bridge.handleViewSubmission({
    payload: {
      team: { id: "T1" },
      user: { id: "U_ADMIN" },
      view: {
        callback_id: "hero_control_center",
        private_metadata: JSON.stringify({
          teamId: "T1",
          channelId: "C1",
          actor: "U_ADMIN"
        }),
        state: {
          values: {
            repo: {
              repo_select: {
                selected_option: {
                  value: repoDir
                }
              }
            },
            subpath: {
              subpath_input: {
                value: ""
              }
            },
            runtime: {
              runtime_select: {
                selected_option: {
                  value: "codex"
                }
              }
            },
            sandbox: {
              sandbox_select: {
                selected_option: {
                  value: "operator"
                }
              }
            },
            task_home: {
              task_home_select: {
                selected_option: {
                  value: "canvas"
                }
              }
            },
            task_canvas_existing: {
              task_canvas_existing_select: {
                selected_option: {
                  value: JSON.stringify({ canvasId: "F_SHARED", label: "Shared Tasks" })
                }
              }
            },
            task_canvas: {
              task_canvas_input: {
                value: "Fresh Tasks"
              }
            }
          }
        }
      }
    },
    client: slackClient
  });

  assert.equal(response, undefined);
  const session = system.store.getActiveSessionByChannel("C1");
  assert.equal(session?.taskConfig.homeLabel, "Fresh Tasks");
  assert.equal(slackClient.apiCalls.some((call) => call.method === "conversations.canvases.create" && call.options?.title === "Fresh Tasks"), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("tasks: `canvas:Fresh Tasks`")), true);
});

test("hero control modal submission still binds an existing canvas when files:read is missing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-existing-canvas-missing-scope-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "F_SHARED", label: "Shared Tasks" }]);
  slackClient.canvasIdByChannel.set("C1", "F_SHARED");
  slackClient.filesInfoErrorByCanvasId.set("F_SHARED", "missing_scope");
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  const response = await bridge.handleViewSubmission({
    payload: {
      team: { id: "T1" },
      user: { id: "U_ADMIN" },
      view: {
        callback_id: "hero_control_center",
        private_metadata: JSON.stringify({
          teamId: "T1",
          channelId: "C1",
          actor: "U_ADMIN"
        }),
        state: {
          values: {
            repo: {
              repo_select: {
                selected_option: {
                  value: repoDir
                }
              }
            },
            subpath: {
              subpath_input: {
                value: ""
              }
            },
            runtime: {
              runtime_select: {
                selected_option: {
                  value: "codex"
                }
              }
            },
            sandbox: {
              sandbox_select: {
                selected_option: {
                  value: "operator"
                }
              }
            },
            task_home: {
              task_home_select: {
                selected_option: {
                  value: "canvas"
                }
              }
            },
            task_canvas_existing: {
              task_canvas_existing_select: {
                selected_option: {
                  value: JSON.stringify({ canvasId: "F_SHARED", label: "Shared Tasks" })
                }
              }
            },
            task_canvas: {
              task_canvas_input: {
                value: ""
              }
            }
          }
        }
      }
    },
    client: slackClient
  });

  assert.equal(response, undefined);
  const session = system.store.getActiveSessionByChannel("C1");
  assert.equal(session?.taskSource?.board.id, "F_SHARED");
  assert.equal(session?.slackCanvas?.canvasId, "F_SHARED");
  assert.equal(session?.slackCanvas?.lastSyncError, null);
  assert.equal(slackClient.posts.some((post) => post.text.includes("Proceeding with an empty persisted task board for now.")), false);
});

test("hero control modal submission tolerates Slack channel types that do not support join", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-register-join-unsupported-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.conversations.join = async () => {
    const error = new Error("An API error occurred: method_not_supported_for_channel_type") as Error & {
      data?: { error?: string };
    };
    error.data = { error: "method_not_supported_for_channel_type" };
    throw error;
  };

  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  const response = await bridge.handleViewSubmission({
    payload: {
      team: { id: "T1" },
      user: { id: "U_ADMIN" },
      view: {
        callback_id: "hero_control_center",
        private_metadata: JSON.stringify({
          teamId: "T1",
          channelId: "C1",
          actor: "U_ADMIN"
        }),
        state: {
          values: {
            repo: {
              repo_select: {
                selected_option: {
                  value: repoDir
                }
              }
            },
            subpath: {
              subpath_input: {
                value: ""
              }
            },
            runtime: {
              runtime_select: {
                selected_option: {
                  value: "codex"
                }
              }
            },
            sandbox: {
              sandbox_select: {
                selected_option: {
                  value: "operator"
                }
              }
            },
            task_home: {
              task_home_select: {
                selected_option: {
                  value: "canvas"
                }
              }
            },
            task_canvas: {
              task_canvas_input: {
                value: "Hero Tasks"
              }
            }
          }
        }
      }
    },
    client: slackClient
  });

  assert.equal(response, undefined);
  assert.equal(system.store.getActiveSessionByChannel("C1")?.cwd, repoDir);
});

test("hero auto-start command creates a fresh canvas-backed session", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-auto-start-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  system.runtimeRegistry.get("codex").start = async () => undefined;
  system.sendInput = (async (sessionId, input) => {
    const current = system.sessionStatus(sessionId);
    return system.store.updateSession(sessionId, {
      status: "running",
      lastInputText: input,
      heartbeat: {
        ...current.heartbeat,
        lastInputAt: new Date().toISOString()
      }
    });
  }) as typeof system.sendInput;

  let firstReply = "";
  await bridge.handleAutoStartCommand({
    command: {
      text: "",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN"
    },
    respond: async (payload) => {
      firstReply = payload.text;
    },
    client: slackClient,
    cwd: repoDir,
    runtime: "codex",
    sandboxProfile: "operator",
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    forceFresh: true
  });

  const firstSession = system.store.getActiveSessionByChannel("C1");
  assert.ok(firstSession);
  assert.match(firstReply, /Created a fresh test Hero session/);
  assert.match(firstReply, new RegExp(firstSession!.sessionId));
  assert.match(firstReply, /slack_canvas_id: F_C1_1/);
  assert.match(firstReply, /canvas_url: https:\/\/app\.slack\.com\/client\/T1\/C1/);
  assert.doesNotMatch(firstReply, /canvas_path:/);
  await assert.rejects(() => fs.access(path.join(dir, "data", "task-boards")));

  let secondReply = "";
  await bridge.handleAutoStartCommand({
    command: {
      text: "",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN"
    },
    respond: async (payload) => {
      secondReply = payload.text;
    },
    client: slackClient,
    cwd: repoDir,
    runtime: "codex",
    sandboxProfile: "operator",
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    forceFresh: true
  });

  const secondSession = system.store.getActiveSessionByChannel("C1");
  assert.ok(secondSession);
  assert.notEqual(secondSession?.sessionId, firstSession?.sessionId);
  assert.match(secondReply, new RegExp(secondSession!.sessionId));
  assert.match(secondReply, /slack_canvas_id: F_C1_1/);
});

test("hero auto-start reuses an existing Slack canvas when its label matches the requested board", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-auto-start-reuse-canvas-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "F_SHARED", label: "Pom Tasks" }]);
  slackClient.canvasMarkdownById.set(
    "F_SHARED",
    ["# Pom Tasks", "", "_Managed by tmux-slack-hero task home MCP server._", "", "Updated: 2026-03-29T00:00:00.000Z", "", "## Active", "- [task-1] Existing shared work", "", "## Queued", "- None", "", "## Blocked", "- None", "", "## Completed", "- None", ""].join("\n")
  );
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  system.runtimeRegistry.get("codex").start = async () => undefined;
  system.sendInput = (async (sessionId, input) => {
    const current = system.sessionStatus(sessionId);
    return system.store.updateSession(sessionId, {
      status: "running",
      lastInputText: input,
      heartbeat: {
        ...current.heartbeat,
        lastInputAt: new Date().toISOString()
      }
    });
  }) as typeof system.sendInput;

  let reply = "";
  await bridge.handleAutoStartCommand({
    command: {
      text: "",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN"
    },
    respond: async (payload) => {
      reply = payload.text;
    },
    client: slackClient,
    cwd: repoDir,
    runtime: "codex",
    sandboxProfile: "operator",
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Pom Tasks",
      autoCreateHome: true
    },
    forceFresh: true
  });

  const session = system.store.getActiveSessionByChannel("C1");
  assert.equal(session?.taskConfig.homeLabel, "Pom Tasks");
  assert.equal(session?.taskSource?.board.id, "F_SHARED");
  assert.match(reply, /slack_canvas_id: F_SHARED/);
  assert.equal(slackClient.posts.some((post) => post.text.includes("canvas: `Pom Tasks`")), true);
  await assert.rejects(() => fs.access(path.join(dir, "data", "task-boards")));
  assert.equal(slackClient.apiCalls.some((call) => call.method === "conversations.canvases.create"), false);
});

test("hero startup priming includes the bound board snapshot and repo-local tmux-hero instructions", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-startup-priming-context-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(path.join(repoDir, ".hero"), { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  await fs.writeFile(
    path.join(repoDir, ".hero", "tmux-hero-codex.md"),
    [
      "For this repo, the Slack-bound task board is the canonical task source.",
      "If asked about tasks, read the bound board before consulting repo docs."
    ].join("\n"),
    "utf8"
  );
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "F_SHARED", label: "Hero Tasks" }]);
  slackClient.canvasMarkdownById.set(
    "F_SHARED",
    [
      "# Hero Tasks",
      "",
      "_Managed by tmux-slack-hero task home MCP server._",
      "",
      "Updated: 2026-03-30T00:00:00.000Z",
      "",
      "## Active",
      "- [task-1] Use the board first",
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
  );
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  system.runtimeRegistry.get("codex").start = async () => undefined;
  system.sendInput = (async (sessionId, input) => {
    const current = system.sessionStatus(sessionId);
    return system.store.updateSession(sessionId, {
      status: "running",
      lastInputText: input,
      heartbeat: {
        ...current.heartbeat,
        lastInputAt: new Date().toISOString()
      }
    });
  }) as typeof system.sendInput;

  await bridge.handleAutoStartCommand({
    command: {
      text: "",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ADMIN"
    },
    respond: async () => undefined,
    client: slackClient,
    cwd: repoDir,
    runtime: "codex",
    sandboxProfile: "operator",
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: "Hero Tasks",
      autoCreateHome: true
    },
    forceFresh: true
  });

  const session = system.store.getActiveSessionByChannel("C1");
  const primingInput = session?.lastInputText ?? "";
  assert.match(primingInput, /Current task board for `Hero Tasks` is a freeform Slack canvas/);
  assert.match(primingInput, /hero_read_task_home/);
  assert.match(primingInput, /treat that snapshot as the live board for that turn/i);
  assert.match(primingInput, /Repo-local tmux-hero instructions:/);
  assert.match(primingInput, /Slack-bound task board is the canonical task source/);
  assert.match(primingInput, /If asked about tasks, read the bound board before consulting repo docs/);
});

test("hero control modal submission primes Codex with task-board context without forcing immediate bootstrap", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-register-canvas-bootstrap-"));
  const repoDir = path.join(dir, "repo-a");
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-a", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  system.runtimeRegistry.get("codex").start = async () => undefined;
  let primingInput = "";
  system.sendInput = (async (sessionId, input) => {
    primingInput = input;
    const current = system.sessionStatus(sessionId);
    return system.store.updateSession(sessionId, {
      status: "running",
      lastInputText: input,
      heartbeat: {
        ...current.heartbeat,
        lastInputAt: new Date().toISOString()
      }
    });
  }) as typeof system.sendInput;

  const response = await bridge.handleViewSubmission({
    payload: {
      team: { id: "T1" },
      user: { id: "U_ADMIN" },
      view: {
        callback_id: "hero_control_center",
        private_metadata: JSON.stringify({
          teamId: "T1",
          channelId: "C1",
          actor: "U_ADMIN"
        }),
        state: {
          values: {
            repo: {
              repo_select: {
                selected_option: {
                  value: repoDir
                }
              }
            },
            subpath: {
              subpath_input: {
                value: ""
              }
            },
            runtime: {
              runtime_select: {
                selected_option: {
                  value: "codex"
                }
              }
            },
            sandbox: {
              sandbox_select: {
                selected_option: {
                  value: "operator"
                }
              }
            },
            task_home: {
              task_home_select: {
                selected_option: {
                  value: "canvas"
                }
              }
            },
            task_canvas: {
              task_canvas_input: {
                value: "Hero Tasks"
              }
            }
          }
        }
      }
    },
    client: slackClient
  });

  assert.equal(response, undefined);
  assert.match(primingInput, /The mounted MCP task server is named `hero-task`/i);
  assert.match(primingInput, /Use `hero_get_or_create_task_home` to confirm the binding, `hero_read_task_home` to read the live markdown, and `hero_write_task_home`/i);
  assert.match(primingInput, /The canvas task home is already bound for this session/i);
  assert.match(primingInput, /Current task board for `Hero Tasks` is a freeform Slack canvas/i);
  assert.match(primingInput, /Do not send Slack side-channel progress or a final reply before the first real user request/i);
  assert.equal(system.store.getActiveSessionByChannel("C1")?.slackProtocolPrimedAt !== null, true);
  const session = system.store.getActiveSessionByChannel("C1");
  await assert.rejects(() => fs.access(path.join(dir, "data", "task-boards")));
});

test("hero slack bridge delivers orphan final side-channel events instead of dropping them", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-orphan-final-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const result = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Startup failed while bootstrapping the task board."
    }
  });

  assert.deepEqual(result, { status: 200, body: { ok: true, accepted: true, orphan: true } });
  assert.equal(
    slackClient.posts.some(
      (post) => post.channel === "C1" && post.thread_ts === "1.1" && post.text.includes("Startup failed while bootstrapping the task board.")
    ),
    true
  );
});

test("hero slack bridge falls back to an unthreaded post when orphan final delivery gets invalid_thread_ts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-orphan-final-thread-fallback-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const originalPostMessage = slackClient.chat.postMessage;
  let firstThreadedAttempt = true;
  slackClient.chat.postMessage = async (args) => {
    if (firstThreadedAttempt && args.thread_ts) {
      firstThreadedAttempt = false;
      const failure = new Error("Slack error: invalid_thread_ts") as Error & { data?: { error: string } };
      failure.data = { error: "invalid_thread_ts" };
      throw failure;
    }
    return originalPostMessage(args);
  };

  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const result = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Startup bootstrap failed."
    }
  });

  assert.deepEqual(result, { status: 200, body: { ok: true, accepted: true, orphan: true } });
  assert.equal(slackClient.posts.some((post) => post.channel === "C1" && !post.thread_ts && post.text.includes("Startup bootstrap failed.")), true);
});

test("hero slack bridge does not crash when final reply delivery gets channel_not_found", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-final-channel-not-found-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.failNextPostError = "channel_not_found";

  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  await system.store.updateSession(session.sessionId, {
    slackReplyState: {
      turnId: "turn_1",
      replyNumber: 1,
      updateNumber: 0,
      actor: "U1",
      input: "status?",
      placeholderTs: null,
      dispatched: true,
      structuredReplyDeadlineAt: null,
      status: "pending",
      sawStructuredEvent: false,
      finalReplyDelivered: false,
      finalReplyText: null,
      finalReplyImages: [],
      finalReplyVideos: [],
      lastProgressText: null,
      lastProgressPostedAt: null,
      progressHistory: [],
      progressCount: 0
    }
  });

  const result = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "This reply should not crash the server."
    }
  });

  assert.deepEqual(result, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(slackClient.posts.length, 0);
  assert.equal(system.store.getSession(session.sessionId)?.slackReplyState, null);
  assert.equal(
    system.auditDb.listMessages(session.sessionId).some((message) => message.metadataJson?.includes("slack.reply_delivery_failed")),
    true
  );
});

test("hero registration posts stay within Slack-safe text limits for long session metadata", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-register-long-banner-"));
  const repoDir = path.join(dir, `repo-${"x".repeat(120)}`);
  const appDir = path.join(repoDir, "apps", `service-${"y".repeat(160)}`);
  await fs.mkdir(appDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "package.json"), "{}\n", "utf8");
  const config = createDefaultHeroConfig(dir);
  config.repoRoots = new Map([["repo-long", repoDir]]);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["U_ADMIN"])
  });

  const response = await bridge.handleViewSubmission({
    payload: {
      team: { id: "T1" },
      user: { id: "U_ADMIN" },
      view: {
        callback_id: "hero_control_center",
        private_metadata: JSON.stringify({
          teamId: "T1",
          channelId: "C1",
          actor: "U_ADMIN"
        }),
        state: {
          values: {
            repo: {
              repo_select: {
                selected_option: {
                  value: repoDir
                }
              }
            },
            subpath: {
              subpath_input: {
                value: `apps/service-${"y".repeat(160)}`
              }
            },
            runtime: {
              runtime_select: {
                selected_option: {
                  value: "codex"
                }
              }
            },
            sandbox: {
              sandbox_select: {
                selected_option: {
                  value: "operator"
                }
              }
            },
            task_home: {
              task_home_select: {
                selected_option: {
                  value: "canvas"
                }
              }
            },
            task_canvas: {
              task_canvas_input: {
                value: `Hero Tasks ${"z".repeat(400)}`
              }
            }
          }
        }
      }
    },
    client: slackClient
  });

  assert.equal(response, undefined);
  assert.ok(slackClient.posts.length > 0);
  assert.ok(slackClient.posts.every((post) => post.text.length <= 3200));
});

test("hero slack bridge treats '*' admin wildcard as allow-all", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-admin-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "host",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U_ANY"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.match(response, /^Host configured for http:\/\/127\.0\.0\.1:/);
  assert.match(response, /\/sessions\/<sessionId>/);
});

test("hero slack bridge queues /hero continue against the active channel session", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (sessionId, input) => {
    sentInputs.push(`${sessionId}:${input}`);
    return { ...session, lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "continuing work";

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", new RegExp(`^${session.sessionId}:`));
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\ncontinue$/);
  assert.match(response, /Queued `continue`/);
  assert.equal(slackClient.updates.some((update) => update.text.includes("continuing work")), true);
});

test("hero slack bridge clears the current thread by resetting local state and sending /clear through tmux", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-clear-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  await system.transcripts.appendChunks(system.sessionStatus(session.sessionId), [
    {
      text: "old transcript output",
      nextCursor: {
        paneLine: 4
      }
    }
  ]);
  await system.store.updateSession(session.sessionId, {
    status: "waiting_user",
    lastInputText: "old prompt",
    slackReplyState: {
      turnId: "turn_1",
      replyNumber: 1,
      updateNumber: 1,
      actor: "U1",
      input: "old prompt",
      placeholderTs: "1.2",
      dispatched: true,
      structuredReplyDeadlineAt: null,
      status: "pending",
      sawStructuredEvent: false,
      finalReplyDelivered: false,
      finalReplyText: null,
      finalReplyImages: [],
      finalReplyVideos: [],
      lastProgressText: "working",
      lastProgressPostedAt: 1,
      progressHistory: ["1. working"],
      progressCount: 1
    },
    transcriptCursor: {
      paneLine: 4
    }
  });

  let capturedInput = "";
  system.sendInput = (async (_sessionId, input) => {
    capturedInput = input;
    return {
      ...system.sessionStatus(session.sessionId),
      status: "running",
      lastInputText: input
    };
  }) as typeof system.sendInput;

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "clear",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1",
      thread_ts: "1.1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  const updated = system.sessionStatus(session.sessionId);
  assert.equal(capturedInput, "/clear");
  assert.match(response, /Sent `\/clear` through tmux/i);
  assert.equal(updated.lastInputText ?? null, null);
  assert.equal(updated.slackReplyState, null);
  assert.deepEqual(updated.transcriptCursor, { paneLine: 0 });
  assert.deepEqual(await system.transcripts.readNormalizedTranscript(session.sessionId), []);
});

test("hero slack bridge injects the live Slack canvas snapshot for task questions", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-live-task-board-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    taskConfig: {
      ...session.taskConfig,
      homeLabel: "Launch Tasks"
    },
    slackCanvas: {
      canvasId: "F_LAUNCH",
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
        id: "F_LAUNCH",
        label: "Launch Tasks"
      }
    }
  });
  slackClient.canvasMarkdownById.set(
    "F_LAUNCH",
    [
      "<h1>Launch Tasks</h1>",
      "<h1>- Run the app</h1>",
      "<div><ul><li><span>Run Integration tests</span></li></ul></div>"
    ].join("")
  );

  let capturedInput = "";
  system.sendInput = (async (_sessionId, input) => {
    capturedInput = input;
    return {
      ...system.sessionStatus(session.sessionId),
      lastInputText: input
    };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "live board answer";

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "What tasks you got",
      user: "U1"
    },
    body: {
      event_id: "Ev123-live-task-board"
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.match(capturedInput, /Task board refresh for this turn:/);
  assert.match(capturedInput, /Bound board: `Launch Tasks`/);
  assert.match(capturedInput, /counts as the live board for this turn/i);
  assert.match(capturedInput, /Do not mention `hero-task`, MCP startup, handshake, or tool errors/i);
  assert.match(capturedInput, /- Run the app/);
  assert.match(capturedInput, /- Run Integration tests/);
  assert.doesNotMatch(capturedInput, /Await the next user request/);
  assert.equal(slackClient.updates.some((update) => update.text.includes("live board answer")), true);
});

test("hero slack bridge accepts file_share image messages, traces them, and injects attachment context", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-file-share-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const imageBuffer = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wn0X1sAAAAASUVORK5CYII=",
    "base64"
  );
  slackClient.fileDownloadUrlById.set("F_IMAGE", `data:image/png;base64,${imageBuffer.toString("base64")}`);

  let capturedInput = "";
  system.sendInput = (async (_sessionId, input) => {
    capturedInput = input;
    return {
      ...system.sessionStatus(session.sessionId),
      lastInputText: input
    };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "Image handled normally.";

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1712345678.000100",
      text: "Describe this",
      user: "U1",
      subtype: "file_share",
      files: [
        {
          id: "F_IMAGE",
          name: "2.png",
          mimetype: "image/png",
          filetype: "png"
        }
      ]
    },
    body: {
      event_id: "Ev-file-share-image"
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.match(capturedInput, /User request:\nDescribe this/);
  assert.match(capturedInput, /Slack attachments for this turn:/);
  assert.match(capturedInput, /Attachment 1: name=`2\.png`/);
  const localArtifactMatch = capturedInput.match(/local_artifact_path=`([^`]+)`/);
  assert.ok(localArtifactMatch);
  const localArtifactPath = localArtifactMatch?.[1] ?? "";
  assert.equal((await fs.readFile(localArtifactPath)).equals(imageBuffer), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Image handled normally.")), true);

  const auditMessages = system.auditDb.listMessages(session.sessionId);
  const attachmentTrace = auditMessages.find((message) => message.role === "system" && message.body.includes("Inbound Slack attachment trace:"));
  assert.ok(attachmentTrace);
  assert.match(attachmentTrace?.body ?? "", /subtype: file_share/);
  assert.match(attachmentTrace?.body ?? "", /local_path=/);
});

test("hero slack bridge reports thread-specific continue loop state for /hero doctor", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-doctor-thread-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    status: "running",
    continueLoop: {
      actor: "U1",
      message: "continue the audit",
      intervalMs: 20 * 60_000,
      remainingRuns: 7,
      nextRunAt: "2026-03-27T23:50:05.211Z",
      startedAt: "2026-03-27T21:30:05.211Z",
      totalRuns: 10,
      completedRuns: 3
    }
  });

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "doctor",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1",
      thread_ts: "1.1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.match(response, new RegExp(`session_id: ${session.sessionId}`));
  assert.match(response, /continue_loop: active/);
  assert.match(response, /continue_message: continue the audit/);
  assert.match(response, /continue_remaining_runs: 7/);
  assert.match(response, /continue_completed_runs: 3/);
  assert.match(response, /continue_total_runs: 10/);
  assert.match(response, /continue_next_run_at: 2026-03-27T23:50:05.211Z/);
});

test("hero slack bridge opens a continue loop modal for bare /hero continue", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-modal-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    getContinuePrompts: async () => [
      {
        id: "continue_prompt_1",
        text: "Send a concise follow-up every two minutes.",
        createdAt: "2026-03-25T00:00:00.000Z",
        updatedAt: "2026-03-25T00:00:00.000Z",
        lastUsedAt: "2026-03-25T00:00:00.000Z"
      }
    ]
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  let response = "unset";
  await bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1",
      trigger_id: "trigger-continue-1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.equal(response, "unset");
  assert.equal(slackClient.openedViews.length, 1);
  assert.equal(slackClient.openedViews[0]?.trigger_id, "trigger-continue-1");
  const openedView = slackClient.openedViews[0]?.view as { callback_id?: string; title?: { text?: string }; blocks?: Array<Record<string, unknown>> } | undefined;
  assert.equal(openedView?.callback_id, "hero_continue_loop");
  assert.equal(openedView?.title?.text, "Continue Loop");
  assert.match(String((openedView?.blocks?.[0]?.text as { text?: string } | undefined)?.text ?? ""), /Queue a continue loop/i);
  assert.equal(((openedView?.blocks?.[2]?.label as { text?: string } | undefined)?.text ?? ""), "Prompt");
  assert.equal(((openedView?.blocks?.[3]?.label as { text?: string } | undefined)?.text ?? ""), "Hours");
  assert.equal(((openedView?.blocks?.[4]?.label as { text?: string } | undefined)?.text ?? ""), "Interval Minutes");
});

test("hero slack bridge opens a management-flavored continue modal when a loop is already active", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-manage-modal-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "U1",
      message: "Keep the queue moving.",
      intervalMs: 15 * 60_000,
      remainingRuns: 4,
      nextRunAt: "2026-04-04T18:30:00.000Z",
      startedAt: "2026-04-04T17:30:00.000Z",
      totalRuns: 5,
      completedRuns: 1
    }
  });

  let response = "unset";
  await bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1",
      trigger_id: "trigger-continue-manage"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.equal(response, "unset");
  const openedView = slackClient.openedViews[0]?.view as
    | {
        submit?: { text?: string };
        blocks?: Array<Record<string, unknown>>;
      }
    | undefined;
  const promptBlock = openedView?.blocks?.find((block) => block.block_id === "prompt");
  const intervalBlock = openedView?.blocks?.find((block) => block.block_id === "interval_minutes");
  assert.equal(openedView?.submit?.text, "Replace");
  assert.match(String((openedView?.blocks?.[0]?.text as { text?: string } | undefined)?.text ?? ""), /active continue loop already exists/i);
  assert.match(String((openedView?.blocks?.[0]?.text as { text?: string } | undefined)?.text ?? ""), /--inspect/);
  assert.match(String((openedView?.blocks?.[0]?.text as { text?: string } | undefined)?.text ?? ""), /--extend-hours/);
  assert.equal(
    ((promptBlock?.element as { initial_value?: string } | undefined)?.initial_value ?? ""),
    "Keep the queue moving."
  );
  assert.equal(
    ((intervalBlock?.element as { initial_value?: string } | undefined)?.initial_value ?? ""),
    "15"
  );
});

test("hero continue modal truncates oversized saved prompts for Slack safely", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-modal-long-prompt-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    getContinuePrompts: async () => [
      {
        id: "continue_prompt_long",
        text: `Please continue working carefully. ${"x".repeat(4_000)}`,
        createdAt: "2026-03-25T00:00:00.000Z",
        updatedAt: "2026-03-25T00:00:00.000Z",
        lastUsedAt: "2026-03-25T00:00:00.000Z"
      }
    ]
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  let response = "unset";
  await bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1",
      trigger_id: "trigger-continue-long"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.equal(response, "unset");
  const openedView = slackClient.openedViews[0]?.view as { blocks?: Array<Record<string, unknown>> } | undefined;
  const savedPromptInput = openedView?.blocks?.[1] as { element?: { options?: Array<{ text?: { text?: string } }> } } | undefined;
  const promptInput = openedView?.blocks?.[2] as { element?: { initial_value?: string } } | undefined;
  assert.ok((savedPromptInput?.element?.options?.[0]?.text?.text?.length ?? 0) <= 75);
  assert.ok((promptInput?.element?.initial_value?.length ?? 0) <= 2900);
});

test("hero slack bridge falls back cleanly when Slack cannot open the continue modal", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-modal-fallback-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.views.open = async () => {
    throw new Error("trigger_id expired");
  };
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1",
      trigger_id: "trigger-expired"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.match(response, /could not open the continue form/i);
  assert.match(response, /trigger_id expired/i);
});

test("hero slack bridge queues custom /hero continue text", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-custom-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return { ...session, lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "custom follow-up handled";

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "continue please keep working on the parser",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\nplease keep working on the parser$/);
  assert.match(response, /Queued `please keep working on the parser`/);
  assert.equal(slackClient.updates.some((update) => update.text.includes("custom follow-up handled")), true);
});

test("hero slack bridge inspects an active continue loop from the command path", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-inspect-command-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "U1",
      message: "continue the audit",
      intervalMs: 20 * 60_000,
      remainingRuns: 7,
      nextRunAt: "2026-04-04T19:00:00.000Z",
      startedAt: "2026-04-04T17:00:00.000Z",
      totalRuns: 10,
      completedRuns: 3
    }
  });

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "continue --inspect",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.match(response, /Continue loop is active/);
  assert.match(response, /message: continue the audit/);
  assert.match(response, /remaining runs: 7/);
  assert.match(response, /completed runs: 3/);
});

test("hero slack bridge extends an active continue loop from the command path", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-extend-command-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "U1",
      message: "continue the audit",
      intervalMs: 30 * 60_000,
      remainingRuns: 3,
      nextRunAt: "2026-04-04T19:00:00.000Z",
      startedAt: "2026-04-04T17:00:00.000Z",
      totalRuns: 5,
      completedRuns: 2
    }
  });

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "continue --extend-hours 1",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.match(response, /Extended the scheduled continue loop by 1 hour/);
  assert.equal(timers.scheduled.size, 1);
  assert.deepEqual(system.sessionStatus(session.sessionId).continueLoop, {
    actor: "U1",
    message: "continue the audit",
    intervalMs: 30 * 60_000,
    remainingRuns: 5,
    nextRunAt: "2026-04-04T19:00:00.000Z",
    startedAt: "2026-04-04T17:00:00.000Z",
    totalRuns: 7,
    completedRuns: 2
  });
});

test("hero slack bridge shortens an active continue loop from the command path", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-shorten-command-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "U1",
      message: "continue the audit",
      intervalMs: 30 * 60_000,
      remainingRuns: 3,
      nextRunAt: "2026-04-04T19:00:00.000Z",
      startedAt: "2026-04-04T17:00:00.000Z",
      totalRuns: 4,
      completedRuns: 1
    }
  });

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "continue --shorten-hours 1",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.match(response, /Shortened the scheduled continue loop by 1 hour/);
  assert.equal(timers.scheduled.size, 1);
  assert.deepEqual(system.sessionStatus(session.sessionId).continueLoop, {
    actor: "U1",
    message: "continue the audit",
    intervalMs: 30 * 60_000,
    remainingRuns: 1,
    nextRunAt: "2026-04-04T19:00:00.000Z",
    startedAt: "2026-04-04T17:00:00.000Z",
    totalRuns: 2,
    completedRuns: 1
  });
});

test("hero continue loop modal submission queues the requested prompt and saves it", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-submit-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const remembered: string[] = [];
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    getContinuePrompts: async () => [
      {
        id: "continue_prompt_1",
        text: "Use the saved prompt instead.",
        createdAt: "2026-03-25T00:00:00.000Z",
        updatedAt: "2026-03-25T00:00:00.000Z",
        lastUsedAt: "2026-03-25T00:00:00.000Z"
      }
    ],
    rememberContinuePrompt: async (text) => {
      remembered.push(text);
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return { ...session, lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "modal continue handled";

  const response = await bridge.handleViewSubmission({
    payload: {
      team: { id: "T1" },
      user: { id: "U1" },
      view: {
        callback_id: "hero_continue_loop",
        private_metadata: JSON.stringify({
          sessionId: session.sessionId,
          actor: "U1"
        }),
        state: {
          values: {
            saved_prompt: {
              saved_prompt_select: {
                selected_option: {
                  value: "continue_prompt_1"
                }
              }
            },
            prompt: {
              prompt_input: {
                value: "Send the queue reminder with clean Slack formatting."
              }
            },
            hours: {
              hours_input: {
                value: "2"
              }
            },
            interval_minutes: {
              interval_minutes_input: {
                value: "2"
              }
            }
          }
        }
      }
    },
    client: slackClient
  });

  assert.equal(response, undefined);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(remembered, ["Send the queue reminder with clean Slack formatting."]);
  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\nSend the queue reminder with clean Slack formatting\.$/);
});

test("hero continue loop modal submission returns before long-running queue work finishes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-async-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  let releaseSendInput: (() => void) | null = null;
  const sendInputGate = new Promise<void>((resolve) => {
    releaseSendInput = resolve;
  });
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    await sendInputGate;
    return { ...session, lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "async continue handled";

  const submission = bridge.handleViewSubmission({
    payload: {
      team: { id: "T1" },
      user: { id: "U1" },
      view: {
        callback_id: "hero_continue_loop",
        private_metadata: JSON.stringify({
          sessionId: session.sessionId,
          actor: "U1"
        }),
        state: {
          values: {
            prompt: {
              prompt_input: {
                value: "Keep going asynchronously."
              }
            },
            hours: {
              hours_input: {
                value: "2"
              }
            },
            interval_minutes: {
              interval_minutes_input: {
                value: "2"
              }
            }
          }
        }
      }
    },
    client: slackClient
  });

  const result = await submission;
  assert.equal(result, undefined);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\nKeep going asynchronously\.$/);

  assert.ok(releaseSendInput);
  const release = releaseSendInput as () => void;
  release();
  await new Promise((resolve) => setTimeout(resolve, 25));
});

test("hero slack bridge exposes a direct continue request helper", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-helper-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    now: () => 1_000_000
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return { ...session, lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "continue helper reply";

  const result = await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "website",
    message: "keep the queue flow alive",
    hours: 2,
    intervalMinutes: 2
  });

  assert.match(result.text, /scheduled follow-ups for 2 hour\(s\) every 2 minute\(s\)/);
  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\nkeep the queue flow alive$/);
  assert.equal(timers.scheduled.size, 1);
  assert.deepEqual(system.sessionStatus(session.sessionId).continueLoop, {
    actor: "website",
    message: "keep the queue flow alive",
    intervalMs: 2 * 60_000,
    remainingRuns: 60,
    nextRunAt: new Date(1_000_000 + 2 * 60_000).toISOString(),
    startedAt: new Date(1_000_000).toISOString(),
    totalRuns: 61,
    completedRuns: 1
  });
  const scheduleCanvas = slackClient.canvasesByChannel.get("C1")?.find((canvas) => canvas.label === "schedule");
  assert.equal(Boolean(scheduleCanvas), true);
  assert.match(slackClient.canvasMarkdownById.get(scheduleCanvas?.canvasId ?? "") ?? "", /\| continue:sess_/);
  assert.match(slackClient.canvasMarkdownById.get(scheduleCanvas?.canvasId ?? "") ?? "", /\| active \|/);
});

test("hero continue helper keeps an existing scheduled loop active for immediate follow-up messages", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-preserve-loop-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const existingLoop = {
    actor: "website",
    message: "keep the queue flow alive",
    intervalMs: 20 * 60_000,
    remainingRuns: 4,
    nextRunAt: new Date(1_000_000 + 20 * 60_000).toISOString(),
    startedAt: new Date(1_000_000).toISOString(),
    totalRuns: 5,
    completedRuns: 1
  };
  await system.store.updateSession(session.sessionId, {
    continueLoop: existingLoop
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return await system.store.updateSession(session.sessionId, {
      status: "running",
      lastInputText: input
    });
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "continue helper reply";

  const result = await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "website",
    message: "keep going without changing the schedule"
  });

  assert.match(result.text, /existing scheduled continue loop is still active/i);
  assert.equal(sentInputs.length, 1);
  assert.deepEqual(system.sessionStatus(session.sessionId).continueLoop, existingLoop);
});

test("hero continue helper can inspect and extend an existing scheduled loop", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-manage-loop-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "website",
      message: "keep the queue flow alive",
      intervalMs: 30 * 60_000,
      remainingRuns: 3,
      nextRunAt: new Date(1_000_000 + 30 * 60_000).toISOString(),
      startedAt: new Date(1_000_000).toISOString(),
      totalRuns: 5,
      completedRuns: 2
    }
  });

  const inspect = await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "website",
    message: "continue",
    inspect: true
  });
  assert.match(inspect.text, /Continue loop is active/i);
  assert.match(inspect.text, /remaining runs: 3/i);
  assert.match(inspect.text, /completed runs: 2/i);

  const extended = await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "website",
    message: "continue",
    extendHours: 1
  });

  assert.match(extended.text, /Extended the scheduled continue loop by 1 hour/i);
  assert.equal(timers.scheduled.size, 1);
  assert.deepEqual(system.sessionStatus(session.sessionId).continueLoop, {
    actor: "website",
    message: "keep the queue flow alive",
    intervalMs: 30 * 60_000,
    remainingRuns: 5,
    nextRunAt: new Date(1_000_000 + 30 * 60_000).toISOString(),
    startedAt: new Date(1_000_000).toISOString(),
    totalRuns: 7,
    completedRuns: 2
  });
});

test("hero continue helper can shorten an existing scheduled loop without recreating it", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-shorten-loop-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "website",
      message: "keep the queue flow alive",
      intervalMs: 30 * 60_000,
      remainingRuns: 3,
      nextRunAt: new Date(1_000_000 + 30 * 60_000).toISOString(),
      startedAt: new Date(1_000_000).toISOString(),
      totalRuns: 4,
      completedRuns: 1
    }
  });

  const shortened = await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "website",
    message: "continue",
    shortenHours: 1
  });

  assert.match(shortened.text, /Shortened the scheduled continue loop by 1 hour/i);
  assert.equal(timers.scheduled.size, 1);
  assert.deepEqual(system.sessionStatus(session.sessionId).continueLoop, {
    actor: "website",
    message: "keep the queue flow alive",
    intervalMs: 30 * 60_000,
    remainingRuns: 1,
    nextRunAt: new Date(1_000_000 + 30 * 60_000).toISOString(),
    startedAt: new Date(1_000_000).toISOString(),
    totalRuns: 2,
    completedRuns: 1
  });
});

test("hero continue loop queue warns when the schedule canvas format is invalid", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-schedule-warning-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "F_SCHEDULE", label: "schedule" }]);
  slackClient.canvasMarkdownById.set("F_SCHEDULE", "# schedule\n\nthis is not the managed table\n");
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "continue helper reply";

  const result = await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "website",
    message: "keep the queue flow alive",
    hours: 1,
    intervalMinutes: 20
  });

  assert.match(result.text, /format needs fixing/i);
  assert.match(result.text, /schedule/i);
});

test("hero slack bridge schedules repeated continue follow-ups with duration and interval flags", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-scheduled-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return { ...session, lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "scheduled follow-up handled";

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "continue keep grinding --hours 1 --interval-minutes 20",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\nkeep grinding$/);
  assert.match(response, /scheduled follow-ups for 1 hour\(s\) every 20 minute\(s\)/);

  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\nkeep grinding$/);
  assert.equal(timers.scheduled.size, 1);
});

test("hero slack bridge executes scheduled continue follow-ups when the timer fires", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-fire-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return await system.store.updateSession(session.sessionId, {
      status: "running",
      lastInputText: input
    });
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "scheduled follow-up handled";

  await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "U1",
    message: "continue the audit",
    hours: 1,
    intervalMinutes: 20
  });

  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\ncontinue the audit$/);
  await timers.runNext();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sentInputs.length, 2);
  assert.match(sentInputs[1] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[1] ?? "", /User request:\ncontinue the audit$/);
  assert.equal(slackClient.posts.some((post) => post.text.includes("[Reply 2 | Update")), true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(system.sessionStatus(session.sessionId).continueLoop?.remainingRuns !== null, true);
});

test("hero slack bridge restores scheduled continue follow-ups from persisted session state", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-restore-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "U1",
      message: "restore the loop",
      intervalMs: 20 * 60_000,
      remainingRuns: 3,
      nextRunAt: new Date(1_000_000 + 20 * 60_000).toISOString(),
      startedAt: "2026-03-27T00:00:00.000Z",
      totalRuns: 4,
      completedRuns: 1
    }
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return { ...system.sessionStatus(session.sessionId), lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "restored follow-up handled";

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    now: () => 1_000_000,
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  assert.equal(timers.scheduled.size, 1);
  await timers.runNext();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\nrestore the loop$/);
});

test("hero slack bridge restores a persisted continue loop after restart and delivers the final loop-ended summary", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-restore-summary-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "U1",
      message: "restore the loop",
      intervalMs: 20 * 60_000,
      remainingRuns: 1,
      nextRunAt: new Date(1_000_000 + 20 * 60_000).toISOString(),
      startedAt: "2026-03-27T00:00:00.000Z",
      totalRuns: 2,
      completedRuns: 1
    }
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return await system.store.updateSession(session.sessionId, {
      status: "running",
      lastInputText: input
    });
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async (replySession: SessionRecord) =>
    replySession.lastInputText?.includes("scheduled continue loop has ended")
      ? "- Restored after restart\n- Final scheduled run completed\n- Outcome sent to Slack"
      : "restored follow-up handled";

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    now: () => 1_000_000,
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  assert.equal(timers.scheduled.size, 1);
  await timers.runNext();
  await new Promise((resolve) => setTimeout(resolve, 6500));

  const deliveredTexts = [...slackClient.posts.map((post) => post.text), ...slackClient.updates.map((update) => update.text)];

  assert.equal(sentInputs.length >= 2, true);
  assert.equal(sentInputs.some((input) => /User request:\nrestore the loop$/.test(input)), true);
  assert.equal(sentInputs.some((input) => /scheduled continue loop has ended/i.test(input)), true);
  assert.equal(sentInputs.some((input) => /total runs 2/i.test(input)), true);
  assert.equal(sentInputs.some((input) => /completed runs 2/i.test(input)), true);
  assert.equal(deliveredTexts.some((text) => text.includes("Continue loop ended.")), true);
  assert.equal(deliveredTexts.some((text) => text.includes("Stats: total runs 2, completed runs 2, interval minutes 20")), true);
  assert.equal(deliveredTexts.some((text) => text.includes("- Restored after restart")), true);
  assert.equal(system.sessionStatus(session.sessionId).continueLoop ?? null, null);
});

test("hero slack bridge preserves a scheduled continue loop when a timed follow-up cannot be dispatched", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-retry-after-failure-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    now: () => 1_000_000
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  let sendCount = 0;
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    sendCount += 1;
    if (sendCount >= 2) {
      throw new Error("tmux session missing");
    }
    return { ...system.sessionStatus(session.sessionId), lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async (replySession: SessionRecord) =>
    replySession.lastInputText?.includes("scheduled continue loop has ended") ? "should not happen" : "continue iteration handled";

  await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "U1",
    message: "continue the audit",
    hours: 1,
    intervalMinutes: 60
  });

  await timers.runNext();
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(sentInputs.length, 2);
  assert.equal(system.sessionStatus(session.sessionId).continueLoop?.remainingRuns, 1);
  assert.equal(system.sessionStatus(session.sessionId).continueLoop?.completedRuns, 1);
  assert.equal(system.sessionStatus(session.sessionId).continueLoop?.nextRunAt, new Date(1_000_000 + 60_000).toISOString());
  assert.equal(system.sessionStatus(session.sessionId).runtimeCrashNotifiedAt !== null, true);
  assert.equal(timers.scheduled.size >= 1, true);
  assert.equal(sentInputs.some((input) => /scheduled continue loop has ended/i.test(input)), false);
  assert.equal(slackClient.posts.some((post) => /Hero lost the tmux runtime/i.test(post.text)), true);
});

test("hero slack bridge drops an expired blocked codex reply state on restart so the session can keep replying", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-expired-reply-state-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    slackReplyState: {
      turnId: "stale_turn",
      replyNumber: 7,
      updateNumber: 2,
      actor: "U1",
      input: "Please reply",
      placeholderTs: "1.2",
      dispatched: true,
      structuredReplyDeadlineAt: 1_050_000,
      status: "blocked",
      sawStructuredEvent: false,
      finalReplyDelivered: false,
      finalReplyText: null,
      finalReplyImages: [],
      finalReplyVideos: [],
      lastProgressText: null,
      lastProgressPostedAt: null,
      progressHistory: [],
      progressCount: 0
    }
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return { ...system.sessionStatus(session.sessionId), lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "fresh reply after restart";

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    now: () => 1_100_000,
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(system.store.getSession(session.sessionId)?.slackReplyState, null);

  await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "U1",
    message: "resume work"
  });

  assert.equal(sentInputs.length, 1);
  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\nresume work$/);
  assert.equal(system.store.getSession(session.sessionId)?.slackReplyState?.input?.includes("resume work") ?? false, true);
});

test("hero slack bridge resyncs the schedule canvas when restoring a persisted continue loop", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-restore-schedule-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "U1",
      message: "restore the loop",
      intervalMs: 20 * 60_000,
      remainingRuns: 3,
      nextRunAt: new Date(1_000_000 + 20 * 60_000).toISOString(),
      startedAt: "2026-03-27T00:00:00.000Z",
      totalRuns: 4,
      completedRuns: 1
    }
  });

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    now: () => 1_000_000
  });

  await new Promise((resolve) => setTimeout(resolve, 50));

  const scheduleCanvas = slackClient.canvasesByChannel.get("C1")?.find((canvas) => canvas.label === "schedule");
  assert.equal(Boolean(scheduleCanvas), true);
  const markdown = slackClient.canvasMarkdownById.get(scheduleCanvas?.canvasId ?? "") ?? "";
  assert.match(markdown, /\| continue:sess_/);
  assert.match(markdown, /\| active \|/);
  assert.match(markdown, /Restored after app restart\./);
});

test("hero slack bridge posts a schedule warning when restoring a persisted continue loop with an invalid schedule canvas", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-restore-warning-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    continueLoop: {
      actor: "U1",
      message: "restore the loop",
      intervalMs: 20 * 60_000,
      remainingRuns: 3,
      nextRunAt: new Date(1_000_000 + 20 * 60_000).toISOString(),
      startedAt: "2026-03-27T00:00:00.000Z",
      totalRuns: 4,
      completedRuns: 1
    }
  });

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "F_SCHEDULE", label: "schedule" }]);
  slackClient.canvasMarkdownById.set("F_SCHEDULE", "# schedule\n\nthis is not the managed table\n");
  const timers = new FakeTimers();
  createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    now: () => 1_000_000
  });

  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(
    slackClient.posts.some(
      (post) =>
        post.thread_ts === "1.1" &&
        /Fix the `schedule` canvas table before Hero can sync scheduled actions again\./.test(post.text)
    ),
    true
  );
});

test("hero slack bridge requests a point-form summary after the final continue iteration", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-summary-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
      ,
    timers,
    now: () => 1_000_000
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return { ...system.sessionStatus(session.sessionId), lastInputText: input };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async (replySession: SessionRecord) =>
    replySession.lastInputText?.includes("scheduled continue loop has ended")
      ? "- Refactored state reads\n- Added polling seam\n- Targeted tests passed"
      : "continue iteration handled";

  await bridge.handleContinueRequest({
    sessionId: session.sessionId,
    actor: "U1",
    message: "continue the audit",
    hours: 1,
    intervalMinutes: 60
  });

  await timers.runNext();
  await new Promise((resolve) => setTimeout(resolve, 6500));

  const deliveredTexts = [...slackClient.posts.map((post) => post.text), ...slackClient.updates.map((update) => update.text)];

  assert.match(sentInputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[0] ?? "", /User request:\ncontinue the audit$/);
  assert.match(sentInputs[1] ?? "", /Slack reply requirement for this turn:/);
  assert.match(sentInputs[1] ?? "", /User request:\ncontinue the audit$/);
  assert.match(sentInputs[2] ?? "", /scheduled continue loop has ended/i);
  assert.match(sentInputs[2] ?? "", /total runs 2/i);
  assert.match(sentInputs[2] ?? "", /completed runs 2/i);
  assert.match(sentInputs[2] ?? "", /interval minutes 60/i);
  assert.equal(deliveredTexts.some((text) => text.includes("Continue loop ended.")), true);
  assert.equal(deliveredTexts.some((text) => text.includes("Stats: total runs 2, completed runs 2, interval minutes 60")), true);
  assert.equal(deliveredTexts.some((text) => text.includes("- Refactored state reads")), true);
  assert.equal(system.sessionStatus(session.sessionId).continueLoop ?? null, null);
});

test("hero slack bridge enforces the continue-loop-ended banner and stats for side-channel finals", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-summary-side-channel-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  await system.store.updateSession(session.sessionId, {
    lastInputText: [
      "Slack reply requirement for this turn:",
      "User request:",
      "The scheduled continue loop has ended. Send the Slack final reply now. Explicitly say that the continue loop has ended. Include concise stats: total runs 2, completed runs 2, interval minutes 60, started at 2026-04-04T18:00:00.000Z, ended at 2026-04-04T19:00:00.000Z."
    ].join("\n"),
    slackReplyState: {
      turnId: "continue_summary_turn",
      replyNumber: 3,
      updateNumber: 1,
      actor: "U1",
      input: "continue loop summary",
      placeholderTs: "1.0001",
      dispatched: true,
      structuredReplyDeadlineAt: Date.now() + 60_000,
      status: "pending",
      sawStructuredEvent: false,
      finalReplyDelivered: false,
      finalReplyText: null,
      finalReplyImages: [],
      finalReplyVideos: [],
      lastProgressText: null,
      lastProgressPostedAt: null,
      progressHistory: [],
      progressCount: 0
    }
  });

  const result = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "- Refactored state reads\n- Added polling seam\n- Targeted tests passed"
    }
  });

  assert.deepEqual(result, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(slackClient.updates.some((update) => update.text.includes("Continue loop ended.")), true);
  assert.equal(
    slackClient.updates.some((update) =>
      update.text.includes("Stats: total runs 2, completed runs 2, interval minutes 60, started at 2026-04-04T18:00:00.000Z, ended at 2026-04-04T19:00:00.000Z.")
    ),
    true
  );
  assert.equal(slackClient.updates.some((update) => update.text.includes("- Refactored state reads")), true);
});

test("hero slack bridge cancels scheduled continue loops", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-continue-cancel-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({ ...session, lastInputText: input })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "cancel test";

  await bridge.handleCommand({
    command: {
      text: "continue --hours 1 --interval-minutes 30",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  let response = "";
  await bridge.handleCommand({
    command: {
      text: "continue --cancel",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  assert.match(response, /Cancelled scheduled continue loop/);
  assert.equal(timers.scheduled.size, 0);
});

test("hero slack bridge polls transcript output and posts assistant replies for thread messages", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-thread-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  let captureCount = 0;
  system.sendInput = (async () => session) as typeof system.sendInput;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [];
    }
    if (captureCount === 2) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "codex answer",
          normalizedText: "codex answer",
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "hello from slack",
      user: "U1"
    },
    body: {
      event_id: "Ev123"
    }
  });

  assert.equal(captureCount >= 3, true);
  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text.includes("codex answer")), true);
});

test("hero slack bridge can bind a running session to a pasted Slack canvas URL and persist it", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-bind-canvas-url-"));
  const config = createDefaultHeroConfig(dir);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "FABC12345", label: "Hero Tasks" }]);
  slackClient.canvasIdByChannel.set("C1", "FABC12345");
  slackClient.canvasMarkdownById.set(
    "FABC12345",
    [
      "# Hero Tasks",
      "",
      "_Managed by tmux-slack-hero task home MCP server._",
      "",
      "Updated: 2026-03-29T00:00:00.000Z",
      "",
      "## Active",
      "- [task-1] Adopt real canvas binding",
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
  );
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const forwardedInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    forwardedInputs.push(input);
    return system.sessionStatus(session.sessionId);
  }) as typeof system.sendInput;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      thread_ts: "1.1",
      ts: "1.2",
      text: "<https://intelligentit-hfa5923.slack.com/docs/T1/FABC12345|Hero Tasks>",
      user: "U1"
    },
    body: {
      event_id: "Ev_bind_canvas"
    }
  });

  const updated = system.sessionStatus(session.sessionId);
  assert.equal(updated.taskSource?.board.id, "FABC12345");
  assert.equal(updated.slackCanvas?.canvasId, "FABC12345");
  assert.equal(forwardedInputs.some((input) => input.includes("shared task board for this session was updated from a Slack canvas URL")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("Task board updated for this session.")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("Slack canvas is now the only task source for this session.")), true);
});

test("hero slack bridge binds a pasted Slack canvas URL even when import falls back and the thread ts is stale", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-bind-canvas-url-stale-thread-"));
  const config = createDefaultHeroConfig(dir);
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.canvasesByChannel.set("C1", [{ canvasId: "FABC12345", label: "Hero Tasks" }]);
  slackClient.canvasIdByChannel.set("C1", "FABC12345");
  slackClient.filesInfoErrorByCanvasId.set("FABC12345", "missing_scope");
  const originalPostMessage = slackClient.chat.postMessage;
  let firstThreadedAttempt = true;
  slackClient.chat.postMessage = async (args) => {
    if (firstThreadedAttempt && args.thread_ts) {
      firstThreadedAttempt = false;
      const failure = new Error("Slack error: invalid_thread_ts") as Error & { data?: { error: string } };
      failure.data = { error: "invalid_thread_ts" };
      throw failure;
    }
    return originalPostMessage(args);
  };

  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1774702286799.000001",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const forwardedInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    forwardedInputs.push(input);
    return system.sessionStatus(session.sessionId);
  }) as typeof system.sendInput;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      thread_ts: "1774702286799.000001",
      ts: "1.2",
      text: "<https://intelligentit-hfa5923.slack.com/docs/T1/FABC12345|Hero Tasks>",
      user: "U1"
    },
    body: {
      event_id: "Ev_bind_canvas_stale_thread"
    }
  });

  const updated = system.sessionStatus(session.sessionId);
  assert.equal(updated.taskSource?.board.id, "FABC12345");
  assert.equal(updated.slackCanvas?.canvasId, "FABC12345");
  assert.equal(updated.slackCanvas?.lastSyncError, null);
  assert.equal(forwardedInputs.some((input) => input.includes("shared task board for this session was updated from a Slack canvas URL")), true);
  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text.includes("Task board updated for this session.")), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("Slack canvas is now the only task source for this session.")), true);
});

test("hero slack bridge routes top-level channel messages to the active session", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-channel-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  let captureCount = 0;
  system.sendInput = (async () => session) as typeof system.sendInput;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [];
    }
    if (captureCount === 2) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "codex answer",
          normalizedText: "codex answer",
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "hello from channel",
      user: "U1"
    },
    body: {
      event_id: "Ev123-channel"
    }
  });

  assert.equal(captureCount >= 3, true);
  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text.includes("codex answer")), true);
});

test("hero slack bridge falls back to the active session when a thread points at a closed session", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-thread-fallback-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const staleSession = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(staleSession.sessionId, {
    status: "closed"
  });
  const activeSession = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.2",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  let routedSessionId = "";
  let captureCount = 0;
  system.sendInput = (async (sessionId) => {
    routedSessionId = sessionId;
    return system.sessionStatus(sessionId);
  }) as typeof system.sendInput;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "routed answer";
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [];
    }
    if (captureCount === 2) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: activeSession.sessionId,
          rawText: "routed answer",
          normalizedText: "routed answer",
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      thread_ts: "1.1",
      ts: "1.3",
      text: "retry in the old thread",
      user: "U1"
    },
    body: {
      event_id: "Ev123-thread-fallback"
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(routedSessionId, activeSession.sessionId);
  assert.equal(slackClient.posts.some((post) => post.text.includes("routed answer")), true);
});

test("hero slack bridge summarizes oversized assistant replies for Slack and keeps full output in audit", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-chunked-reply-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const longReply = [
    "I updated the channel-level flow and tightened the Slack bridge behavior.",
    "",
    "```diff",
    "- old thread-based behavior",
    "+ new channel-level behavior",
    "```",
    "",
    ...Array.from({ length: 180 }, (_, idx) => `+ line ${idx} changed in slackBridge.ts with additional context ${"x".repeat(40)}`)
  ].join("\n");
  system.sendInput = (async () => session) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => longReply;

  const postCountBefore = slackClient.posts.length;
  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "hello from slack",
      user: "U1"
    },
    body: {
      event_id: "Ev-chunked"
    }
  });

  const newPosts = slackClient.posts.slice(postCountBefore);
  assert.equal(newPosts.length, 1);
  assert.equal(newPosts.every((post) => !post.thread_ts), true);
  assert.match(newPosts[0]?.text ?? "", /Full response kept off Slack for readability/);
  assert.match(newPosts[0]?.text ?? "", /execution_url: http:\/\/127\.0\.0\.1:/);
  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.role === "assistant" && message.body === longReply), true);
});

test("hero slack bridge keeps large replies visible when they fit within three Slack messages", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-three-chunks-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const mediumReply = Array.from({ length: 105 }, (_, idx) => `Line ${idx + 1}: ${"x".repeat(85)}`).join("\n");
  system.sendInput = (async () => session) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => mediumReply;

  const postCountBefore = slackClient.posts.length;
  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "show me the medium reply",
      user: "U1"
    },
    body: {
      event_id: "Ev-three-chunks"
    }
  });

  const newPosts = slackClient.posts.slice(postCountBefore);
  assert.equal(newPosts.length, 3);
  assert.equal(newPosts.every((post) => !post.text.includes("Full response kept off Slack for readability")), true);
  const combined = newPosts.map((post) => post.text).join("\n");
  assert.equal(combined.includes("Line 1:"), true);
  assert.equal(combined.includes("Line 105:"), true);
});

test("hero slack bridge does not inject Codex into large-reply summaries outside codex", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-operator-shell-summary-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("operator-shell").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "operator-shell",
    cwd: dir,
    sandboxProfile: "repo_write_with_shell",
    ownerUserId: "U1"
  });

  const longReply = [
    "I inspected the terminal workflow and found multiple follow-up changes.",
    "",
    "```diff",
    "- old shell workflow",
    "+ new shell workflow",
    "```",
    "",
    ...Array.from({ length: 180 }, (_, idx) => `+ operator-shell change ${idx} with context ${"x".repeat(40)}`)
  ].join("\n");
  system.sendInput = (async () => session) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("operator-shell").renderSlackReply = async () => longReply;

  const postCountBefore = slackClient.posts.length;
  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "show the shell summary",
      user: "U1"
    },
    body: {
      event_id: "Ev-operator-shell-summary"
    }
  });

  const newPosts = slackClient.posts.slice(postCountBefore);
  assert.equal(newPosts.length, 1);
  assert.match(newPosts[0]?.text ?? "", /I inspected the terminal workflow and found multiple follow-up changes\./);
  assert.doesNotMatch(newPosts[0]?.text ?? "", /Codex/);
  assert.match(newPosts[0]?.text ?? "", /Full response kept off Slack for readability/);
});

test("hero slack bridge strips codex interactive chrome from assistant replies", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-clean-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  system.sendInput = (async () => ({ ...session, lastInputText: "Hey!" })) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "noisy codex transcript",
          normalizedText: "› Hey!\n\n• Hey. What do you need done?\n\n› Explain this codebase\n\n  gpt-5.4 default · 100% left · ~/code/example-repo",
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "Hey!",
      user: "U1"
    },
    body: {
      event_id: "Ev456"
    }
  });

  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text === "Hey. What do you need done?"), true);
  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.role === "assistant" && message.body === "Hey. What do you need done?"), true);
});

test("hero slack bridge keeps multiline codex replies instead of clipping to the first line", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-multiline-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  system.sendInput = (async () => ({ ...session, lastInputText: "be helpful" })) as typeof system.sendInput;
  let multilineCaptureCount = 0;
  system.captureTranscript = (async () => {
    multilineCaptureCount += 1;
    if (multilineCaptureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "multiline codex transcript",
          normalizedText: [
            "› be helpful",
            "",
            "• Not by default.",
            "",
            "  I can still help in a useful way.",
            "",
            "  If you want, I can inspect the repo and the session host next.",
            "",
            "› Explain this codebase",
            "",
            "  gpt-5.4 default · 100% left · ~/code/example-repo"
          ].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "be helpful",
      user: "U1"
    },
    body: {
      event_id: "Ev999"
    }
  });

  const expected = [
    "Not by default.",
    "  I can still help in a useful way.",
    "  If you want, I can inspect the repo and the session host next."
  ].join("\n");
  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text === expected), true);
});

test("hero slack bridge drops tool-log noise from codex fallback replies", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-clean-fallback-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session, lastInputText: "status?" })) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "fallback transcript",
          normalizedText: [
            "› status?",
            "",
            "123 + changed line",
            "────────────────────────────────────────────────────────────────",
            "• Ran npm test",
            "└ all green",
            "",
            "• I fixed the repo picker and restarted the hero server.",
            "",
            "• Next step is to verify the Slack modal."
          ].join("\n"),
          nextCursorPaneLine: 2
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "status?",
      user: "U1"
    },
    body: {
      event_id: "Ev-clean-fallback"
    }
  });

  const posted = slackClient.posts.at(-1)?.text ?? "";
  assert.equal(posted.includes("Ran npm test"), false);
  assert.equal(posted.includes("123 + changed line"), false);
  assert.equal(posted.includes("I fixed the repo picker"), true);
});

test("hero slack bridge keeps only the last user-facing Codex segment from a noisy transcript", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-last-segment-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session, lastInputText: "status?" })) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "forge-dev style transcript",
          normalizedText: [
            "› status?",
            "",
            "• I’m tracing the current Slack output path.",
            "",
            "• Ran npm test",
            "└ all green",
            "",
            "─ Worked for 12s ───────────────────────────────────────────────────────────────",
            "",
            "• I’ve fixed the delivery path and restarted the server.",
            "",
            "• Ran curl -sf http://127.0.0.1:3015/health/live",
            "└ {\"ok\":true}",
            "",
            "─ Worked for 8s ────────────────────────────────────────────────────────────────",
            "",
            "• What’s up:",
            "",
            "  - Slack now gets the clean final answer only.",
            "  - A working placeholder appears while Codex is busy.",
            "",
            "  Try it again.",
            "",
            "  gpt-5.4 default · 22% left · ~/code/example-repo"
          ].join("\n"),
          nextCursorPaneLine: 2
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "status?",
      user: "U1"
    },
    body: {
      event_id: "Ev-last-segment"
    }
  });

  const posted = slackClient.posts.at(-1)?.text ?? "";
  assert.equal(posted.includes("I’m tracing the current Slack output path."), false);
  assert.equal(posted.includes("Ran npm test"), false);
  assert.equal(posted.includes("Slack now gets the clean final answer only."), true);
  assert.equal(posted.includes("A working placeholder appears while Codex is busy."), true);
  assert.equal(posted.includes("Try it again."), true);
});

test("hero slack bridge shows a working placeholder before delivering the final reply", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-working-placeholder-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session, lastInputText: "hello" })) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "final transcript",
          normalizedText: ["› hello", "", "• Final clean answer."].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "hello",
      user: "U1"
    },
    body: {
      event_id: "Ev-working-placeholder"
    }
  });

  assert.equal(slackClient.updates.some((update) => update.text === "Final clean answer."), true);
  assert.equal(slackClient.posts.some((post) => post.text === "Final clean answer."), true);
});

test("hero slack bridge does not post codex in-progress working state as the final reply", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-working-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  system.sendInput = (async () => ({ ...session, lastInputText: "question" })) as typeof system.sendInput;
  let calls = 0;
  system.captureTranscript = (async () => {
    calls += 1;
    if (calls === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "working transcript",
          normalizedText: ["› question", "", "• Working (1s • esc to interrupt)"].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    if (calls === 2) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "final transcript",
          normalizedText: ["", "• Final answer with enough detail."].join("\n"),
          nextCursorPaneLine: 2
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "question",
      user: "U1"
    },
    body: {
      event_id: "Ev1000"
    }
  });

  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text === "Final answer with enough detail."), true);
  assert.equal(slackClient.posts.some((post) => post.text.includes("Working (1s")), false);
});

test("hero slack bridge does not mistake echoed wrapped input for the final reply", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-echo-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  const input = "Answer in 3 short paragraphs explaining what context you retain across this session.";
  system.sendInput = (async () => ({ ...session, lastInputText: input })) as typeof system.sendInput;
  let calls = 0;
  system.captureTranscript = (async () => {
    calls += 1;
    if (calls === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "echoed input transcript",
          normalizedText: [
            "› Answer in 3 short paragraphs explaining what context you retain across this",
            "  session.",
            "",
            "  Answer in 3 short paragraphs explaining what context you retain across this",
            "  session."
          ].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    if (calls === 2) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "final multiline transcript",
          normalizedText: [
            "",
            "• First paragraph.",
            "",
            "  Second paragraph.",
            "",
            "  Third paragraph."
          ].join("\n"),
          nextCursorPaneLine: 2
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: input,
      user: "U1"
    },
    body: {
      event_id: "Ev1001"
    }
  });

  const expected = ["First paragraph.", "  Second paragraph.", "  Third paragraph."].join("\n");
  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text === expected), true);
});

test("hero slack bridge records tmux dispatch audit details", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-dispatch-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "read_only",
    ownerUserId: "U1"
  });
  system.runtimeRegistry.get("codex").sendInput = async () => undefined;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "dispatch audit complete";
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "hello from slack",
      user: "U1"
    },
    body: {
      event_id: "Ev789"
    }
  });

  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.role === "system" && message.body.includes("tmux send-keys -> hero_")), true);
  assert.equal(messages.some((message) => message.role === "system" && message.body.includes("hello from slack")), true);
  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text === "dispatch audit complete"), true);
});

test("hero slack bridge posts approval actions when Codex requests approval", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-approval-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  system.sendInput = (async () => ({ ...session, lastInputText: "please create a file" })) as typeof system.sendInput;
  let approvalCaptureCount = 0;
  system.captureTranscript = (async () => {
    approvalCaptureCount += 1;
    if (approvalCaptureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "approval transcript",
          normalizedText: [
            "› please create a file",
            "",
            "• Approval required before executing command: touch hero.txt",
            "  Approve or deny this command."
          ].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "please create a file",
      user: "U1"
    },
    body: {
      event_id: "Ev2000"
    }
  });

  const updated = system.sessionStatus(session.sessionId);
  assert.equal(updated.status, "waiting_approval");
  assert.equal(updated.pendingInteraction?.kind, "approval");
  assert.equal(slackClient.posts.some((post) => Array.isArray(post.blocks) && post.text.includes("Codex is requesting approval")), true);
});

test("hero slack bridge posts numbered choice actions when Codex asks for an option", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-choice-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  system.sendInput = (async () => ({ ...session, lastInputText: "start" })) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "choice transcript",
          normalizedText: [
            "› start",
            "",
            "Do you trust this repo?",
            "1. Yes, trust and continue",
            "2. No, cancel"
          ].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "start",
      user: "U1"
    },
    body: {
      event_id: "Ev-choice"
    }
  });

  const updated = system.sessionStatus(session.sessionId);
  assert.equal(updated.status, "waiting_user");
  assert.equal(updated.pendingInteraction?.kind, "choice");
  assert.equal(updated.pendingInteraction?.options.map((option) => option.input).join(","), "1,2");
  assert.equal(slackClient.posts.some((post) => Array.isArray(post.blocks) && post.text.includes("Codex needs your choice")), true);
});

test("hero slack bridge maps Slack choice actions back into tmux input", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-choice-action-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    status: "waiting_user",
    pendingInteraction: {
      kind: "choice",
      interactionId: "choice_test",
      fingerprint: "do you trust this repo 1 yes 2 no",
      title: "Codex needs your choice",
      detail: "Do you trust this repo?\n1. Yes, trust and continue\n2. No, cancel",
      command: null,
      requestedAt: new Date().toISOString(),
      options: [
        { id: "1", label: "Yes, trust and continue", input: "1" },
        { id: "2", label: "No, cancel", input: "2" }
      ],
      slackPromptTs: "1.3"
    }
  });

  const inputs: string[] = [];
  system.sendInput = (async (sessionId, input) => {
    inputs.push(input);
    return {
      ...system.sessionStatus(sessionId),
      lastInputText: input
    };
  }) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "post choice transcript",
          normalizedText: ["› 1", "", "• Trusted repo and continued."].join("\n"),
          nextCursorPaneLine: 2
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleBlockAction({
    action: {
      action_id: "hero_choose",
      value: `${session.sessionId}:choice_test:1`
    },
    userId: "U1"
  });

  assert.equal(inputs.length, 1);
  assert.match(inputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(inputs[0] ?? "", /User request:\n1$/);
  assert.equal(system.sessionStatus(session.sessionId).pendingInteraction, null);
  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text.includes("Execution finished with no reply from codex.")), true);
  assert.equal(slackClient.updates.some((update) => update.ts === "1.3" && update.text.includes("Selected `Yes, trust and continue` by <@U1>.")), true);
});

test("hero slack bridge caps rendered Slack choice buttons to stay under block limits", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-choice-cap-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session, lastInputText: "continue" })) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "large choice transcript",
          normalizedText: [
            "› continue",
            "",
            "Codex needs your choice.",
            ...Array.from({ length: 40 }, (_, index) => `${index + 1}. Option ${index + 1}`)
          ].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "continue",
      user: "U1"
    },
    body: {
      event_id: "Ev-choice-cap"
    }
  });

  const choicePost = slackClient.posts.find((post) => Array.isArray(post.blocks) && post.text.includes("Codex needs your choice"));
  assert.ok(choicePost);
  const blocks = choicePost?.blocks ?? [];
  const actionBlocks = blocks.filter((block) => block.type === "actions");
  const buttonCount = actionBlocks.reduce((count, block) => count + (((block as { elements?: unknown[] }).elements ?? []).length), 0);
  const contextBlock = blocks.find((block) => block.type === "context") as { elements?: Array<{ text?: string }> } | undefined;

  assert.equal(buttonCount, 25);
  assert.match(String(contextBlock?.elements?.[0]?.text ?? ""), /Showing the first 25 options in Slack/);
});

test("hero slack bridge maps Slack approval actions back into tmux input and audits the decision", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-approval-action-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    status: "waiting_approval",
    pendingInteraction: {
      kind: "approval",
      interactionId: "approval_test",
      fingerprint: "approval required before executing command: touch hero.txt approve or deny this command.",
      title: "Codex is requesting approval",
      detail: "Approval required before executing command: touch hero.txt\nApprove or deny this command.",
      command: "touch hero.txt",
      requestedAt: new Date().toISOString(),
      approvalInput: "y",
      denyInput: "n",
      slackPromptTs: "1.3"
    }
  });

  const inputs: string[] = [];
  system.sendInput = (async (sessionId, input) => {
    inputs.push(input);
    return {
      ...system.sessionStatus(sessionId),
      lastInputText: input
    };
  }) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "post approval transcript",
          normalizedText: ["› y", "", "• Done. I created the file."].join("\n"),
          nextCursorPaneLine: 2
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleBlockAction({
    action: {
      action_id: "hero_approve",
      value: `${session.sessionId}:approval_test`
    },
    userId: "U1"
  });

  assert.equal(inputs.length, 1);
  assert.match(inputs[0] ?? "", /Slack reply requirement for this turn:/);
  assert.match(inputs[0] ?? "", /User request:\ny$/);
  assert.equal(system.sessionStatus(session.sessionId).pendingInteraction, null);
  assert.equal(slackClient.posts.some((post) => !post.thread_ts && post.text.includes("Execution finished with no reply from codex.")), true);
  assert.equal(slackClient.updates.some((update) => update.ts === "1.3" && update.text.includes("Done. Approved by <@U1>.")), true);
  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.role === "system" && message.body.includes("approve by U1")), true);
});

test("hero slack bridge summarizes oversized post-approval replies for Slack and keeps full output in audit", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-approval-chunked-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    status: "waiting_approval",
    pendingInteraction: {
      kind: "approval",
      interactionId: "approval_test",
      fingerprint: "approval required",
      title: "Codex is requesting approval",
      detail: "Approval required before executing command.",
      command: "touch hero.txt",
      requestedAt: new Date().toISOString(),
      approvalInput: "y",
      denyInput: "n",
      slackPromptTs: "1.3"
    }
  });

  const longReply = [
    "I finished the approval path changes and updated the bridge tests.",
    "",
    "```diff",
    "- stale approval prompts lingered",
    "+ approval prompts now flip to done or stale",
    "```",
    "",
    ...Array.from({ length: 180 }, (_, idx) => `+ approval flow line ${idx} with additional context ${"y".repeat(40)}`)
  ].join("\n");
  system.sendInput = (async (sessionId, input) => ({
    ...system.sessionStatus(sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => longReply;

  const postCountBefore = slackClient.posts.length;
  await bridge.handleBlockAction({
    action: {
      action_id: "hero_approve",
      value: `${session.sessionId}:approval_test`
    },
    userId: "U1"
  });

  const newPosts = slackClient.posts.slice(postCountBefore);
  assert.equal(newPosts.length, 1);
  assert.equal(newPosts.every((post) => !post.thread_ts), true);
  assert.match(newPosts[0]?.text ?? "", /Full response kept off Slack for readability/);
  assert.match(newPosts[0]?.text ?? "", /execution_url: http:\/\/127\.0\.0\.1:/);
  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.role === "assistant" && message.body === longReply), true);
});

test("hero slack bridge reports stale approval clicks instead of failing silently", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-codex-approval-stale-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    status: "waiting_approval",
    pendingInteraction: {
      kind: "approval",
      interactionId: "approval_current",
      fingerprint: "current approval",
      title: "Codex is requesting approval",
      detail: "Approval required.",
      command: "touch hero.txt",
      requestedAt: new Date().toISOString(),
      approvalInput: "y",
      denyInput: "n",
      slackPromptTs: "1.3"
    }
  });

  const inputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    inputs.push(input);
    return system.sessionStatus(session.sessionId);
  }) as typeof system.sendInput;

  await bridge.handleBlockAction({
    action: {
      action_id: "hero_approve",
      value: `${session.sessionId}:approval_old`
    },
    userId: "U1"
  });

  assert.deepEqual(inputs, []);
  assert.equal(
    slackClient.posts.some(
      (post) => !post.thread_ts && post.text.includes("ignored because this Slack action is no longer current")
    ),
    true
  );
  assert.equal(slackClient.updates.some((update) => update.ts === "1.3" && update.text.includes("Done. This approval prompt is stale.")), true);
  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.body.includes("interaction.stale_action") || message.body.includes("hero_approve ignored")), true);
});

test("hero slack bridge applies approved plan review actions to the canvas and continues the tmux session", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-plan-review-approve-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("claude-code").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  const canvasId = "F_PLAN";
  const markdown = [
    "# Hero Tasks",
    "",
    "Freeform note.",
    "",
    "<!-- hero-plan-block:start -->",
    "## Plan Review",
    "Artifact ID: plan_1",
    "Revision: 4",
    "Status: in_review",
    "Title: Plan mode flow",
    "Summary: Write and review plans through MCP.",
    "Requested By: U1",
    "Requested At: 2026-04-03T00:00:00.000Z",
    "Reviewer: None",
    "Reviewed At: None",
    "Last Action: requested_review",
    "<!-- hero-plan-block:end -->",
    ""
  ].join("\n");
  slackClient.canvasMarkdownById.set(canvasId, markdown);

  await system.store.updateSession(session.sessionId, {
    slackCanvas: {
      canvasId,
      channelUrl: "https://example.test/canvas",
      lastSyncedAt: null,
      lastSyncError: null
    },
    planningArtifact: {
      artifactId: "plan_1",
      revision: 4,
      status: "in_review",
      fingerprint: JSON.stringify({ artifactId: "plan_1", revision: 4 }),
      canvasId,
      summary: {
        title: "Plan mode flow",
        summary: "Write and review plans through MCP.",
        requestedBy: "U1",
        requestedAt: "2026-04-03T00:00:00.000Z",
        reviewerId: null,
        reviewedAt: null,
        lastAction: "requested_review"
      }
    },
    pendingPlanReview: {
      artifactId: "plan_1",
      revision: 4,
      fingerprint: JSON.stringify({ artifactId: "plan_1", revision: 4 }),
      status: "in_review",
      slackPromptTs: "1.9",
      requestedAt: "2026-04-03T00:00:00.000Z",
      allowedActions: ["approve", "changes_requested", "continue"]
    }
  });

  const inputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    inputs.push(input);
    return system.sessionStatus(session.sessionId);
  }) as typeof system.sendInput;

  await bridge.handleBlockAction({
    action: {
      action_id: "hero_plan_approve",
      value: `${session.sessionId}:plan_1:4`
    },
    userId: "U2"
  });

  assert.equal(system.sessionStatus(session.sessionId).pendingPlanReview, null);
  assert.equal(system.sessionStatus(session.sessionId).planningArtifact?.status, "approved");
  assert.equal(system.sessionStatus(session.sessionId).planningArtifact?.summary.reviewerId, "U2");
  assert.equal(system.sessionStatus(session.sessionId).planningArtifact?.summary.lastAction, "approved");
  assert.match(slackClient.canvasMarkdownById.get(canvasId) ?? "", /Status: approved/);
  assert.match(slackClient.canvasMarkdownById.get(canvasId) ?? "", /Reviewer: U2/);
  assert.equal(slackClient.updates.some((update) => update.ts === "1.9" && update.text.includes("Done. Approved by <@U2>.")), true);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0] ?? "", /Re-read the current planning artifact through the mounted hero-task MCP server/);
  assert.match(inputs[0] ?? "", /Use hero_get_planning_artifact/);
  assert.match(inputs[0] ?? "", /Latest review decision: approved/);
  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.body.includes("planning_review.decision") || message.body.includes("approved by U2")), true);
});

test("hero slack bridge reports stale plan review clicks instead of continuing with old revisions", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-plan-review-stale-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("claude-code").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "claude-code",
    cwd: dir,
    sandboxProfile: "repo_write",
    ownerUserId: "U1"
  });

  await system.store.updateSession(session.sessionId, {
    planningArtifact: {
      artifactId: "plan_1",
      revision: 4,
      status: "in_review",
      fingerprint: "fp-4",
      canvasId: "F_PLAN",
      summary: {
        title: "Plan mode flow",
        summary: "Write and review plans through MCP.",
        requestedBy: "U1",
        requestedAt: "2026-04-03T00:00:00.000Z",
        reviewerId: null,
        reviewedAt: null,
        lastAction: "requested_review"
      }
    },
    pendingPlanReview: {
      artifactId: "plan_1",
      revision: 4,
      fingerprint: "fp-4",
      status: "in_review",
      slackPromptTs: "1.9",
      requestedAt: "2026-04-03T00:00:00.000Z",
      allowedActions: ["approve", "changes_requested", "continue"]
    }
  });

  const inputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    inputs.push(input);
    return system.sessionStatus(session.sessionId);
  }) as typeof system.sendInput;

  await bridge.handleBlockAction({
    action: {
      action_id: "hero_plan_approve",
      value: `${session.sessionId}:plan_1:3`
    },
    userId: "U2"
  });

  assert.deepEqual(inputs, []);
  assert.equal(
    slackClient.posts.some((post) => !post.thread_ts && post.text.includes("Plan review action was ignored because this Slack action is no longer current")),
    true
  );
  assert.equal(slackClient.updates.some((update) => update.ts === "1.9" && update.text.includes("Done. This plan review prompt is stale.")), true);
  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.body.includes("planning_review.stale_action") || message.body.includes("hero_plan_approve ignored")), true);
});

test("hero slack bridge accepts structured runtime side-channel updates for clean Slack delivery", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-side-channel-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  let response = "";
  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async (payload) => {
      response = payload.text;
    },
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  const progress = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Inspecting the repo and preparing a clean reply"
    }
  });
  const final = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Clean Slack-native answer."
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await pending;

  assert.match(response, /Queued `continue`/);
  assert.deepEqual(progress, { status: 200, body: { ok: true, accepted: true } });
  assert.deepEqual(final, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(slackClient.updates.some((update) => update.text.includes("Inspecting the repo and preparing a clean reply")), true);
  assert.equal(slackClient.updates.some((update) => update.text === "Clean Slack-native answer."), true);
});

test("hero slack bridge routes threaded channel replies to the active channel session", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-thread-routing-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return {
      ...system.sessionStatus(session.sessionId),
      lastInputText: input
    };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  await bridge.handleMessage({
    event: {
      channel: "C1",
      thread_ts: "9.9",
      ts: "9.10",
      text: "replying in the banner thread",
      user: "U1"
    },
    body: {
      event_id: "Ev-thread-routing"
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Threaded replies now reach Hero."
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(sentInputs.some((input) => input.includes("replying in the banner thread")), true);
  assert.equal(slackClient.updates.some((update) => update.text === "Threaded replies now reach Hero."), true);
});

test("hero slack bridge renders URL-backed final reply images inline on the newest reply", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-inline-images-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Screenshot attached.",
      images: [{ url: "https://example.com/shot.png", title: "Latest screenshot" }]
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 50));

  const imageUpdate = slackClient.updates.find((update) =>
    Array.isArray(update.blocks) && JSON.stringify(update.blocks).includes("\"image_url\":\"https://example.com/shot.png\"")
  );
  assert.ok(imageUpdate);
  assert.equal(imageUpdate?.text.includes("Screenshot attached."), true);
  assert.equal(slackClient.uploads.length, 0);
});

test("hero slack bridge uploads local final reply images under the newest reply", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-local-images-"));
  const imagePath = path.join(dir, "artifact.png");
  await fs.writeFile(imagePath, Buffer.from("png-bytes"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: " ",
      images: [{ path: imagePath, title: "Artifact" }]
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(slackClient.updates.some((update) => update.text.includes("_Image attached._")), true);
  assert.equal(slackClient.uploads.length, 1);
  assert.equal(slackClient.uploads[0]?.thread_ts, slackClient.posts[0]?.ts);
  assert.equal(slackClient.uploads[0]?.filename, "artifact.png");
  assert.equal(slackClient.uploads[0]?.title, "Artifact");
});

test("hero slack bridge uploads local final reply videos under the newest reply", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-local-videos-"));
  const videoPath = path.join(dir, "clip.mp4");
  await fs.writeFile(videoPath, Buffer.from("mp4-bytes"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: " ",
      videos: [{ path: videoPath, title: "Screen Recording" }]
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(slackClient.updates.some((update) => update.text.includes("_Video attached._")), true);
  assert.equal(slackClient.uploads.length, 1);
  assert.equal(slackClient.uploads[0]?.thread_ts, slackClient.posts[0]?.ts);
  assert.equal(slackClient.uploads[0]?.filename, "clip.mp4");
  assert.equal(slackClient.uploads[0]?.title, "Screen Recording");
});

test("hero slack bridge auto-attaches a local video path mentioned in final reply text", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-auto-video-path-"));
  const videoPath = path.join(dir, "fruit-revenge-arc-audit.mp4");
  await fs.writeFile(videoPath, Buffer.from("mp4-bytes"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: `I can’t attach a video file through this Slack bridge, but the finished video is here: \`${videoPath}\`.`
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(slackClient.updates.some((update) => update.text.includes("_Video attached._")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes(videoPath)), false);
  assert.equal(slackClient.updates.some((update) => /can.t attach a video file through this Slack bridge/i.test(update.text)), false);
  assert.equal(slackClient.uploads.length, 1);
  assert.equal(slackClient.uploads[0]?.filename, "fruit-revenge-arc-audit.mp4");
});

test("hero slack bridge auto-attaches a local video path mentioned in a recovered final reply", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-recovered-video-final-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    polling: {
      initialPollMs: 1,
      activePollMs: 1,
      idlePollsBeforeReply: 1,
      maxWaitMs: 50
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });
  await system.store.updateSession(session.sessionId, {
    slackReplyState: {
      turnId: "turn_recovered_video",
      replyNumber: 54,
      updateNumber: 2,
      actor: "U1",
      input: "send me",
      placeholderTs: "1.2",
      dispatched: true,
      structuredReplyDeadlineAt: null,
      status: "pending",
      sawStructuredEvent: false,
      finalReplyDelivered: false,
      finalReplyText: null,
      finalReplyImages: [],
      finalReplyVideos: [],
      lastProgressText: "sending video",
      lastProgressPostedAt: 1,
      progressHistory: ["1. sending video"],
      progressCount: 1
    }
  });

  const videoPath = path.join(dir, "fruit-revenge-arc-audit.mp4");
  await fs.writeFile(videoPath, "video-bytes", "utf8");

  const result = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: `I can’t attach the video directly here. The finished file is \`${videoPath}\`.`
    }
  });

  const deliveredTexts = [...slackClient.updates.map((update) => update.text), ...slackClient.posts.map((post) => post.text)];
  assert.deepEqual(result, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(deliveredTexts.some((text) => text.includes(videoPath)), false);
  assert.equal(deliveredTexts.some((text) => /can.t attach the video directly here/i.test(text)), false);
  assert.equal(slackClient.uploads.length, 1);
  assert.equal(slackClient.uploads[0]?.filename, "fruit-revenge-arc-audit.mp4");
});

test("hero slack bridge auto-attaches a local video path mentioned in an orphan final reply", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-orphan-video-final-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const videoPath = path.join(dir, "fruit-revenge-arc-audit.mp4");
  await fs.writeFile(videoPath, "video-bytes", "utf8");

  const result = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: `I can’t attach the video directly here. The finished file is \`${videoPath}\`.`
    }
  });

  const deliveredTexts = [...slackClient.updates.map((update) => update.text), ...slackClient.posts.map((post) => post.text)];
  assert.deepEqual(result, { status: 200, body: { ok: true, accepted: true, orphan: true } });
  assert.equal(deliveredTexts.some((text) => text.includes(videoPath)), false);
  assert.equal(deliveredTexts.some((text) => /can.t attach the video directly here/i.test(text)), false);
  assert.equal(slackClient.uploads.length, 1);
  assert.equal(slackClient.uploads[0]?.filename, "fruit-revenge-arc-audit.mp4");
});

test("hero slack bridge includes hosted final reply videos as Slack links", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-url-videos-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Hosted video attached.",
      videos: [{ url: "https://example.com/clip.mp4", title: "Preview Clip" }]
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 50));

  const videoUpdate = slackClient.updates.find((update) =>
    Array.isArray(update.blocks) && JSON.stringify(update.blocks).includes("https://example.com/clip.mp4")
  );
  assert.ok(videoUpdate);
  assert.equal(videoUpdate?.text.includes("Hosted video attached."), true);
  assert.equal(slackClient.uploads.length, 0);
});

test("hero slack bridge tolerates missing files:write when uploading local final reply images", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-local-images-missing-scope-"));
  const imagePath = path.join(dir, "artifact.png");
  await fs.writeFile(imagePath, Buffer.from("png-bytes"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  slackClient.files.uploadV2 = async () => {
    const error = new Error("An API error occurred: missing_scope") as Error & {
      code?: string;
      data?: { error?: string };
    };
    error.code = "slack_webapi_platform_error";
    error.data = { error: "missing_scope" };
    throw error;
  };
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: " ",
      images: [{ path: imagePath, title: "Artifact" }]
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(slackClient.updates.some((update) => update.text.includes("_Image attached._")), true);
  assert.equal(slackClient.uploads.length, 0);
});

test("hero slack bridge updates only the newest reply when multiple user messages are in flight", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-latest-only-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "first message",
      user: "U1"
    },
    body: {
      event_id: "Ev-latest-only-1"
    }
  });
  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.3",
      text: "second message",
      user: "U1"
    },
    body: {
      event_id: "Ev-latest-only-2"
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(slackClient.posts.length >= 2, true);
  const firstReplyTs = slackClient.posts[0]?.ts ?? "";
  const secondReplyTs = slackClient.posts[1]?.ts ?? "";

  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Inspecting the latest request"
    }
  });
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Latest reply delivered."
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.equal(
    slackClient.updates.some((update) => update.ts === secondReplyTs && update.text.includes("[Reply 2 | Update 2] _Codex progress (1):_")),
    true
  );
  assert.equal(slackClient.updates.some((update) => update.ts === secondReplyTs && update.text.includes("[Reply 2 | Update 3] Latest reply delivered.")), true);
  assert.equal(slackClient.updates.some((update) => update.ts === firstReplyTs && update.text.includes("Inspecting the latest request")), false);
  assert.equal(slackClient.updates.some((update) => update.ts === firstReplyTs && update.text === "Latest reply delivered."), false);
});

test("hero slack bridge restores the latest in-flight reply after a bridge restart", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-restart-recovery-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const polling = {
    initialPollMs: 5,
    activePollMs: 5,
    idlePollsBeforeReply: 1,
    maxWaitMs: 1_000
  };
  const firstBridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  await firstBridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "recover this reply",
      user: "U1"
    },
    body: {
      event_id: "Ev-restart-recovery-1"
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 25));

  const persisted = system.store.getSession(session.sessionId)?.slackReplyState;
  assert.equal(Boolean(persisted?.placeholderTs), true);

  const secondBridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling
  });
  const final = await secondBridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Recovered final reply."
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.deepEqual(final, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(slackClient.updates.some((update) => update.text.includes("[Reply 1 | Update 2] Recovered final reply.")), true);
  assert.equal(system.store.getSession(session.sessionId)?.slackReplyState, null);
});

test("hero slack bridge tells Slack when the tmux session crashed and a new setup is required", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-crash-notice-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  await system.store.updateSession(session.sessionId, {
    status: "degraded",
    lastError: "tmux session missing"
  });

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "are you still there?",
      user: "U1"
    },
    body: {
      event_id: "Ev-crash-notice-1"
    }
  });

  const crashNotice = slackClient.posts.at(-1)?.text ?? "";
  assert.match(crashNotice, /Hero lost the tmux runtime/i);
  assert.match(crashNotice, /fresh `\/hero` setup is required/i);
  assert.equal(system.store.getSession(session.sessionId)?.runtimeCrashNotifiedAt !== null, true);
  // After the failure handler runs, the session must be auto-closed so a follow-up
  // message in the same thread cannot keep accepting turns against a dead runtime.
  assert.equal(system.store.getSession(session.sessionId)?.status, "closed");

  const postsAfterClose = slackClient.posts.length;
  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.3",
      text: "still there?",
      user: "U1"
    },
    body: {
      event_id: "Ev-crash-notice-2"
    }
  });
  // findSession() filters out closed sessions, so the follow-up message must be
  // silently dropped — no second crash notice, no new posts of any kind.
  assert.equal(slackClient.posts.length, postsAfterClose);
});

test("hero slack bridge rate limits Slack progress updates from the side-channel", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-side-channel-rate-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const clock = new FakeClock();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    },
    now: () => clock.now(),
    slackPolicy: {
      progressUpdateMinIntervalMs: 20_000
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "First progress"
    }
  });
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Second progress too soon"
    }
  });
  clock.advance(20_000);
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Third progress after window"
    }
  });
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Final answer."
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 100));

  const progressUpdates = slackClient.updates.filter((update) => update.text.includes("_Codex progress"));
  assert.deepEqual(progressUpdates.map((update) => update.text), [
    "[Reply 1 | Update 2] _Codex progress (1):_\n1. First progress",
    "[Reply 1 | Update 3] _Codex progress (2):_\n1. First progress\n2. Third progress after window"
  ]);
  assert.equal(slackClient.updates.some((update) => update.text.includes("[Reply 1 | Update 4] Final answer.")), true);
});

test("hero slack bridge uses runtime-specific progress labels outside codex", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-operator-shell-progress-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    },
    slackPolicy: {
      progressUpdateMinIntervalMs: 0
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("operator-shell").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "operator-shell",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("operator-shell").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Checking the shell state"
    }
  });
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Shell update delivered."
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(
    slackClient.updates.some((update) => update.text.includes("[Reply 1 | Update 2] _Operator Shell progress (1):_\n1. Checking the shell state")),
    true
  );
  assert.equal(slackClient.updates.some((update) => update.text.includes("_Codex progress")), false);
  assert.equal(slackClient.updates.some((update) => update.text.includes("[Reply 1 | Update 3] Shell update delivered.")), true);
});

test("hero slack bridge truncates oversized side-channel progress updates safely", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-side-channel-progress-long-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: `Inspecting the repo. ${"x".repeat(5_000)}`
    }
  });
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Final answer."
    }
  });
  await pending;

  const progressUpdate = slackClient.updates.find((update) => update.text.includes("_Codex progress"));
  assert.ok(progressUpdate);
  assert.ok((progressUpdate?.text.length ?? 0) <= 3200);
  assert.match(progressUpdate?.text ?? "", /^\[Reply 1 \| Update 2\] _Codex progress \(1\):_\n1\. Inspecting the repo\./);
});

test("hero slack bridge drops the oldest whole progress entries to fit the Slack window", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-side-channel-progress-window-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    },
    slackPolicy: {
      progressUpdateMinIntervalMs: 0,
      progressMessageMaxChars: 90
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const text of [
    "Alpha progress entry",
    "Beta progress entry",
    "Gamma progress entry",
    "Delta progress entry"
  ]) {
    await bridge.handleRuntimeSlackEvent({
      sessionId: session.sessionId,
      token: session.slackSideChannelToken,
      payload: {
        kind: "progress",
        text
      }
    });
  }
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Final answer."
    }
  });
  await pending;

  const latestProgress = slackClient.updates.filter((update) => update.text.includes("_Codex progress")).at(-1);
  assert.ok(latestProgress);
  assert.ok((latestProgress?.text.length ?? 0) <= 90);
  assert.match(latestProgress?.text ?? "", /\[Reply 1 \| Update 5\] _Codex progress \((\d+)\/4 shown\):_/);
  assert.equal((latestProgress?.text ?? "").includes("1. Alpha progress entry"), false);
  assert.equal((latestProgress?.text ?? "").includes("2. Beta progress entry"), false);
  assert.equal((latestProgress?.text ?? "").includes("3. Gamma progress entry"), false);
  assert.equal((latestProgress?.text ?? "").includes("4. Delta progress entry"), true);
});

test("hero slack bridge summarizes noisy transcript-style replies instead of dumping them into Slack", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-noisy-summary-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const noisyReply = [
    "website.test.ts",
    "• I’ve patched the Slack reply path. Running focused tests now, then I’ll restart the live server.",
    "",
    "might change at any time",
    "test/slackBridge.test.ts --test-name-pattern \"side-channel|boilerplate|clean Slack delivery\"",
    "",
    "• Restarting the live tmux-slack-hero server now so the waiting-input UI and reply-format fix are both actually deployed.",
    "",
    "• No, it wasn’t restarted before. It is now.",
    "",
    "I also fixed the reply path in tmux-slack-hero/src/slackBridge.ts.",
    "Verified with: node --import tsx --test tmux-slack-hero/test/website.test.ts",
    "If the site is already running, restart the tmux-slack-hero server.",
    "1 background terminal running · /ps to view · /stop to close",
    "gpt-5.4 default · 58% left · ~/code/example-repo"
  ].join("\n");

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => noisyReply;

  await bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  assert.equal(slackClient.updates.length > 0, true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Verified with:")), false);
  assert.equal(slackClient.updates.some((update) => update.text.includes("background terminal running")), false);
  assert.equal(slackClient.updates.some((update) => update.text.includes("gpt-5.4 default")), false);
});

test("hero slack bridge strips boilerplate verification and restart footers from final replies", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-side-channel-trim-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async (_sessionId, input) => ({
    ...system.sessionStatus(session.sessionId),
    lastInputText: input
  })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleCommand({
    command: {
      text: "continue",
      channel_id: "C1",
      team_id: "T1",
      user_id: "U1"
    },
    respond: async () => undefined,
    client: slackClient
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: [
        "The prompt is now visible in the website UI.",
        "",
        "Verified with: node --import tsx --test tmux-slack-hero/test/website.test.ts",
        "If the site is already running, restart the tmux-slack-hero server."
      ].join("\n")
    }
  });
  await pending;

  assert.equal(slackClient.updates.some((update) => update.text.includes("The prompt is now visible in the website UI.")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Verified with:")), false);
  assert.equal(slackClient.updates.some((update) => update.text.includes("restart the tmux-slack-hero server")), false);
});

test("hero slack bridge requires a structured Codex reply and posts an ask-for-reply button when none arrives", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-no-reply-button-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 1,
      activePollMs: 1,
      idlePollsBeforeReply: 1,
      maxWaitMs: 200
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session, lastInputText: "status?" })) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "noisy transcript",
          normalizedText: [
            "› status?",
            "",
            "• Ran npm test",
            "└ all green",
            "",
            "  Final reply example:",
            "  curl -sS -X POST \"$HERO_SLACK_SIDE_CHANNEL_URL\" ..."
          ].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "status?",
      user: "U1"
    },
    body: {
      event_id: "Ev-no-reply-button"
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(slackClient.updates.some((update) => update.text.includes("Execution finished with no reply from codex.")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("HERO_SLACK_SIDE_CHANNEL_URL")), false);
  assert.equal(
    slackClient.updates.some((update) =>
      JSON.stringify(update.blocks ?? []).includes("\"action_id\":\"hero_request_reply\"")
    ),
    true
  );
});

test("hero slack bridge uses runtime-specific waiting copy outside codex", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-operator-shell-waiting-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 1,
      activePollMs: 1,
      idlePollsBeforeReply: 1,
      maxWaitMs: 50
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("operator-shell").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "operator-shell",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const runtime = system.runtimeRegistry.get("operator-shell");
  runtime.detectPendingInteraction = (async () => ({
    kind: "approval",
    interactionId: "approve_1",
    fingerprint: "approve_1",
    title: "Operator Shell is requesting approval",
    detail: "Approve the proposed command.",
    command: "touch hero.txt",
    requestedAt: new Date().toISOString(),
    approvalInput: "approve",
    denyInput: "deny"
  })) as typeof runtime.detectPendingInteraction;
  runtime.renderSlackReply = (async () => "") as typeof runtime.renderSlackReply;

  system.sendInput = (async () => ({ ...session, lastInputText: "please continue" })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "please continue",
      user: "U1"
    },
    body: {
      event_id: "Ev-operator-shell-waiting"
    }
  });

  assert.equal(slackClient.updates.some((update) => update.text.includes("Operator Shell is waiting for your input.")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Codex is waiting for your input.")), false);
  assert.equal(system.sessionStatus(session.sessionId).pendingInteraction?.kind, "approval");
});

test("hero slack bridge uses runtime-specific queued-input copy outside codex", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-operator-shell-no-reply-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 1,
      activePollMs: 1,
      idlePollsBeforeReply: 1,
      maxWaitMs: 50
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("operator-shell").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "operator-shell",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const runtime = system.runtimeRegistry.get("operator-shell");
  runtime.detectPendingInteraction = (async () => null) as typeof runtime.detectPendingInteraction;
  runtime.renderSlackReply = (async () => "") as typeof runtime.renderSlackReply;

  system.sendInput = (async () => ({ ...session, lastInputText: "status?" })) as typeof system.sendInput;
  let captureCount = 0;
  system.captureTranscript = (async () => {
    captureCount += 1;
    if (captureCount === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "operator shell transcript",
          normalizedText: ["$ ls", "README.md"].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "status?",
      user: "U1"
    },
    body: {
      event_id: "Ev-operator-shell-no-reply"
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 80));
  const deliveredTexts = [...slackClient.updates.map((update) => update.text), ...slackClient.posts.map((post) => post.text)];
  assert.equal(deliveredTexts.some((text) => text.includes("Input queued for operator-shell")), true);
  assert.equal(deliveredTexts.some((text) => text.includes("Input queued for codex")), false);
});

test("hero slack bridge recovers late side-channel progress and final replies after a no-reply prompt", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-late-side-channel-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 1,
      activePollMs: 1,
      idlePollsBeforeReply: 1,
      maxWaitMs: 50
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session, lastInputText: "status?" })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "status?",
      user: "U1"
    },
    body: {
      event_id: "Ev-late-side-channel"
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 80));

  const pendingReplyState = system.store.getSession(session.sessionId)?.slackReplyState;
  assert.equal(Boolean(pendingReplyState?.placeholderTs), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Execution finished with no reply from codex.")), true);

  const progress = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Still working through the screenshot flow."
    }
  });
  const final = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "The update is ready now."
    }
  });

  assert.deepEqual(progress, { status: 200, body: { ok: true, accepted: true } });
  assert.deepEqual(final, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(slackClient.updates.some((update) => update.text.includes("Still working through the screenshot flow.")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("The update is ready now.")), true);
  assert.equal(system.store.getSession(session.sessionId)?.slackReplyState, null);
});

test("hero slack bridge keeps a codex turn open briefly so side-channel replies are not orphaned", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-side-channel-grace-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 1,
      activePollMs: 1,
      idlePollsBeforeReply: 1,
      maxWaitMs: 200,
      codexStructuredReplyGraceMs: 50
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...system.sessionStatus(session.sessionId), lastInputText: "status?" })) as typeof system.sendInput;
  system.captureTranscript = (async () => [
    {
      ts: new Date().toISOString(),
      sessionId: session.sessionId,
      rawText: "working transcript",
      normalizedText: ["› status?", "", "• Inspecting the runtime before replying."].join("\n"),
      nextCursorPaneLine: 1
    }
  ]) as typeof system.captureTranscript;

  const handleMessagePromise = bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "status?",
      user: "U1"
    },
    body: {
      event_id: "Ev-side-channel-grace"
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 10));

  const progress = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Still auditing the worker state."
    }
  });
  const final = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "The worker state is attached to this turn now."
    }
  });

  await handleMessagePromise;

  assert.deepEqual(progress, { status: 200, body: { ok: true, accepted: true } });
  assert.deepEqual(final, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(slackClient.updates.some((update) => update.text.includes("Still auditing the worker state.")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("The worker state is attached to this turn now.")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Execution finished with no reply from codex.")), false);
  const messages = system.auditDb.listMessages(session.sessionId);
  assert.equal(messages.some((message) => message.metadataJson?.includes("runtime.side_channel.ignored")), false);
  assert.equal(messages.some((message) => message.metadataJson?.includes("runtime.side_channel.orphan_final")), false);
});

test("hero slack bridge auto-answers codex placeholder prompts that appear immediately after a final side-channel event", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-post-final-placeholder-"));
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Hero Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "hero@example.com"], { cwd: dir });
  const changedTestFile = path.join(dir, "worker.test.ts");
  await fs.writeFile(changedTestFile, "export const ready = true;\n", "utf8");
  execFileSync("git", ["add", "worker.test.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  await fs.writeFile(changedTestFile, "export const ready = false;\n", "utf8");

  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const timers = new FakeTimers();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    timers,
    polling: {
      initialPollMs: 1,
      activePollMs: 1,
      idlePollsBeforeReply: 1,
      maxWaitMs: 300,
      codexStructuredReplyGraceMs: 50
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return {
      ...system.sessionStatus(session.sessionId),
      lastInputText: input
    };
  }) as typeof system.sendInput;

  let captureCall = 0;
  system.captureTranscript = (async () => {
    captureCall += 1;
    if (captureCall === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "working transcript",
          normalizedText: ["› status?", "", "• Auditing the current diff before replying."].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    if (captureCall === 2) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "placeholder transcript",
          normalizedText: ["› status?", "", "› Write tests for @filename"].join("\n"),
          nextCursorPaneLine: 2
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;
  system.runtimeRegistry.get("codex").renderSlackReply = async () => "";

  const pending = bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "status?",
      user: "U1"
    },
    body: {
      event_id: "Ev-post-final-placeholder"
    }
  });

  for (let attempt = 0; attempt < 20 && captureCall < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const firstFinal = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Final before the placeholder prompt."
    }
  });

  await pending;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await timers.runNext();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(firstFinal, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(sentInputs.some((input) => /User request:\nstatus\?$/.test(input)), true);
  assert.equal(sentInputs.includes("worker.test.ts"), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Final before the placeholder prompt.")), true);
  assert.equal(system.auditDb.listMessages(session.sessionId).some((message) => message.metadataJson?.includes("runtime.codex.placeholder_auto_answer")), true);
});

test("hero slack bridge can ask Codex to send a missing reply through the side-channel", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-request-reply-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return {
      ...system.sessionStatus(session.sessionId),
      lastInputText: input
    };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;

  const pending = bridge.handleBlockAction({
    action: {
      action_id: "hero_request_reply",
      value: `${session.sessionId}:U1`
    },
    userId: "U1"
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Here is the missing Slack reply."
    }
  });
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(sentInputs.some((input) => input.includes("previous execution finished without sending a Slack reply")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Here is the missing Slack reply.")), true);
});

test("hero slack bridge automatically queues one missing-reply recovery prompt after a codex no-reply turn", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-auto-request-reply-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  const sentInputs: string[] = [];
  system.sendInput = (async (_sessionId, input) => {
    sentInputs.push(input);
    return {
      ...system.sessionStatus(session.sessionId),
      lastInputText: input
    };
  }) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "keep going",
      user: "U1"
    },
    body: {
      event_id: "Ev-auto-request-reply"
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 90));

  assert.equal(sentInputs.length, 2);
  assert.match(sentInputs[0] ?? "", /User request:\nkeep going$/);
  assert.match(sentInputs[1] ?? "", /previous execution finished without sending a Slack reply/i);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Execution finished with no reply from codex.")), true);
});

test("hero slack bridge website session input creates an active run for side-channel updates", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-website-session-input-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 5,
      activePollMs: 5,
      idlePollsBeforeReply: 1,
      maxWaitMs: 500
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...system.sessionStatus(session.sessionId), lastInputText: "status?" })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;

  await bridge.handleSessionInput({
    sessionId: session.sessionId,
    actor: "website",
    input: "status?"
  });
  await new Promise((resolve) => setTimeout(resolve, 80));

  const pendingReplyState = system.store.getSession(session.sessionId)?.slackReplyState;
  assert.equal(Boolean(pendingReplyState?.placeholderTs), true);

  const progress = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Still working through the website input flow."
    }
  });
  const final = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "The website-triggered update is ready now."
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.deepEqual(progress, { status: 200, body: { ok: true, accepted: true } });
  assert.deepEqual(final, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(slackClient.updates.some((update) => update.text.includes("Still working through the website input flow.")), true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("The website-triggered update is ready now.")), true);
  assert.equal(system.store.getSession(session.sessionId)?.slackReplyState, null);
});

test("hero slack bridge falls back to a fresh channel post when side-channel progress hits invalid_thread_ts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-progress-thread-fallback-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const originalUpdate = slackClient.chat.update;
  let firstUpdate = true;
  slackClient.chat.update = async (args) => {
    if (firstUpdate) {
      firstUpdate = false;
      const failure = new Error("Slack error: invalid_thread_ts") as Error & { data?: { error: string } };
      failure.data = { error: "invalid_thread_ts" };
      throw failure;
    }
    return originalUpdate(args);
  };

  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"]),
    polling: {
      initialPollMs: 1,
      activePollMs: 1,
      idlePollsBeforeReply: 1,
      maxWaitMs: 50
    }
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1774845241547.000001",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session, lastInputText: "status?" })) as typeof system.sendInput;
  system.captureTranscript = (async () => []) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "status?",
      user: "U1"
    },
    body: {
      event_id: "Ev-progress-fallback"
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 80));

  const progress = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "progress",
      text: "Still syncing the board."
    }
  });
  const final = await bridge.handleRuntimeSlackEvent({
    sessionId: session.sessionId,
    token: session.slackSideChannelToken,
    payload: {
      kind: "final",
      text: "Board sync is done."
    }
  });

  assert.deepEqual(progress, { status: 200, body: { ok: true, accepted: true } });
  assert.deepEqual(final, { status: 200, body: { ok: true, accepted: true } });
  assert.equal(slackClient.posts.filter((post) => !post.thread_ts).length >= 2, true);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Board sync is done.")), true);
  assert.equal(system.store.getSession(session.sessionId)?.slackReplyState, null);
});

test("hero slack bridge does not dump raw protocol transcript into Slack when Codex reply extraction fails", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-bridge-protocol-leak-"));
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(dir));
  await system.init();

  const slackClient = new FakeSlackClient();
  const bridge = createHeroSlackBridge({
    system,
    slackClient,
    adminUserIds: new Set(["*"])
  });

  await system.store.registerChannel("T1", "C1", "U1");
  system.runtimeRegistry.get("codex").start = async () => undefined;
  const session = await system.createSession({
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    runtime: "codex",
    cwd: dir,
    sandboxProfile: "operator",
    ownerUserId: "U1"
  });

  system.sendInput = (async () => ({ ...session, lastInputText: "why was Slack reply unreadable?" })) as typeof system.sendInput;
  let calls = 0;
  system.captureTranscript = (async () => {
    calls += 1;
    if (calls === 1) {
      return [
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          rawText: "protocol leak transcript",
          normalizedText: [
            "  Final reply example:",
            "  curl -sS -X POST \"$HERO_SLACK_SIDE_CHANNEL_URL\" ...",
            "  Rules:",
            "  - Send short progress updates while working.",
            "  - Send one clean final Slack-ready reply when done.",
            "",
            "› System directive for this managed Slack session.",
            "  Slack is the clean chat surface.",
            "  Do not rely on terminal output for Slack replies."
          ].join("\n"),
          nextCursorPaneLine: 1
        }
      ];
    }
    return [];
  }) as typeof system.captureTranscript;

  await bridge.handleMessage({
    event: {
      channel: "C1",
      ts: "1.2",
      text: "why was Slack reply unreadable?",
      user: "U1"
    },
    body: {
      event_id: "Ev-protocol-leak"
    }
  });

  assert.equal(slackClient.updates.some((update) => update.text.includes("System directive for this managed Slack session.")), false);
  assert.equal(slackClient.updates.some((update) => update.text.includes("HERO_SLACK_SIDE_CHANNEL_URL")), false);
  assert.equal(slackClient.updates.some((update) => update.text.includes("Execution finished with no reply from codex.")), true);
});
