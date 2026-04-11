import assert from "node:assert/strict";
import test from "node:test";

import {
  appendBoundSlackCanvasMarkdown,
  defaultTaskHomeMarkdown,
  parseManagedPlanningArtifactMarkdown,
  parseSlackCanvasDocument,
  readBoundSlackCanvas,
  replaceBoundSlackCanvasMarkdown,
  replaceManagedPlanningArtifactMarkdown,
  slackCanvasPlainText,
  type SlackCanvasSyncClient
} from "../src/taskCanvasSync.js";
import { parseTaskHomeMarkdown, renderTaskHomeMarkdown } from "../src/taskHome.js";

class FakeSlackCanvasSyncClient implements SlackCanvasSyncClient {
  public apiCalls: Array<{ method: string; options?: Record<string, unknown> }> = [];

  constructor(
    private readonly markdownByCanvasId = new Map<string, string>(),
    private readonly errorsByMethod = new Map<string, string>()
  ) {}

  async apiCall(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.apiCalls.push({ method, options });
    const forcedError = this.errorsByMethod.get(method);
    if (forcedError) {
      const failure = new Error(`Slack error: ${forcedError}`) as Error & { data?: { error: string } };
      failure.data = { error: forcedError };
      throw failure;
    }
    if (method === "files.info") {
      const canvasId = String(options?.file ?? "");
      const markdown = this.markdownByCanvasId.get(canvasId);
      if (markdown == null) {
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
    if (method === "canvases.edit") {
      const canvasId = String(options?.canvas_id ?? "");
      const change = Array.isArray(options?.changes) ? options.changes[0] as Record<string, unknown> : undefined;
      const documentContent = change?.document_content as Record<string, unknown> | undefined;
      const markdown = typeof documentContent?.markdown === "string" ? documentContent.markdown : "";
      this.markdownByCanvasId.set(canvasId, markdown);
      return { ok: true };
    }
    throw new Error(`Unexpected method: ${method}`);
  }
}

test("readBoundSlackCanvas returns the live Slack markdown without local task-home files", async () => {
  const client = new FakeSlackCanvasSyncClient(
    new Map([
      [
        "F_SYNC",
        [
          "# Launch Tasks",
          "",
          "Owner notes",
          "",
          "- ship the fixes",
          ""
        ].join("\n")
      ]
    ])
  );

  const result = await readBoundSlackCanvas({
    label: "Launch Tasks",
    env: {
      HERO_TASK_SLACK_CANVAS_ID: "F_SYNC",
      HERO_SLACK_BOT_TOKEN: "xoxb-test"
    } as NodeJS.ProcessEnv,
    client
  });

  assert.equal(result.canvasId, "F_SYNC");
  assert.match(result.markdown, /Owner notes/);
  assert.match(result.plainText, /Owner notes/);
  assert.equal(result.sync.ok, true);
});

test("defaultTaskHomeMarkdown returns the managed empty task board template", () => {
  const markdown = defaultTaskHomeMarkdown("Hero Tasks", "2026-04-02T00:00:00.000Z");

  assert.equal(
    markdown,
    [
      "# Hero Tasks",
      "",
      "_Managed by tmux-slack-hero task home MCP server._",
      "",
      "Updated: 2026-04-02T00:00:00.000Z",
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
  );
});

test("replaceBoundSlackCanvasMarkdown rewrites the live Slack canvas only when explicitly asked", async () => {
  const client = new FakeSlackCanvasSyncClient(new Map([["F_SYNC", defaultTaskHomeMarkdown("Hero Tasks")]]));

  const sync = await replaceBoundSlackCanvasMarkdown({
    markdown: "# Hero Tasks\n\nFreeform notes only.\n",
    env: {
      HERO_TASK_SLACK_CANVAS_ID: "F_SYNC",
      HERO_SLACK_BOT_TOKEN: "xoxb-test"
    } as NodeJS.ProcessEnv,
    client
  });

  assert.deepEqual(sync, {
    attempted: true,
    ok: true,
    error: null
  });
  const editCall = client.apiCalls.find((call) => call.method === "canvases.edit");
  assert.ok(editCall);
  const markdown = ((editCall?.options?.changes as Array<Record<string, unknown>>)[0]?.document_content as Record<string, unknown>)?.markdown;
  assert.equal(markdown, "# Hero Tasks\n\nFreeform notes only.\n");
});

test("appendBoundSlackCanvasMarkdown preserves existing freeform content and appends new text", async () => {
  const client = new FakeSlackCanvasSyncClient(new Map([["F_SYNC", "# Hero Tasks\n\nInitial note.\n"]]));

  const sync = await appendBoundSlackCanvasMarkdown({
    label: "Hero Tasks",
    markdown: "Follow-up note.",
    env: {
      HERO_TASK_SLACK_CANVAS_ID: "F_SYNC",
      HERO_SLACK_BOT_TOKEN: "xoxb-test"
    } as NodeJS.ProcessEnv,
    client
  });

  assert.equal(sync.ok, true);
  const result = await readBoundSlackCanvas({
    label: "Hero Tasks",
    env: {
      HERO_TASK_SLACK_CANVAS_ID: "F_SYNC",
      HERO_SLACK_BOT_TOKEN: "xoxb-test"
    } as NodeJS.ProcessEnv,
    client
  });
  assert.equal(result.markdown, "# Hero Tasks\n\nInitial note.\n\nFollow-up note.\n");
});

test("parseSlackCanvasDocument extracts task sections from Slack canvas HTML", () => {
  const html = [
    "<h1>Hero Tasks</h1>",
    "<h2>Active</h2>",
    "<div><ul><li><span>[task-1] Await the next user request</span></li></ul></div>",
    "<h2>Queued</h2>",
    "<div><ul><li><span>Audit image delivery into Slack</span></li></ul></div>",
    "<h2>Blocked</h2>",
    "<div><ul><li><span>None</span></li></ul></div>",
    "<h2>Completed</h2>",
    "<div><ul><li><span>None</span></li></ul></div>"
  ].join("");

  const parsed = parseSlackCanvasDocument(html, "Hero Tasks");

  assert.equal(parsed.label, "Hero Tasks");
  assert.equal(parsed.tasks.length, 2);
  assert.deepEqual(
    parsed.tasks.map((task) => ({ title: task.title, status: task.status })),
    [
      { title: "Await the next user request", status: "active" },
      { title: "Audit image delivery into Slack", status: "queued" }
    ]
  );
});

test("parseSlackCanvasDocument preserves task detail separately from the title in Slack canvas HTML", () => {
  const html = [
    "<h1>Hero Tasks</h1>",
    "<h2>Active</h2>",
    [
      "<div><ul><li>",
      "<span>[task-1] Fix the Slack canvas parser</span>",
      "<div>Preserve task titles separately.</div>",
      "<div>Add a regression test for repeated syncs.</div>",
      "</li></ul></div>"
    ].join(""),
    "<h2>Queued</h2>",
    "<div><ul><li><span>None</span></li></ul></div>",
    "<h2>Blocked</h2>",
    "<div><ul><li><span>None</span></li></ul></div>",
    "<h2>Completed</h2>",
    "<div><ul><li><span>None</span></li></ul></div>"
  ].join("");

  const parsed = parseSlackCanvasDocument(html, "Hero Tasks");

  assert.deepEqual(parsed.tasks.map((task) => ({ title: task.title, detail: task.detail, status: task.status })), [
    {
      title: "Fix the Slack canvas parser",
      detail: "Preserve task titles separately.\nAdd a regression test for repeated syncs.",
      status: "active"
    }
  ]);
});

test("slackCanvasPlainText preserves freeform Slack canvas headings and bullets", () => {
  const html = [
    "<h1>Launch Tasks</h1>",
    "<h1>- Run the app</h1>",
    "<div><ul><li><span>Run Integration tests</span></li></ul></div>"
  ].join("");

  const plainText = slackCanvasPlainText(html);

  assert.match(plainText, /^# Launch Tasks/m);
  assert.match(plainText, /^- Run the app$/m);
  assert.match(plainText, /^- Run Integration tests$/m);
});

test("readBoundSlackCanvas parses Slack canvas HTML task lists into task state", async () => {
  const client = new FakeSlackCanvasSyncClient(
    new Map([
      [
        "F_SYNC",
        [
          "<h1>Hero Tasks</h1>",
          "<h2>Active</h2>",
          "<div><ul><li><span>[task-1] Await the next user request</span></li></ul></div>",
          "<h2>Queued</h2>",
          "<div><ul><li><span>Audit image delivery into Slack</span></li></ul></div>",
          "<h2>Blocked</h2>",
          "<div><ul><li><span>None</span></li></ul></div>",
          "<h2>Completed</h2>",
          "<div><ul><li><span>None</span></li></ul></div>"
        ].join("")
      ]
    ])
  );

  const result = await readBoundSlackCanvas({
    label: "Hero Tasks",
    env: {
      HERO_TASK_SLACK_CANVAS_ID: "F_SYNC",
      HERO_SLACK_BOT_TOKEN: "xoxb-test"
    } as NodeJS.ProcessEnv,
    client
  });

  assert.deepEqual(
    result.parsed.tasks.map((task) => ({ title: task.title, status: task.status })),
    [
      { title: "Await the next user request", status: "active" },
      { title: "Audit image delivery into Slack", status: "queued" }
    ]
  );
  assert.match(result.plainText, /^# Hero Tasks/m);
  assert.match(result.plainText, /^- \[task-1\] Await the next user request$/m);
});

test("readBoundSlackCanvas keeps Slack HTML task titles and details separated on reload", async () => {
  const client = new FakeSlackCanvasSyncClient(
    new Map([
      [
        "F_SYNC",
        [
          "<h1>Hero Tasks</h1>",
          "<h2>Active</h2>",
          [
            "<div><ul><li>",
            "<span>[task-1] Fix the Slack canvas parser</span>",
            "<div>Preserve task titles separately.</div>",
            "<div>Add a regression test for repeated syncs.</div>",
            "</li></ul></div>"
          ].join(""),
          "<h2>Queued</h2>",
          "<div><ul><li><span>None</span></li></ul></div>",
          "<h2>Blocked</h2>",
          "<div><ul><li><span>None</span></li></ul></div>",
          "<h2>Completed</h2>",
          "<div><ul><li><span>None</span></li></ul></div>"
        ].join("")
      ]
    ])
  );

  const result = await readBoundSlackCanvas({
    label: "Hero Tasks",
    env: {
      HERO_TASK_SLACK_CANVAS_ID: "F_SYNC",
      HERO_SLACK_BOT_TOKEN: "xoxb-test"
    } as NodeJS.ProcessEnv,
    client
  });

  assert.deepEqual(result.parsed.tasks.map((task) => ({ title: task.title, detail: task.detail })), [
    {
      title: "Fix the Slack canvas parser",
      detail: "Preserve task titles separately.\nAdd a regression test for repeated syncs."
    }
  ]);
});

test("repeated Slack canvas sync cycles do not duplicate task detail into the title", () => {
  const html = [
    "<h1>Hero Tasks</h1>",
    "<h2>Active</h2>",
    [
      "<div><ul><li>",
      "<span>[task-1] Fix the Slack canvas parser</span>",
      "<div>Preserve task titles separately.</div>",
      "<div>Add a regression test for repeated syncs.</div>",
      "</li></ul></div>"
    ].join(""),
    "<h2>Queued</h2>",
    "<div><ul><li><span>None</span></li></ul></div>",
    "<h2>Blocked</h2>",
    "<div><ul><li><span>None</span></li></ul></div>",
    "<h2>Completed</h2>",
    "<div><ul><li><span>None</span></li></ul></div>"
  ].join("");

  const firstParsed = parseSlackCanvasDocument(html, "Hero Tasks");
  const firstMarkdown = renderTaskHomeMarkdown({
    ...firstParsed,
    createdAt: "2026-04-02T00:00:00.000Z",
    updatedAt: "2026-04-02T00:00:00.000Z"
  });
  const secondParsed = parseTaskHomeMarkdown(firstMarkdown, "Hero Tasks");
  const secondMarkdown = renderTaskHomeMarkdown({
    ...secondParsed,
    createdAt: "2026-04-02T00:00:00.000Z",
    updatedAt: "2026-04-02T00:00:00.000Z"
  });

  assert.deepEqual(firstParsed.tasks.map((task) => ({ title: task.title, detail: task.detail })), [
    {
      title: "Fix the Slack canvas parser",
      detail: "Preserve task titles separately.\nAdd a regression test for repeated syncs."
    }
  ]);
  assert.deepEqual(secondParsed.tasks.map((task) => ({ title: task.title, detail: task.detail })), [
    {
      title: "Fix the Slack canvas parser",
      detail: "Preserve task titles separately.\nAdd a regression test for repeated syncs."
    }
  ]);
  assert.equal(secondMarkdown, firstMarkdown);
  assert.doesNotMatch(secondMarkdown, /Fix the Slack canvas parser Preserve task titles separately/);
});

test("managed planning artifact block round-trips without disturbing surrounding canvas content", () => {
  const surrounding = [
    "# Hero Tasks",
    "",
    "Owner notes above.",
    "",
    "<!-- hero-plan-block:start -->",
    "## Plan Review",
    "Artifact ID: plan_123",
    "Revision: 4",
    "Status: in_review",
    "Title: Claude plan mode",
    "Summary: Re-read the board through MCP after review.",
    "Requested By: U123",
    "Requested At: 2026-04-03T00:00:00.000Z",
    "Reviewer: None",
    "Reviewed At: None",
    "Last Action: requested_review",
    "<!-- hero-plan-block:end -->",
    "",
    "Owner notes below.",
    ""
  ].join("\n");

  const parsed = parseManagedPlanningArtifactMarkdown(surrounding);
  assert.deepEqual(parsed.artifact, {
    artifactId: "plan_123",
    revision: 4,
    status: "in_review",
    title: "Claude plan mode",
    summary: "Re-read the board through MCP after review.",
    requestedBy: "U123",
    requestedAt: "2026-04-03T00:00:00.000Z",
    reviewerId: null,
    reviewedAt: null,
    lastAction: "requested_review"
  });

  const replaced = replaceManagedPlanningArtifactMarkdown(surrounding, {
    artifactId: "plan_123",
    revision: 5,
    status: "approved",
    title: "Claude plan mode",
    summary: "Approved with MCP-first continuation.",
    requestedBy: "U123",
    requestedAt: "2026-04-03T00:00:00.000Z",
    reviewerId: "U999",
    reviewedAt: "2026-04-03T00:05:00.000Z",
    lastAction: "approved"
  });

  assert.match(replaced, /Owner notes above\./);
  assert.match(replaced, /Owner notes below\./);
  assert.match(replaced, /Revision: 5/);
  assert.match(replaced, /Status: approved/);
  assert.match(replaced, /Reviewer: U999/);
  assert.doesNotMatch(replaced, /Revision: 4/);
});

test("managed planning artifact block can be inserted into a freeform canvas without legacy task sections", () => {
  const markdown = ["# Hero Tasks", "", "Freeform note.", ""].join("\n");

  const replaced = replaceManagedPlanningArtifactMarkdown(markdown, {
    artifactId: "plan_1",
    revision: 1,
    status: "draft",
    title: "Initial plan",
    summary: "Summarize the intended workflow.",
    requestedBy: null,
    requestedAt: null,
    reviewerId: null,
    reviewedAt: null,
    lastAction: null
  });

  assert.match(replaced, /^# Hero Tasks/m);
  assert.match(replaced, /^Freeform note\.$/m);
  assert.match(replaced, /<!-- hero-plan-block:start -->/);
  assert.match(replaced, /Artifact ID: plan_1/);
});

test("existing board reload keeps multiline task detail stable across repeated markdown parses", () => {
  const markdown = [
    "# Hero Tasks",
    "",
    "_Managed by tmux-slack-hero task home MCP server._",
    "",
    "Updated: 2026-04-02T00:00:00.000Z",
    "",
    "## Active",
    "- [task-1] Fix the Slack canvas parser",
    "  Preserve task titles separately.",
    "  Add a regression test for repeated syncs.",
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
  ].join("\n");

  const firstParsed = parseTaskHomeMarkdown(markdown, "Hero Tasks");
  const firstRendered = renderTaskHomeMarkdown({
    ...firstParsed,
    createdAt: "2026-04-02T00:00:00.000Z",
    updatedAt: "2026-04-02T00:00:00.000Z"
  });
  const secondParsed = parseTaskHomeMarkdown(firstRendered, "Hero Tasks");

  assert.deepEqual(secondParsed.tasks.map((task) => ({ title: task.title, detail: task.detail })), [
    {
      title: "Fix the Slack canvas parser",
      detail: "Preserve task titles separately.\nAdd a regression test for repeated syncs."
    }
  ]);
  assert.equal(firstRendered, markdown);
});
