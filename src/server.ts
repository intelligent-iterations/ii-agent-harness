import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { App } from "@slack/bolt";

import { loadHeroServerConfig } from "./config.js";
import { ContinuePromptStore } from "./continuePromptStore.js";
import { createFileBackedSlackWebClient, resolveHeroEnvFilePath } from "./slackClient.js";
import { ensureSlackCanvasForSession } from "./slackCanvas.js";
import { loadHeroSlackPolicy, resolveHeroSlackPolicyPath } from "./slackPolicy.js";
import { createHeroSlackBridge } from "./slackBridge.js";
import { evaluateDoctorChecks, TmuxSlackHeroSystem } from "./system.js";
import { resolveBoundSlackCanvasId } from "./taskSource.js";
import type { RuntimeId, SandboxProfileId, SessionRecord } from "./types.js";
import { HeroWebsite } from "./website.js";

function modalErrorAck(message: string): { response_action: "errors"; errors: Record<string, string> } {
  return {
    response_action: "errors",
    errors: {
      prompt: message,
      repo: message,
      action: message
    }
  };
}

export async function notifyRestartedSessions(args: {
  system: TmuxSlackHeroSystem;
  sessions: SessionRecord[];
  websitePort: number;
  slackClient: {
    apiCall?(method: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
    chat: { postMessage(args: { channel: string; text: string }): Promise<unknown> };
  };
}): Promise<void> {
  const doctor = await args.system.doctor();
  const readiness = evaluateDoctorChecks(doctor);
  const degradedSummary = readiness.ok ? null : readiness.failingChecks.join(", ");
  const channelIds = [...new Set(args.sessions.map((session) => session.channelId))].sort();
  const safePostRestartMessage = async (session: SessionRecord, text: string, note: string): Promise<void> => {
    try {
      await args.slackClient.chat.postMessage({
        channel: session.channelId,
        text
      });
    } catch (error) {
      await args.system.recordSystemNote(session.sessionId, note, (error as Error).message, {
        "hero.event": note
      });
    }
  };
  for (const channelId of channelIds) {
    let session = args.system.store.getActiveSessionByChannel(channelId);
    if (!session) {
      continue;
    }
    if (session.taskConfig.homeKind === "canvas" && args.slackClient.apiCall) {
      try {
        const slackCanvas = await ensureSlackCanvasForSession(session, {
          apiCall: args.slackClient.apiCall.bind(args.slackClient)
        });
        if (slackCanvas) {
          session = await args.system.store.updateSession(session.sessionId, {
            slackCanvas
          });
        }
      } catch (error) {
        await args.system.recordSystemNote(
          session.sessionId,
          "restart.canvas_restore_failed",
          (error as Error).message,
          {
            "hero.event": "restart.canvas_restore_failed"
          }
        );
      }
    }
    const canvasUrl = session.slackCanvas?.channelUrl;
    const canvasId = resolveBoundSlackCanvasId(session);
    await safePostRestartMessage(
      session,
      [
        readiness.ok ? "Hero app restarted." : "Hero app restarted in degraded mode.",
        `${readiness.ok ? "Active session restored" : "Active session resumed with failures"}: \`${session.sessionId}\``,
        `runtime: \`${session.runtime}\``,
        `cwd: \`${session.cwd}\``,
        ...(degradedSummary ? [`failing_checks: ${degradedSummary}`] : []),
        ...(canvasId ? [`slack canvas id: \`${canvasId}\``] : []),
        ...(canvasUrl ? [`slack canvas: <${canvasUrl}|Open Slack canvas>`] : []),
        `audit_url: http://127.0.0.1:${args.websitePort}/sessions/${encodeURIComponent(session.sessionId)}`
      ].join("\n"),
      "restart.status_post_failed"
    );
    if (canvasUrl) {
      await safePostRestartMessage(
        session,
        [
          readiness.ok ? "Canvas restored for this session." : "Canvas reattached for this session, but Hero is degraded.",
          `open: <${canvasUrl}|Open Slack canvas>`,
          ...(degradedSummary ? [`failing_checks: ${degradedSummary}`] : []),
          ...(canvasId ? [`slack canvas id: \`${canvasId}\``] : [])
        ].join("\n"),
        "restart.canvas_notice_post_failed"
      );
    }
  }
}

function heroTestDefaults(): {
  cwd: string;
  runtime: RuntimeId;
  sandboxProfile: SandboxProfileId;
  taskConfig: SessionRecord["taskConfig"];
} {
  return {
    cwd: path.resolve(process.env.HERO_TEST_DEFAULT_CWD?.trim() || process.cwd()),
    runtime: "codex",
    sandboxProfile: "operator",
    taskConfig: {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: process.env.HERO_TEST_TASK_HOME_LABEL?.trim() || "Hero Tasks",
      autoCreateHome: true
    }
  };
}

async function main(): Promise<void> {
  const config = loadHeroServerConfig();
  const system = new TmuxSlackHeroSystem(config.hero);
  await system.init();
  const continuePromptStore = new ContinuePromptStore(config.continuePromptsFile);
  const slackPolicy = loadHeroSlackPolicy(config.slackPolicyFile);
  const slackClient = createFileBackedSlackWebClient({
    envFilePath: resolveHeroEnvFilePath({
      fallbackPath: path.resolve(process.cwd(), ".env")
    }),
    fallbackToken: config.slackBotToken
  });

  const app = new App({
    token: config.slackBotToken,
    socketMode: true,
    appToken: config.slackAppToken
  });

  const heroBridge = createHeroSlackBridge({
    system,
    slackClient: slackClient as any,
    adminUserIds: config.adminUserIds,
    defaultRuntime: "codex",
    slackPolicy,
    getContinuePrompts: () => continuePromptStore.list(),
    rememberContinuePrompt: (text) => continuePromptStore.rememberPrompt(text).then(() => undefined)
  });

  let supervisorRunning = false;
  const runSupervisorPass = async (): Promise<void> => {
    if (supervisorRunning) {
      return;
    }
    supervisorRunning = true;
    try {
      const result = await system.supervisor.runOnce();
      for (const sessionId of result.degraded) {
        const session = system.store.getSession(sessionId);
        if (!session || session.runtimeCrashNotifiedAt) {
          continue;
        }
        await heroBridge.handleSessionRuntimeFailure({
          sessionId,
          detail: session.lastError ?? "tmux session missing",
          requiresNewSetup: true
        });
      }
    } catch (error) {
      console.error("hero supervisor loop failed", error);
    } finally {
      supervisorRunning = false;
    }
  };

  app.command("/hero", async ({ command, ack, respond, client }) => {
    void client;
    await ack();
    await heroBridge.handleCommand({
      command,
      respond,
      client: slackClient as any
    });
  });

  app.command("/hero-test", async ({ command, ack, respond, client }) => {
    void client;
    await ack();
    const defaults = heroTestDefaults();
    const requestedCwd = command.text.trim();
    await heroBridge.handleAutoStartCommand({
      command,
      respond,
      client: slackClient as any,
      cwd: requestedCwd ? path.resolve(requestedCwd) : defaults.cwd,
      runtime: defaults.runtime,
      sandboxProfile: defaults.sandboxProfile,
      taskConfig: defaults.taskConfig,
      forceFresh: true
    });
  });

  app.view("hero_register_repo", async ({ ack, body, client, view }) => {
    void client;
    try {
      const response = await heroBridge.handleViewSubmission({
        payload: {
          team: body.team ?? undefined,
          user: body.user,
          view: {
            callback_id: view.callback_id,
            private_metadata: view.private_metadata,
            state: view.state
          }
        },
        client: slackClient as any
      });
      if (response) {
        await ack(response);
        return;
      }
      await ack();
    } catch (error) {
      console.error("hero_register_repo view submission failed", error);
      await ack(modalErrorAck("Hero could not process this form. Please try again."));
    }
  });

  app.view("hero_continue_loop", async ({ ack, body, client, view }) => {
    void client;
    try {
      const response = await heroBridge.handleViewSubmission({
        payload: {
          team: body.team ?? undefined,
          user: body.user,
          view: {
            callback_id: view.callback_id,
            private_metadata: view.private_metadata,
            state: view.state
          }
        },
        client: slackClient as any
      });
      if (response) {
        await ack(response);
        return;
      }
      await ack();
    } catch (error) {
      console.error("hero_continue_loop view submission failed", error);
      await ack(modalErrorAck("Hero could not queue this continue loop. Please try again."));
    }
  });

  app.view("hero_control_center", async ({ ack, body, client, view }) => {
    void client;
    try {
      const response = await heroBridge.handleViewSubmission({
        payload: {
          team: body.team ?? undefined,
          user: body.user,
          view: {
            callback_id: view.callback_id,
            private_metadata: view.private_metadata,
            state: view.state
          }
        },
        client: slackClient as any
      });
      if (response) {
        await ack(response);
        return;
      }
      await ack();
    } catch (error) {
      console.error("hero_control_center view submission failed", error);
      await ack(modalErrorAck("Hero could not process this setup form. Please try again."));
    }
  });

  app.event("app_mention", async ({ event, body }) => {
    await heroBridge.handleAppMention({ event, body });
  });

  app.event("message", async ({ event, body }) => {
    await heroBridge.handleMessage({ event, body });
  });

  app.action(/hero_(approve|deny|choose|request_reply)/, async ({ ack, body, action }) => {
    await ack();
    await heroBridge.handleBlockAction({
      action: action as { action_id?: string; value?: string },
      userId: (body as { user?: { id?: string } }).user?.id ?? ""
    });
  });

  const website = new HeroWebsite(system.auditDb, system.config.websitePort, {
    getSessionState: (sessionId) => system.store.getSession(sessionId),
    listSessionStates: () => system.store.listSessions(),
    readTranscript: (sessionId) => system.transcripts.readNormalizedTranscript(sessionId),
    getContinuePrompts: () => continuePromptStore.list(),
    handleSessionInput: async ({ sessionId, input }) => {
      await heroBridge.handleSessionInput({
        sessionId,
        actor: "website",
        input
      });
      return { ok: true };
    },
    handleContinueRequest: async ({ sessionId, prompt, hours, intervalMinutes, savePrompt }) => {
      if (savePrompt && prompt.trim()) {
        await continuePromptStore.rememberPrompt(prompt);
      }
      return heroBridge.handleContinueRequest({
        sessionId,
        actor: "website",
        message: prompt,
        hours,
        intervalMinutes
      });
    },
    handleContinueCancel: ({ sessionId }) =>
      heroBridge.handleContinueRequest({
        sessionId,
        actor: "website",
        message: "continue",
        cancel: true
      }),
    handleRuntimeSlackEvent: (args) => heroBridge.handleRuntimeSlackEvent(args)
  });
  website.createServer().listen(system.config.websitePort, "127.0.0.1");

  const healthServer = http.createServer(async (req, res) => {
    if (!req.url) {
      res.writeHead(404).end();
      return;
    }

    if (req.url === "/health/live") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, mode: "socket", websitePort: system.config.websitePort }));
      return;
    }

    if (req.url === "/health/ready" || req.url === "/health/detail") {
      const doctor = await system.doctor();
      const readiness = evaluateDoctorChecks(doctor);
      const payload = {
        ok: readiness.ok,
        checks: doctor,
        failingChecks: readiness.failingChecks,
        websitePort: system.config.websitePort
      };
      res.writeHead(req.url === "/health/ready" && !readiness.ok ? 503 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(404).end();
  });

  await app.start();
  await new Promise<void>((resolve, reject) => {
    healthServer.once("error", reject);
    healthServer.listen(config.port, "127.0.0.1", resolve);
  });
  await notifyRestartedSessions({
    system,
    sessions: system.store.listSessions().filter((session) => session.status !== "closed" && session.status !== "archived"),
    websitePort: system.config.websitePort,
    slackClient: slackClient as any
  });
  void runSupervisorPass();
  setInterval(() => {
    void runSupervisorPass();
  }, 15_000);
  console.log(`tmux-slack-hero listening in Socket Mode with health port ${config.port}`);
}

const isDirectExecution = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;

if (isDirectExecution) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
