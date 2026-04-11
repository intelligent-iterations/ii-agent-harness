import type { HeroConfig, SessionRecord } from "./types.js";
import { HeroStateStore } from "./stateStore.js";
import { RuntimeRegistry } from "./runtime.js";
import { nowIso } from "./utils.js";

export interface SupervisorResult {
  healthy: string[];
  degraded: string[];
  archived: string[];
}

export class HeroSupervisor {
  constructor(
    private readonly config: HeroConfig,
    private readonly store: HeroStateStore,
    private readonly runtimeRegistry: RuntimeRegistry
  ) {}

  async runOnce(): Promise<SupervisorResult> {
    const result: SupervisorResult = {
      healthy: [],
      degraded: [],
      archived: []
    };

    for (const session of this.store.listSessions()) {
      if (session.status === "closed" || session.status === "archived") {
        continue;
      }

      if (this.shouldArchive(session)) {
        await this.store.setStatus(session.sessionId, "archived");
        result.archived.push(session.sessionId);
        continue;
      }

      const runtime = this.runtimeRegistry.get(session.runtime);
      const heartbeat = await runtime.heartbeat(session);
      if (heartbeat.healthy) {
        const recovered = session.status === "degraded" || session.status === "error" || session.runtimeCrashNotifiedAt !== null;
        await this.store.updateSession(session.sessionId, {
          heartbeat: {
            ...session.heartbeat,
            lastTmuxSeenAt: heartbeat.observedAt,
            lastProcessSeenAt: heartbeat.observedAt,
            heartbeatFailCount: 0
          },
          status: session.status === "creating" ? "ready" : session.status === "running" ? "running" : "idle",
          lastError: null,
          runtimeCrashNotifiedAt: null,
          recoveryCount: recovered ? session.recoveryCount + 1 : session.recoveryCount
        });
        result.healthy.push(session.sessionId);
        continue;
      }

      const failCount = session.heartbeat.heartbeatFailCount + 1;
      await this.store.updateSession(session.sessionId, {
        status: "degraded",
        lastError: heartbeat.detail,
        heartbeat: {
          ...session.heartbeat,
          heartbeatFailCount: failCount
        }
      });
      result.degraded.push(session.sessionId);
    }

    return result;
  }

  private shouldArchive(session: SessionRecord): boolean {
    if (!session.retentionExpiresAt) {
      return false;
    }
    return new Date(session.retentionExpiresAt).getTime() + this.config.retentionGraceMs <= Date.now();
  }
}

export function formatSupervisorSummary(result: SupervisorResult): string {
  return [
    `healthy=${result.healthy.length}`,
    `degraded=${result.degraded.length}`,
    `archived=${result.archived.length}`,
    `observed_at=${nowIso()}`
  ].join("\n");
}
