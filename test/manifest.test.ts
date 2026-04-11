import assert from "node:assert/strict";
import test from "node:test";

import { buildHeroManifest, buildHeroTestingManifest } from "../src/manifest.js";

test("hero manifest provisions /hero command", () => {
  const manifest = buildHeroManifest();
  const botScopes = (manifest.oauth_config?.scopes?.bot ?? []) as string[];
  assert.equal(manifest.features?.slash_commands?.[0]?.command, "/hero");
  assert.equal(manifest.settings?.socket_mode_enabled, true);
  assert.deepEqual(botScopes.includes("channels:join"), true);
  assert.deepEqual(botScopes.includes("channels:read"), true);
  assert.deepEqual(botScopes.includes("canvases:read"), true);
  assert.deepEqual(botScopes.includes("canvases:write"), true);
  assert.deepEqual(botScopes.includes("files:read"), true);
  assert.deepEqual(botScopes.includes("files:write"), true);
  assert.deepEqual(botScopes.includes("groups:history"), true);
  assert.deepEqual(botScopes.includes("groups:read"), true);
  assert.deepEqual(manifest.settings?.event_subscriptions?.bot_events?.includes("message.groups"), true);
});

test("hero testing manifest provisions /hero-test command", () => {
  const manifest = buildHeroTestingManifest();

  assert.equal(manifest.display_information?.name, "tmux-slack-hero-test");
  assert.equal(manifest.features?.bot_user?.display_name, "tmux Hero Test");
  assert.equal(manifest.features?.slash_commands?.[0]?.command, "/hero-test");
  assert.equal(manifest.settings?.socket_mode_enabled, true);
});
