import fs from "node:fs";
import path from "node:path";

export interface HeroSlackPolicy {
  progressUpdateMinIntervalMs: number;
  progressMessageMaxChars: number;
}

export const DEFAULT_HERO_SLACK_POLICY: HeroSlackPolicy = {
  progressUpdateMinIntervalMs: 20_000,
  progressMessageMaxChars: 3_200
};

export function loadHeroSlackPolicy(filePath: string): HeroSlackPolicy {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return parseHeroSlackPolicy(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ...DEFAULT_HERO_SLACK_POLICY };
    }
    throw error;
  }
}

export function resolveHeroSlackPolicyPath(baseDir: string): string {
  return path.resolve(baseDir, "config", "hero-slack-policy.yml");
}

export function parseHeroSlackPolicy(raw: string): HeroSlackPolicy {
  const policy: HeroSlackPolicy = { ...DEFAULT_HERO_SLACK_POLICY };
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const match = /^progress_update_min_interval_ms:\s*(\d+)\s*$/.exec(trimmed);
    if (match) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && value >= 0) {
        policy.progressUpdateMinIntervalMs = value;
      }
      continue;
    }
    const maxCharsMatch = /^progress_message_max_chars:\s*(\d+)\s*$/.exec(trimmed);
    if (maxCharsMatch) {
      const value = Number(maxCharsMatch[1]);
      if (Number.isFinite(value) && value >= 80) {
        policy.progressMessageMaxChars = value;
      }
    }
  }
  return policy;
}
