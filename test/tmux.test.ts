import assert from "node:assert/strict";
import test from "node:test";

import { TmuxSessionManager, type CommandRunner } from "../src/tmux.js";

class FakeRunner implements CommandRunner {
  public calls: Array<{ file: string; args: string[] }> = [];
  public existingSessions = new Set<string>();
  public captureOutput = "line1\nline2";

  async execFile(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
    this.calls.push({ file, args });
    if (args[0] === "new-session") {
      this.existingSessions.add(args[3]!);
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "has-session") {
      if (!this.existingSessions.has(args[2]!)) {
        throw new Error("missing");
      }
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "capture-pane") {
      return { stdout: this.captureOutput, stderr: "" };
    }
    if (args[0] === "kill-session") {
      this.existingSessions.delete(args[2]!);
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  }
}

test("tmux manager creates, captures, and destroys sessions", async () => {
  const runner = new FakeRunner();
  const tmux = new TmuxSessionManager(runner);

  await tmux.createSession({
    sessionName: "hero_T1_C1_1_1",
    target: "hero_T1_C1_1_1:0.0",
    cwd: "/tmp/repo"
  });

  assert.equal(await tmux.hasSession("hero_T1_C1_1_1"), true);
  const chunks = await tmux.capture("hero_T1_C1_1_1:0.0", { paneLine: 0 });
  assert.equal(chunks[0]?.text, "line1\nline2");
  assert.equal(chunks[0]?.nextCursor.paneLine, 2);
  assert.equal(chunks[0]?.nextCursor.lastText, "line1\nline2");

  const repeated = await tmux.capture("hero_T1_C1_1_1:0.0", chunks[0]!.nextCursor);
  assert.equal(repeated.length, 0);

  runner.captureOutput = "line1\nline2\nline3";
  const appended = await tmux.capture("hero_T1_C1_1_1:0.0", chunks[0]!.nextCursor);
  assert.equal(appended[0]?.text, "\nline3");

  await tmux.destroySession("hero_T1_C1_1_1");
  assert.equal(await tmux.hasSession("hero_T1_C1_1_1"), false);
});

test("tmux manager sends literal text with -l", async () => {
  const runner = new FakeRunner();
  const tmux = new TmuxSessionManager(runner);

  await tmux.sendLiteral("hero_T1_C1_1_1:0.0", "hello world");

  assert.deepEqual(runner.calls.at(-1), {
    file: runner.calls.at(-1)?.file ?? "",
    args: ["send-keys", "-t", "hero_T1_C1_1_1:0.0", "-l", "hello world"]
  });
});
