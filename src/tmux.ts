import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

import type { TranscriptCursor, TmuxCaptureChunk } from "./types.js";

const execFileAsync = promisify(execFile);

function resolveTmuxBinary(): string {
  const configured = process.env.TMUX_PATH?.trim();
  if (configured) {
    return configured;
  }
  for (const candidate of ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "tmux";
}

export interface CommandRunner {
  execFile(file: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string }>;
}

class NodeCommandRunner implements CommandRunner {
  async execFile(file: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string }> {
    const result = await execFileAsync(file, args, options);
    return {
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString()
    };
  }
}

export interface TmuxSessionRef {
  sessionName: string;
  target: string;
  cwd: string;
}

export class TmuxSessionManager {
  private readonly tmuxBinary = resolveTmuxBinary();

  constructor(private readonly runner: CommandRunner = new NodeCommandRunner()) {}

  async createSession(ref: TmuxSessionRef, command?: { argv: string[]; env?: Record<string, string> }): Promise<void> {
    const args = ["new-session", "-d", "-s", ref.sessionName, "-c", ref.cwd];
    if (command?.argv.length) {
      if (command.env && Object.keys(command.env).length > 0) {
        args.push("env", ...Object.entries(command.env).map(([key, value]) => `${key}=${value}`));
      }
      args.push(...command.argv);
    }
    await this.runner.execFile(this.tmuxBinary, args);
  }

  async hasSession(sessionName: string): Promise<boolean> {
    try {
      await this.runner.execFile(this.tmuxBinary, ["has-session", "-t", sessionName]);
      return true;
    } catch {
      return false;
    }
  }

  async sendInput(target: string, input: string): Promise<void> {
    await this.sendLiteral(target, input);
    await this.sendKeys(target, "Enter");
  }

  async sendLiteral(target: string, input: string): Promise<void> {
    await this.runner.execFile(this.tmuxBinary, ["send-keys", "-t", target, "-l", input]);
  }

  async sendKeys(target: string, ...keys: string[]): Promise<void> {
    await this.runner.execFile(this.tmuxBinary, ["send-keys", "-t", target, ...keys]);
  }

  async stop(target: string): Promise<void> {
    await this.runner.execFile(this.tmuxBinary, ["send-keys", "-t", target, "C-c"]);
  }

  async capture(target: string, cursor: TranscriptCursor): Promise<TmuxCaptureChunk[]> {
    const { stdout } = await this.runner.execFile(this.tmuxBinary, ["capture-pane", "-p", "-t", target, "-S", "-200"]);
    if (stdout === (cursor.lastText ?? "")) {
      return [];
    }
    const text = cursor.lastText && stdout.startsWith(cursor.lastText) ? stdout.slice(cursor.lastText.length) : stdout;
    if (!text) {
      return [];
    }
    const lines = stdout.split("\n");
    if (lines.length === 1 && lines[0] === "") {
      return [];
    }
    return [
      {
        text,
        nextCursor: {
          paneLine: lines.length,
          lastText: stdout
        }
      }
    ];
  }

  async destroySession(sessionName: string): Promise<void> {
    if (!(await this.hasSession(sessionName))) {
      return;
    }
    await this.runner.execFile(this.tmuxBinary, ["kill-session", "-t", sessionName]);
  }
}
