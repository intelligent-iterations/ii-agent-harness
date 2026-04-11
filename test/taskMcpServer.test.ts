import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { parseManagedPlanningArtifactMarkdown } from "../src/taskCanvasSync.js";

type TaskMcpTestHandleMessage = (
  message: { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> },
  overrides?: Record<string, unknown>
) => Promise<unknown>;

const taskMcpModule = await import("../src/taskMcpServer.js");
const handleMessage = (taskMcpModule as unknown as { __testOnlyHandleMessage?: TaskMcpTestHandleMessage }).__testOnlyHandleMessage;

if (!handleMessage) {
  throw new Error("taskMcpServer test hooks are unavailable");
}

const dispatchTaskMcpMessage: TaskMcpTestHandleMessage = handleMessage;

async function exchangeWithLineDelimitedTransport(messages: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const serverPath = fileURLToPath(new URL("../src/taskMcpServer.ts", import.meta.url));
  const loaderPath = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
  const expectedResponses = messages.filter((message) => message.id != null).length;

  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", loaderPath, serverPath], {
      env: {
        ...process.env,
        HERO_TASK_HOME_LABEL: "Hero Tasks",
        HERO_TASK_HOME_KIND: "canvas",
        HERO_TASK_HOME_AUTO_CREATE: "1"
      },
      stdio: ["pipe", "pipe", "pipe"]
    });

    const responses: Array<Record<string, unknown>> = [];
    let stderr = "";
    let settled = false;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const timeout = setTimeout(() => {
      cleanup();
      child.kill("SIGTERM");
      reject(new Error(`Timed out waiting for line-delimited MCP response. stderr=${stderr}`));
    }, 2_000);

    const cleanup = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      rl.close();
    };

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("exit", (code, signal) => {
      if (settled) {
        return;
      }
      cleanup();
      reject(new Error(`Task MCP server exited before responding. code=${code} signal=${signal} stderr=${stderr}`));
    });
    rl.on("line", (line) => {
      if (!line.trim()) {
        return;
      }
      responses.push(JSON.parse(line) as Record<string, unknown>);
      if (responses.length >= expectedResponses) {
        cleanup();
        child.kill("SIGTERM");
        resolve(responses);
      }
    });

    for (const message of messages) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }
  });
}

class FakeCanvasClient {
  public markdownByCanvasId = new Map<string, string>();

  async apiCall(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method === "files.info") {
      const canvasId = String(options?.file ?? "");
      const markdown = this.markdownByCanvasId.get(canvasId);
      if (markdown == null) {
        const failure = new Error("Slack error: file_not_found") as Error & { data?: { error: string } };
        failure.data = { error: "file_not_found" };
        throw failure;
      }
      return {
        ok: true,
        file: {
          id: canvasId,
          url_private_download: `data:text/plain;charset=utf-8,${encodeURIComponent(markdown)}`
        }
      };
    }
    if (method === "canvases.edit") {
      const canvasId = String(options?.canvas_id ?? "");
      const change = Array.isArray(options?.changes) ? (options?.changes[0] as Record<string, unknown>) : undefined;
      const content = change?.document_content as { markdown?: unknown } | undefined;
      this.markdownByCanvasId.set(canvasId, typeof content?.markdown === "string" ? content.markdown : "");
      return { ok: true };
    }
    throw new Error(`Unexpected method: ${method}`);
  }
}

