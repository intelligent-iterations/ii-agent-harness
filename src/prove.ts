import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import dotenv from "dotenv";
import { WebClient } from "@slack/web-api";

import { buildHeroManifest } from "./manifest.js";
import { createDefaultHeroConfig, TmuxSlackHeroSystem } from "./system.js";
import { HeroStateStore } from "./stateStore.js";
import { resolveBoundSlackCanvasId } from "./taskSource.js";
import type { SessionRecord } from "./types.js";

dotenv.config();

export interface ProofCheck {
  name: string;
  ok: boolean;
  detail: string;
  severity: "required" | "advisory";
}

export interface ProofReport {
  ok: boolean;
  startedAt: string;
  finishedAt: string;
  checks: ProofCheck[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function ensureEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function normalizeManifestForComparison(manifest: Record<string, any>): Record<string, any> {
  return {
    display_information: {
      name: manifest.display_information?.name ?? "",
      description: manifest.display_information?.description ?? "",
      long_description: manifest.display_information?.long_description ?? "",
      background_color: manifest.display_information?.background_color ?? ""
    },
    features: {
      bot_user: {
        display_name: manifest.features?.bot_user?.display_name ?? "",
        always_online: Boolean(manifest.features?.bot_user?.always_online)
      },
      slash_commands: (manifest.features?.slash_commands ?? []).map((command: Record<string, any>) => ({
        command: command.command ?? "",
        description: command.description ?? "",
        usage_hint: command.usage_hint ?? "",
        should_escape: Boolean(command.should_escape)
      }))
    },
    oauth_config: {
      scopes: {
        bot: [...(manifest.oauth_config?.scopes?.bot ?? [])].sort()
      }
    },
    settings: {
      event_subscriptions: {
        bot_events: [...(manifest.settings?.event_subscriptions?.bot_events ?? [])].sort()
      },
      interactivity: {
        is_enabled: Boolean(manifest.settings?.interactivity?.is_enabled)
      },
      org_deploy_enabled: Boolean(manifest.settings?.org_deploy_enabled),
      socket_mode_enabled: Boolean(manifest.settings?.socket_mode_enabled),
      token_rotation_enabled: Boolean(manifest.settings?.token_rotation_enabled)
    }
  };
}

function sameManifestShape(a: Record<string, any>, b: Record<string, any>): boolean {
  return JSON.stringify(normalizeManifestForComparison(a)) === JSON.stringify(normalizeManifestForComparison(b));
}

export function selectProofCanvasId(args: {
  explicitCanvasId?: string | null;
  sessions: Array<Pick<SessionRecord, "status" | "slackCanvas" | "taskSource">>;
}): string | null {
  const explicit = args.explicitCanvasId?.trim();
  if (explicit) {
    return explicit;
  }
  const activeCanvas = args.sessions
    .filter((session) => session.status !== "closed" && session.status !== "archived")
    .map((session) => resolveBoundSlackCanvasId(session))
    .find((canvasId) => canvasId.length > 0);
  return activeCanvas ?? null;
}

async function resolveProofCanvasId(): Promise<string | null> {
  const stateFile = path.resolve(process.env.HERO_STATE_FILE ?? path.join(process.cwd(), "data", "hero-state.json"));
  const store = new HeroStateStore(stateFile);
  await store.init();
  return selectProofCanvasId({
    explicitCanvasId: process.env.HERO_PROOF_CANVAS_ID,
    sessions: store.listSessions()
  });
}

async function resolveHeroConfigToken(): Promise<string> {
  const accessToken = process.env.HERO_SLACK_APP_CONFIG_TOKEN?.trim();
  if (accessToken) {
    return accessToken;
  }

  const refreshToken = process.env.HERO_SLACK_APP_CONFIG_REFRESH_TOKEN?.trim();
  if (!refreshToken) {
    throw new Error("Set HERO_SLACK_APP_CONFIG_TOKEN or HERO_SLACK_APP_CONFIG_REFRESH_TOKEN.");
  }

  const client = new WebClient("");
  const rotated = await client.tooling.tokens.rotate({
    refresh_token: refreshToken
  });
  if (!rotated.ok || !rotated.token) {
    throw new Error(`tooling.tokens.rotate failed: ${rotated.error ?? "unknown error"}`);
  }
  return rotated.token;
}

async function fetchJson(url: string): Promise<any> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}`);
  }
  return response.json();
}

async function waitForUrl(url: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      await fetchJson(url);
      return;
    } catch {
      await delay(250);
    }
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  child.kill("SIGINT");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function proveServer(checks: ProofCheck[], tempDir: string): Promise<void> {
  const env = {
    ...process.env,
    HERO_PORT: "3315",
    HERO_WEBSITE_PORT: "4319",
    HERO_STATE_FILE: path.join(tempDir, "server-state.json"),
    HERO_AUDIT_DB_FILE: path.join(tempDir, "server-audit.sqlite"),
    HERO_ALLOWED_REPO_ROOTS: `workspace=${process.cwd()}`
  };

  const child = spawn("npx", ["tsx", "tmux-slack-hero/src/server.ts"], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk.toString();
  });

  try {
    await waitForUrl("http://127.0.0.1:3315/health/live", 15_000);
    const ready = await fetchJson("http://127.0.0.1:3315/health/ready");
    const sessions = await fetchJson("http://127.0.0.1:4319/api/sessions");
    checks.push({
      name: "server_startup",
      ok: true,
      severity: "required",
      detail: `health ok=${ready.ok} website_sessions=${Array.isArray(sessions) ? sessions.length : "unknown"}`
    });
  } catch (error) {
    checks.push({
      name: "server_startup",
      ok: false,
      severity: "required",
      detail: `${(error as Error).message}\n${logs.trim()}`
    });
  } finally {
    await stopChild(child);
  }
}

async function proveLocalRuntime(checks: ProofCheck[], tempDir: string): Promise<void> {
  const config = createDefaultHeroConfig(tempDir);
  config.repoRoots = new Map([["workspace", process.cwd()]]);
  config.websitePort = 4329;
  const system = new TmuxSlackHeroSystem(config);
  await system.init();

  let operatorSessionId = "";
  let codexSessionId = "";

  try {
    const operator = await system.createSession({
      teamId: "T_LOCAL",
      channelId: "C_LOCAL",
      threadTs: "1000.0001",
      runtime: "operator-shell",
      cwd: process.cwd(),
      sandboxProfile: "repo_write_with_shell",
      ownerUserId: "proof"
    });
    operatorSessionId = operator.sessionId;
    await system.sendInput(operator.sessionId, "printf PROOF_OK\\n");
    await delay(700);
    const operatorChunks = await system.captureTranscript(operator.sessionId);
    const operatorText = operatorChunks.map((chunk) => chunk.normalizedText).join("\n");
    checks.push({
      name: "tmux_transport",
      ok: /PROOF_OK/.test(operatorText),
      severity: "required",
      detail: /PROOF_OK/.test(operatorText) ? "operator-shell transcript captured PROOF_OK" : "operator-shell did not emit PROOF_OK"
    });

    const codex = await system.createSession({
      teamId: "T_LOCAL",
      channelId: "C_LOCAL",
      threadTs: "1000.0002",
      runtime: "codex",
      cwd: process.cwd(),
      sandboxProfile: "read_only",
      ownerUserId: "proof"
    });
    codexSessionId = codex.sessionId;
    await delay(4_000);
    await system.sendInput(codex.sessionId, "Reply with exactly READY and nothing else.");
    await delay(18_000);
    const firstCapture = await system.captureTranscript(codex.sessionId);
    await delay(5_000);
    const secondCapture = await system.captureTranscript(codex.sessionId);
    const codexText = [...firstCapture, ...secondCapture].map((chunk) => chunk.normalizedText).join("\n\n");
    const codexResponse = (await system.runtimeRegistry.get("codex").renderSlackReply(
      system.sessionStatus(codex.sessionId),
      [...firstCapture, ...secondCapture]
    )).trim();
    if (codexResponse) {
      await system.recordAssistantReply(codex.sessionId, codexResponse);
    }
    const codexMessages = system.auditDb.listMessages(codex.sessionId);
    const hasDispatchAudit = codexMessages.some((message) => message.role === "system" && message.body.includes("tmux send-keys ->"));
    const codexOk =
      codexResponse === "READY" &&
      /• READY/.test(codexText) &&
      codexMessages.some((message) => message.role === "user" && message.body.includes("Reply with exactly READY")) &&
      hasDispatchAudit;
    checks.push({
      name: "codex_runtime_boot",
      ok: codexOk,
      severity: "required",
      detail: codexOk
        ? `interactive codex reply=${codexResponse}; audit_messages=${codexMessages.length}; dispatch_audit=${hasDispatchAudit}`
        : `codex runtime proof failed; reply=${JSON.stringify(codexResponse)} transcript_has_bullet_ready=${/• READY/.test(codexText)} dispatch_audit=${hasDispatchAudit}`
    });
  } finally {
    if (codexSessionId) {
      await system.destroySession(codexSessionId).catch(() => undefined);
    }
    if (operatorSessionId) {
      await system.destroySession(operatorSessionId).catch(() => undefined);
    }
  }
}

async function proveSlack(checks: ProofCheck[]): Promise<void> {
  const botToken = ensureEnv("HERO_SLACK_BOT_TOKEN");
  const appToken = ensureEnv("HERO_SLACK_APP_TOKEN");
  const appId = ensureEnv("HERO_SLACK_APP_ID");
  const desiredManifest = buildHeroManifest();
  const botClient = new WebClient(botToken);
  const appClient = new WebClient(appToken);
  const configClient = new WebClient(await resolveHeroConfigToken());

  const botAuth = await botClient.auth.test();
  checks.push({
    name: "slack_bot_auth",
    ok: Boolean(botAuth.ok),
    severity: "required",
    detail: `team=${botAuth.team ?? "unknown"} user=${botAuth.user ?? "unknown"}`
  });

  const socketOpen = await appClient.apps.connections.open();
  checks.push({
    name: "slack_socket_transport",
    ok: Boolean(socketOpen.ok && socketOpen.url),
    severity: "required",
    detail: socketOpen.ok && socketOpen.url ? "apps.connections.open returned a websocket URL" : "apps.connections.open failed"
  });

  const validate = await configClient.apps.manifest.validate({
    app_id: appId,
    manifest: desiredManifest
  });
  checks.push({
    name: "slack_manifest_validate",
    ok: Boolean(validate.ok),
    severity: "required",
    detail: validate.ok ? "desired manifest validates successfully" : `manifest validation failed: ${validate.error ?? "unknown error"}`
  });

  const exported = await configClient.apiCall("apps.manifest.export", { app_id: appId }) as { ok?: boolean; manifest?: Record<string, any> };
  const manifestMatches = Boolean(exported.ok && exported.manifest && sameManifestShape(exported.manifest, desiredManifest as Record<string, any>));
  checks.push({
    name: "slack_manifest_matches_installed",
    ok: manifestMatches,
    severity: "required",
    detail: manifestMatches ? "installed manifest matches desired manifest" : "installed manifest does not match desired manifest"
  });

  const warning = socketOpen.response_metadata?.messages?.join(" | ") ?? "";
  if (warning) {
    checks.push({
      name: "slack_socket_warning",
      ok: false,
      severity: "advisory",
      detail: warning
    });
  }

  const proofCanvasId = await resolveProofCanvasId();
  if (!proofCanvasId) {
    checks.push({
      name: "slack_canvas_read_permission",
      ok: false,
      severity: "advisory",
      detail: "no bound Slack canvas found for live permission proof; set HERO_PROOF_CANVAS_ID to force a specific canvas check"
    });
    return;
  }

  try {
    const info = await botClient.apiCall("files.info", { file: proofCanvasId }) as { ok?: boolean };
    checks.push({
      name: "slack_canvas_read_permission",
      ok: Boolean(info.ok),
      severity: "required",
      detail: info.ok ? `files.info succeeded for canvas ${proofCanvasId}` : `files.info returned not-ok for canvas ${proofCanvasId}`
    });
  } catch (error) {
    checks.push({
      name: "slack_canvas_read_permission",
      ok: false,
      severity: "required",
      detail: `files.info failed for canvas ${proofCanvasId}: ${error instanceof Error ? error.message : String(error)}`
    });
  }
}

export async function runHeroProof(): Promise<ProofReport> {
  const startedAt = nowIso();
  const checks: ProofCheck[] = [];
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "hero-proof-live-"));

  try {
    await proveSlack(checks);
    await proveServer(checks, tempDir);
    await proveLocalRuntime(checks, tempDir);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }

  return {
    ok: checks.every((check) => check.ok || check.severity === "advisory"),
    startedAt,
    finishedAt: nowIso(),
    checks
  };
}

async function main(): Promise<void> {
  const report = await runHeroProof();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
