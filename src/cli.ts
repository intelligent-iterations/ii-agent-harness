import path from "node:path";

import { createSupervisorLaunchdSpec, renderLaunchdPlist } from "./launchd.js";
import { formatSupervisorSummary } from "./supervisor.js";
import { createDefaultHeroConfig, parseRuntimeId, parseSandboxProfileId, TmuxSlackHeroSystem } from "./system.js";
import { HeroWebsite } from "./website.js";

function usage(): string {
  return [
    "tmux-slack-hero commands:",
    "  doctor",
    "  session-create <teamId> <channelId> <threadTs> <runtime> <cwd> [sandboxProfile]",
    "  session-status <sessionId>",
    "  session-send <sessionId> <input>",
    "  session-capture <sessionId>",
    "  session-stop <sessionId>",
    "  session-destroy <sessionId>",
    "  supervisor-once",
    "  launchd-print",
    "  host"
  ].join("\n");
}

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;
  const baseDir = process.cwd();
  const system = new TmuxSlackHeroSystem(createDefaultHeroConfig(baseDir));
  await system.init();

  switch (command) {
    case "doctor": {
      console.log((await system.doctor()).join("\n"));
      return;
    }
    case "session-create": {
      const [teamId, channelId, threadTs, runtimeRaw, cwdRaw, sandboxRaw] = args;
      if (!teamId || !channelId || !threadTs || !runtimeRaw || !cwdRaw) {
        throw new Error(usage());
      }
      const session = await system.createSession({
        teamId,
        channelId,
        threadTs,
        runtime: parseRuntimeId(runtimeRaw),
        cwd: path.resolve(cwdRaw),
        sandboxProfile: parseSandboxProfileId(sandboxRaw ?? "read_only"),
        ownerUserId: "cli"
      });
      console.log(session.sessionId);
      return;
    }
    case "session-status": {
      const [sessionId] = args;
      if (!sessionId) {
        throw new Error(usage());
      }
      console.log(JSON.stringify(system.sessionStatus(sessionId), null, 2));
      return;
    }
    case "session-send": {
      const [sessionId, ...rest] = args;
      if (!sessionId || rest.length === 0) {
        throw new Error(usage());
      }
      const session = await system.sendInput(sessionId, rest.join(" "));
      console.log(session.status);
      return;
    }
    case "session-stop": {
      const [sessionId] = args;
      if (!sessionId) {
        throw new Error(usage());
      }
      const session = await system.stopSession(sessionId);
      console.log(session.status);
      return;
    }
    case "session-capture": {
      const [sessionId] = args;
      if (!sessionId) {
        throw new Error(usage());
      }
      console.log(JSON.stringify(await system.captureTranscript(sessionId), null, 2));
      return;
    }
    case "session-destroy": {
      const [sessionId] = args;
      if (!sessionId) {
        throw new Error(usage());
      }
      const session = await system.destroySession(sessionId);
      console.log(session.status);
      return;
    }
    case "supervisor-once": {
      console.log(formatSupervisorSummary(await system.supervisor.runOnce()));
      return;
    }
    case "launchd-print": {
      console.log(renderLaunchdPlist(createSupervisorLaunchdSpec(baseDir)));
      return;
    }
    case "host": {
      const website = new HeroWebsite(system.auditDb, system.config.websitePort);
      const server = website.createServer();
      server.listen(system.config.websitePort, "127.0.0.1", () => {
        console.log(`tmux-slack-hero host listening on http://127.0.0.1:${system.config.websitePort}`);
      });
      return;
    }
    default:
      throw new Error(usage());
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