async function callTool(args: {
  name: string;
  arguments?: Record<string, unknown>;
  canvasMarkdown?: string;
  canvasId?: string;
}): Promise<{ result?: Record<string, unknown>; error?: { message?: string }; canvasMarkdown?: string }> {
  const canvasId = args.canvasId ?? "F_PLAN";
  const client = new FakeCanvasClient();
  client.markdownByCanvasId.set(canvasId, args.canvasMarkdown ?? "# Hero Tasks\n\nFreeform note.\n");

  const previousEnv = {
    HERO_TASK_HOME_LABEL: process.env.HERO_TASK_HOME_LABEL,
    HERO_TASK_HOME_KIND: process.env.HERO_TASK_HOME_KIND,
    HERO_TASK_HOME_AUTO_CREATE: process.env.HERO_TASK_HOME_AUTO_CREATE,
    HERO_TASK_SLACK_CANVAS_ID: process.env.HERO_TASK_SLACK_CANVAS_ID,
    HERO_SLACK_BOT_TOKEN: process.env.HERO_SLACK_BOT_TOKEN
  };

  process.env.HERO_TASK_HOME_LABEL = "Hero Tasks";
  process.env.HERO_TASK_HOME_KIND = "canvas";
  process.env.HERO_TASK_HOME_AUTO_CREATE = "1";
  process.env.HERO_TASK_SLACK_CANVAS_ID = canvasId;
  process.env.HERO_SLACK_BOT_TOKEN = "xoxb-test";

  let response: { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } };
  try {
    response = (await dispatchTaskMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: args.name,
          arguments: args.arguments ?? {}
        }
      },
      {
        readBoundSlackCanvasImpl: async (payload: { label: string }) => {
          const markdown = client.markdownByCanvasId.get(canvasId) ?? "# Hero Tasks\n";
          const { parseSlackCanvasDocument, slackCanvasPlainText } = await import("../src/taskCanvasSync.js");
          return {
            canvasId,
            label: payload.label,
            markdown,
            plainText: slackCanvasPlainText(markdown),
            parsed: parseSlackCanvasDocument(markdown, payload.label),
            sync: { attempted: true, ok: true, error: null }
          };
        },
        replaceBoundSlackCanvasMarkdownImpl: async (payload: { markdown: string }) => {
          client.markdownByCanvasId.set(canvasId, payload.markdown);
          return { attempted: true, ok: true, error: null };
        }
      }
    )) as { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } };
  } catch (error) {
    response = { error: { message: (error as Error).message } };
  }

  process.env.HERO_TASK_HOME_LABEL = previousEnv.HERO_TASK_HOME_LABEL;
  process.env.HERO_TASK_HOME_KIND = previousEnv.HERO_TASK_HOME_KIND;
  process.env.HERO_TASK_HOME_AUTO_CREATE = previousEnv.HERO_TASK_HOME_AUTO_CREATE;
  process.env.HERO_TASK_SLACK_CANVAS_ID = previousEnv.HERO_TASK_SLACK_CANVAS_ID;
  process.env.HERO_SLACK_BOT_TOKEN = previousEnv.HERO_SLACK_BOT_TOKEN;

  if (response.error) {
    return { error: response.error, canvasMarkdown: client.markdownByCanvasId.get(canvasId) };
  }
  const text = String((response as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? response.result?.content?.[0]?.text ?? "{}");
  return {
    result: JSON.parse(text),
    canvasMarkdown: client.markdownByCanvasId.get(canvasId)
  };
}

test("hero_get_planning_artifact returns null artifact when absent", async () => {
  const call = await callTool({
    name: "hero_get_planning_artifact",
    canvasMarkdown: "# Hero Tasks\n\nFreeform note.\n"
  });

  assert.equal(call.error, undefined);
  assert.equal(call.result!.canvasId, "F_PLAN");
  assert.equal(call.result!.artifactId, null);
  assert.equal(call.result!.status, null);
  assert.equal(call.result!.fingerprint, null);
});

test("hero_upsert_planning_artifact writes a managed artifact draft", async () => {
  const call = await callTool({
    name: "hero_upsert_planning_artifact",
    arguments: {
      artifactId: "plan_1",
      revision: 2,
      status: "draft",
      title: "Plan mode flow",
      summary: "Write and review plans through MCP.",
      requestedBy: "U1",
      requestedAt: "2026-04-03T00:00:00.000Z"
    }
  });

  assert.equal(call.error, undefined);
  assert.equal(call.result!.artifactId, "plan_1");
  assert.equal(call.result!.revision, 2);
  assert.equal(call.result!.status, "draft");
  assert.equal((call.result!.summary as { title?: string })?.title, "Plan mode flow");
  assert.match(String(call.result!.fingerprint ?? ""), /plan_1/);
  assert.equal(parseManagedPlanningArtifactMarkdown(call.canvasMarkdown ?? "").artifact?.artifactId, "plan_1");
});

