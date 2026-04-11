import { WebClient } from "@slack/web-api";

import { loadHeroServerConfig } from "./config.js";
import { ensureSlackCanvasForSession, slackChannelCanvasUrl } from "./slackCanvas.js";
import { HeroStateStore } from "./stateStore.js";
import { normalizeTaskHomeLabel } from "./taskHome.js";
import { resolveBoundSlackCanvasId } from "./taskSource.js";
import type { SessionRecord } from "./types.js";

function isActiveSession(session: SessionRecord): boolean {
  return session.status !== "closed" && session.status !== "archived";
}

async function buildCanvasShareText(session: SessionRecord): Promise<{ text: string } | null> {
  if (session.taskConfig.homeKind !== "canvas") {
    return null;
  }
  const label = normalizeTaskHomeLabel(session.taskConfig.homeLabel);
  const canvasUrl = session.slackCanvas?.channelUrl || slackChannelCanvasUrl(session);
  const canvasId = resolveBoundSlackCanvasId(session);
  return {
    text: [
      "Re-sharing canvas for visibility.",
      `open: <${canvasUrl}|Open Slack canvas>`,
      ...(canvasId ? [`slack canvas id: \`${canvasId}\``] : []),
      `session: ${session.sessionId}`,
      `canvas: \`${label}\``,
      "storage: Slack canvas only"
    ].join("\n")
  };
}

async function main(): Promise<void> {
  const config = loadHeroServerConfig();
  const store = new HeroStateStore(config.hero.stateFile);
  await store.init();

  const client = new WebClient(config.slackBotToken);
  const activeChannelIds = [...new Set(store.listSessions().filter(isActiveSession).map((session) => session.channelId))].sort();
  const delivered: Array<{ channelId: string; sessionId: string; ts: string | null }> = [];

  for (const channelId of activeChannelIds) {
    let session = store.getActiveSessionByChannel(channelId);
    if (!session || session.taskConfig.homeKind !== "canvas") {
      continue;
    }
    const slackCanvas = await ensureSlackCanvasForSession(session, {
      apiCall: client.apiCall.bind(client)
    });
    if (slackCanvas) {
      session = await store.updateSession(session.sessionId, {
        slackCanvas
      });
    }
    const payload = await buildCanvasShareText(session);
    if (!payload) {
      continue;
    }
    const result = await client.chat.postMessage({
      channel: session.channelId,
      text: payload.text
    });
    delivered.push({
      channelId: session.channelId,
      sessionId: session.sessionId,
      ts: result.ts ?? null
    });
  }

  console.log(
    JSON.stringify(
      {
        shared: delivered.length,
        delivered
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
