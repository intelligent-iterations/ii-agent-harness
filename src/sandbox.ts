import fs from "node:fs";
import path from "node:path";

import type { HeroConfig, SandboxProfile, SandboxProfileId } from "./types.js";

export class SandboxPolicyEngine {
  constructor(private readonly config: HeroConfig) {}

  getProfile(profileId: SandboxProfileId): SandboxProfile {
    const profile = this.config.sandboxProfiles.get(profileId);
    if (!profile) {
      throw new Error(`Unknown sandbox profile: ${profileId}`);
    }
    return profile;
  }

  validateRepo(requestedPath: string): string {
    const resolved = path.resolve(requestedPath);
    for (const repoRoot of this.config.repoRoots.values()) {
      const root = path.resolve(repoRoot);
      if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) {
        return resolved;
      }
    }
    throw new Error(`Path is outside allowed repo roots: ${requestedPath}`);
  }

  buildLaunchEnv(profileId: SandboxProfileId, cwd: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const profile = this.getProfile(profileId);
    const env: Record<string, string> = {
      PATH: profile.pathEntries.join(":"),
      PWD: cwd,
      HERO_SANDBOX_PROFILE: profile.id
    };

    for (const key of profile.envAllowlist) {
      const value = baseEnv[key];
      if (value) {
        env[key] = value;
      }
    }

    if (profile.networkAccess === "deny") {
      env.HERO_NETWORK_ACCESS = "deny";
    }

    return env;
  }
}

export function createDefaultSandboxProfiles(defaultShell: string): Map<SandboxProfileId, SandboxProfile> {
  const discoveredToolDirs = new Set<string>();
  for (const tool of ["codex", "claude", "tmux", "node", "npm", "npx"]) {
    for (const dir of (process.env.PATH ?? "").split(":").filter(Boolean)) {
      if (fs.existsSync(path.join(dir, tool))) {
        discoveredToolDirs.add(dir);
      }
    }
  }
  const basePath = [...new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin", path.dirname(defaultShell), ...discoveredToolDirs])];
  return new Map<SandboxProfileId, SandboxProfile>([
    [
      "read_only",
      {
        id: "read_only",
        allowWrite: false,
        allowShell: false,
        networkAccess: "deny",
        pathEntries: basePath,
        envAllowlist: ["HOME", "LANG", "TERM"]
      }
    ],
    [
      "repo_write",
      {
        id: "repo_write",
        allowWrite: true,
        allowShell: false,
        networkAccess: "inherit",
        pathEntries: basePath,
        envAllowlist: ["HOME", "LANG", "TERM"]
      }
    ],
    [
      "repo_write_with_shell",
      {
        id: "repo_write_with_shell",
        allowWrite: true,
        allowShell: true,
        networkAccess: "inherit",
        pathEntries: basePath,
        envAllowlist: ["HOME", "LANG", "TERM"]
      }
    ],
    [
      "operator",
      {
        id: "operator",
        allowWrite: true,
        allowShell: true,
        networkAccess: "inherit",
        pathEntries: basePath,
        envAllowlist: ["HOME", "LANG", "TERM", "USER", "LOGNAME"]
      }
    ]
  ]);
}
