import assert from "node:assert/strict";
import test from "node:test";

import { createSupervisorLaunchdSpec, renderLaunchdPlist } from "../src/launchd.js";

test("launchd plist renders supervisor job", () => {
  const plist = renderLaunchdPlist(createSupervisorLaunchdSpec("/tmp/hero"));
  assert.match(plist, /com\.tmux-slack-hero\.supervisor/);
  assert.match(plist, /npm/);
  assert.match(plist, /supervisor/);
  assert.match(plist, /StartInterval/);
});