test("hero_request_planning_review marks the artifact in review", async () => {
  const markdown = [
    "# Hero Tasks",
    "",
    "<!-- hero-plan-block:start -->",
    "## Plan Review",
    "Artifact ID: plan_1",
    "Revision: 3",
    "Status: draft",
    "Title: Plan mode flow",
    "Summary: Write and review plans through MCP.",
    "Requested By: None",
    "Requested At: None",
    "Reviewer: None",
    "Reviewed At: None",
    "Last Action: None",
    "<!-- hero-plan-block:end -->",
    ""
  ].join("\n");

  const call = await callTool({
    name: "hero_request_planning_review",
    canvasMarkdown: markdown,
    arguments: {
      artifactId: "plan_1",
      revision: 3,
      requestedBy: "U1",
      requestedAt: "2026-04-03T00:00:00.000Z"
    }
  });

  assert.equal(call.error, undefined);
  assert.equal(call.result!.status, "in_review");
  assert.equal((call.result!.summary as { requestedBy?: string })?.requestedBy, "U1");
  assert.equal((call.result!.summary as { lastAction?: string })?.lastAction, "requested_review");
});

test("hero_record_planning_review_decision rejects stale revisions", async () => {
  const markdown = [
    "# Hero Tasks",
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

  const call = await callTool({
    name: "hero_record_planning_review_decision",
    canvasMarkdown: markdown,
    arguments: {
      artifactId: "plan_1",
      revision: 3,
      decision: "approved",
      reviewerId: "U2",
      reviewedAt: "2026-04-03T00:05:00.000Z"
    }
  });

  assert.match(String(call.error?.message ?? ""), /Stale planning review revision/);
});

test("hero_prepare_planning_continuation builds an MCP-first continuation prompt", async () => {
  const markdown = [
    "# Hero Tasks",
    "",
    "<!-- hero-plan-block:start -->",
    "## Plan Review",
    "Artifact ID: plan_1",
    "Revision: 4",
    "Status: approved",
    "Title: Plan mode flow",
    "Summary: Write and review plans through MCP.",
    "Requested By: U1",
    "Requested At: 2026-04-03T00:00:00.000Z",
    "Reviewer: U2",
    "Reviewed At: 2026-04-03T00:05:00.000Z",
    "Last Action: approved",
    "<!-- hero-plan-block:end -->",
    ""
  ].join("\n");

  const call = await callTool({
    name: "hero_prepare_planning_continuation",
    canvasMarkdown: markdown,
    arguments: {
      decision: "approved"
    }
  });

  assert.equal(call.error, undefined);
  assert.equal(call.result!.artifactId, "plan_1");
  assert.match(String(call.result!.continuationPrompt ?? ""), /Re-read the current planning artifact through the mounted hero-task MCP server/i);
  assert.match(String(call.result!.continuationPrompt ?? ""), /Use hero_get_planning_artifact/i);
  assert.match(String(call.result!.continuationPrompt ?? ""), /Latest review decision: approved/i);
});

test("task MCP server accepts line-delimited JSON-RPC requests from Codex", async () => {
  const [initialize, toolList] = await exchangeWithLineDelimitedTransport([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex-mcp-client", version: "0.118.0" }
      }
    },
    {
      jsonrpc: "2.0",
      method: "notifications/initialized"
    },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list"
    }
  ]);

  const initializeResult = initialize.result as { serverInfo?: { name?: string }; protocolVersion?: string } | undefined;
  const toolListResult = toolList.result as { tools?: Array<{ name?: string }> } | undefined;

  assert.equal(initializeResult?.serverInfo?.name, "hero-task");
  assert.equal(initializeResult?.protocolVersion, "2025-06-18");
  assert.equal(Array.isArray(toolListResult?.tools), true);
  assert.equal(toolListResult?.tools?.some((tool) => tool.name === "hero_read_task_home"), true);
});
