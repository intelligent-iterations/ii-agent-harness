import crypto from "node:crypto";

export function nowIso(): string {
  return new Date().toISOString();
}

export function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function toTmuxSessionName(input: { teamId: string; channelId: string; threadTs: string }): string {
  const sanitizedThread = input.threadTs.replace(/\./g, "_");
  return `hero_${input.teamId}_${input.channelId}_${sanitizedThread}`;
}
