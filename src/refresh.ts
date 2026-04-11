import { execFile, spawn } from "node:child_process";
import { openSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import dotenv from "dotenv";
import { loadHeroServerConfig } from "./config.js";
import { HeroStateStore } from "./stateStore.js";

dotenv.config();

const execFileAsync = promisify(execFile);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listPidsForPort(port: number): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("lsof", ["-ti", `tcp:${port}`]);
    return stdout
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((value) => Number.isInteger(value) && value > 0 && value !== process.pid);
  } catch {
    return [];
  }
}

async function stopPid(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      process.kill(pid, 0);
      await sleep(250);
    } catch {
      return;
    }
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
}

async function stopHeroProcesses(ports: number[]): Promise<number[]> {
  const pids = [...new Set((await Promise.all(ports.map((port) => listPidsForPort(port)))).flat())];
  for (const pid of pids) {
    await stopPid(pid);
  }
  return pids;
}

async function waitForHealth(url: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {}
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function restartHeroServer(rootDir: string, port: number): Promise<void> {
  const logDir = path.join(rootDir, "tmux-slack-hero", "logs");
  await fs.mkdir(logDir, { recursive: true });
  const stdoutFd = openSync(path.join(logDir, "server.stdout.log"), "a");
  const stderrFd = openSync(path.join(logDir, "server.stderr.log"), "a");
  const child = spawn("npx", ["tsx", "tmux-slack-hero/src/server.ts"], {
    cwd: rootDir,
    env: process.env,
    detached: true,
    stdio: ["ignore", stdoutFd, stderrFd]
  });
  child.unref();
  await waitForHealth(`http://127.0.0.1:${port}/health/ready`, 20_000);
}

export async function runHeroRefresh(): Promise<{
  stoppedPids: number[];
  preservedSessions: string[];
  preservedChannels: string[];
}> {
  const config = loadHeroServerConfig();
  const store = new HeroStateStore(config.hero.stateFile);
  await store.init();

  const sessions = store.listSessions();
  const registeredChannels = new Set(sessions.map((session) => session.channelId));

  const stoppedPids = await stopHeroProcesses([config.port, config.hero.websitePort]);
  await restartHeroServer(process.cwd(), config.port);

  return {
    stoppedPids,
    preservedSessions: sessions.map((session) => session.sessionId),
    preservedChannels: [...registeredChannels]
  };
}

async function main(): Promise<void> {
  const result = await runHeroRefresh();
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
