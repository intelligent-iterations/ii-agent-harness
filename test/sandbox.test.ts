import assert from "node:assert/strict";
import test from "node:test";

import { createDefaultSandboxProfiles, SandboxPolicyEngine } from "../src/sandbox.js";
import type { HeroConfig } from "../src/types.js";

function createConfig(): HeroConfig {
  return {
    stateFile: "/tmp/hero-state.json",
    auditDbFile: "/tmp/hero-audit.sqlite",
    repoRoots: new Map([["workspace", "/tmp/workspace"]]),
    sandboxProfiles: createDefaultSandboxProfiles("/bin/zsh"),
    heartbeatTimeoutMs: 60_000,
    retentionGraceMs: 60_000,
    defaultShell: "/bin/zsh",
    websitePort: 4318,
    runtimeProviders: {
      codex: { command: "codex", args: [] },
      claudeCode: { command: "claude-private-codex", args: [] },
      operatorShell: { command: "/bin/zsh", args: ["-l"] }
    }
  };
}

test("sandbox validates allowed repos and rejects paths outside roots", () => {
  const sandbox = new SandboxPolicyEngine(createConfig());
  assert.equal(sandbox.validateRepo("/tmp/workspace/repo"), "/tmp/workspace/repo");
  assert.throws(() => sandbox.validateRepo("/etc"), /outside allowed repo roots/);
});

test("sandbox launch env is scrubbed and profile-specific", () => {
  const sandbox = new SandboxPolicyEngine(createConfig());
  const env = sandbox.buildLaunchEnv("read_only", "/tmp/workspace/repo", {
    HOME: "/Users/test",
    LANG: "en_CA.UTF-8",
    TERM: "xterm-256color",
    SECRET_TOKEN: "should-not-pass"
  });

  assert.equal(env.HERO_SANDBOX_PROFILE, "read_only");
  assert.equal(env.PWD, "/tmp/workspace/repo");
  assert.equal(env.HOME, "/Users/test");
  assert.equal(env.SECRET_TOKEN, undefined);
  assert.equal(env.HERO_NETWORK_ACCESS, "deny");
});
