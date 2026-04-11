import fs from "node:fs/promises";

import { WebClient } from "@slack/web-api";
import dotenv from "dotenv";

import { buildHeroManifest, buildHeroTestingManifest } from "./manifest.js";

dotenv.config();

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function envFilePath(): string {
  return process.env.HERO_ENV_FILE?.trim() || ".env";
}

function appVariant(): "primary" | "test" {
  return process.env.HERO_APP_VARIANT === "test" ? "test" : "primary";
}

function envKey(baseName: string): string {
  return appVariant() === "test" ? `HERO_TEST_${baseName}` : `HERO_${baseName}`;
}

function updateEnvText(source: string, values: Record<string, string>): string {
  const pending = new Map(Object.entries(values));
  const lines = source.split(/\r?\n/).map((line) => {
    const match = /^([A-Z0-9_]+)=.*$/.exec(line);
    if (!match) {
      return line;
    }
    const key = match[1];
    const next = pending.get(key);
    if (next === undefined) {
      return line;
    }
    pending.delete(key);
    return `${key}=${next}`;
  });
  for (const [key, value] of pending) {
    lines.push(`${key}=${value}`);
  }
  return lines.join("\n");
}

async function rotateConfigToken(refreshToken: string): Promise<{ token: string; refreshToken: string }> {
  const response = await fetch("https://slack.com/api/tooling.tokens.rotate", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      grant_type: "refresh_token"
    })
  });
  if (!response.ok) {
    throw new Error(`tooling.tokens.rotate failed: HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    ok?: boolean;
    error?: string;
    token?: string;
    refresh_token?: string;
  };
  if (!payload.ok || !payload.token) {
    throw new Error(`tooling.tokens.rotate failed: ${payload.error ?? "unknown error"}`);
  }
  return {
    token: payload.token,
    refreshToken: payload.refresh_token ?? refreshToken
  };
}

async function main(): Promise<void> {
  const variant = appVariant();
  const configToken = process.env[envKey("SLACK_APP_CONFIG_TOKEN")]?.trim();
  const refreshToken = process.env[envKey("SLACK_APP_CONFIG_REFRESH_TOKEN")]?.trim();
  const preferRefreshToken = process.env.HERO_APP_ROTATE_CONFIG_TOKEN === "1";
  if (!configToken && !refreshToken) {
    throw new Error(`Set ${envKey("SLACK_APP_CONFIG_TOKEN")} or ${envKey("SLACK_APP_CONFIG_REFRESH_TOKEN")}.`);
  }

  let resolvedConfigToken = configToken ?? "";
  let resolvedRefreshToken = refreshToken ?? "";
  if (!resolvedConfigToken && refreshToken) {
    const rotated = await rotateConfigToken(refreshToken);
    resolvedConfigToken = rotated.token;
    resolvedRefreshToken = rotated.refreshToken;
  } else if (preferRefreshToken && refreshToken) {
    const rotated = await rotateConfigToken(refreshToken);
    resolvedConfigToken = rotated.token;
    resolvedRefreshToken = rotated.refreshToken;
  }

  const client = new WebClient(resolvedConfigToken);
  const manifest = variant === "test" ? buildHeroTestingManifest() : buildHeroManifest();
  const appId = process.env[envKey("SLACK_APP_ID")]?.trim();

  const validate = await client.apps.manifest.validate({ app_id: appId, manifest });
  if (!validate.ok) {
    throw new Error(`apps.manifest.validate failed: ${validate.error ?? "unknown error"}`);
  }

  let resolvedAppId = appId;
  if (resolvedAppId) {
    const update = await client.apps.manifest.update({ app_id: resolvedAppId, manifest });
    if (!update.ok) {
      throw new Error(`apps.manifest.update failed: ${update.error ?? "unknown error"}`);
    }
  } else {
    const create = await client.apps.manifest.create({ manifest });
    if (!create.ok || !create.app_id) {
      throw new Error(`apps.manifest.create failed: ${create.error ?? "unknown error"}`);
    }
    resolvedAppId = create.app_id;
  }

  if (process.argv.includes("--write-env")) {
    let current = "";
    try {
      current = await fs.readFile(envFilePath(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    const updated = updateEnvText(current, {
      [envKey("SLACK_APP_ID")]: resolvedAppId,
      [envKey("SLACK_APP_CONFIG_TOKEN")]: resolvedConfigToken,
      ...(resolvedRefreshToken ? { [envKey("SLACK_APP_CONFIG_REFRESH_TOKEN")]: resolvedRefreshToken } : {})
    });
    await fs.writeFile(envFilePath(), updated.endsWith("\n") ? updated : `${updated}\n`, "utf8");
  }

  console.log(
    [
      `variant=${variant}`,
      `manifest=${appId ? "updated" : "created"}`,
      `app_id=${resolvedAppId}`,
      `socket_mode=${manifest.settings?.socket_mode_enabled ? "enabled" : "disabled"}`,
      `slash_command=${manifest.features?.slash_commands?.[0]?.command ?? ""}`
    ].join("\n")
  );
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
