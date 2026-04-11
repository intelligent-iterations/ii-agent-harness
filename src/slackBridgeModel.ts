import path from "node:path";

import type { RuntimeId, RuntimeSlackImage, RuntimeSlackVideo, SandboxProfileId, SessionTaskConfig, TaskHomeKind } from "./types.js";

export interface ParsedContinueArgs {
  message: string;
  hours: number | null;
  intervalMs: number | null;
  cancel: boolean;
  inspect: boolean;
  extendHours: number | null;
  shortenHours: number | null;
}

export interface ParsedRuntimeSlackEventPayload {
  kind: "progress" | "final";
  text: string;
  images: RuntimeSlackImage[];
  videos: RuntimeSlackVideo[];
}

export interface ParsedSlackCanvasUrl {
  teamId: string;
  canvasId: string;
}

export interface HeroControlSelectionInput {
  selectedRepoPath: string;
  subpath: string;
  runtime: string;
  sandboxProfile: string;
  taskHomeKind: string;
  existingTaskHomeLabel: string;
  taskHomeLabel: string;
  defaultRuntime: RuntimeId;
}

export interface HeroControlSelection {
  repoPath: string;
  cwd: string;
  label: string;
  runtime: RuntimeId;
  sandboxProfile: SandboxProfileId;
  taskConfig: SessionTaskConfig;
}

export function parsePositiveNumberFlag(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid value for ${flag}: ${value ?? "missing"}`);
  }
  return parsed;
}

export function parseContinueArgs(parts: string[]): ParsedContinueArgs {
  const messageParts: string[] = [];
  let hours: number | null = null;
  let intervalMs: number | null = null;
  let cancel = false;
  let inspect = false;
  let extendHours: number | null = null;
  let shortenHours: number | null = null;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    if (part === "--cancel") {
      cancel = true;
      continue;
    }
    if (part === "--inspect" || part === "--status") {
      inspect = true;
      continue;
    }
    if (part === "--hours") {
      hours = parsePositiveNumberFlag(parts[i + 1], "--hours");
      i += 1;
      continue;
    }
    if (part === "--extend-hours") {
      extendHours = parsePositiveNumberFlag(parts[i + 1], "--extend-hours");
      i += 1;
      continue;
    }
    if (part === "--shorten-hours") {
      shortenHours = parsePositiveNumberFlag(parts[i + 1], "--shorten-hours");
      i += 1;
      continue;
    }
    if (part === "--interval-hours") {
      intervalMs = parsePositiveNumberFlag(parts[i + 1], "--interval-hours") * 60 * 60 * 1_000;
      i += 1;
      continue;
    }
    if (part === "--interval-minutes") {
      intervalMs = parsePositiveNumberFlag(parts[i + 1], "--interval-minutes") * 60 * 1_000;
      i += 1;
      continue;
    }
    messageParts.push(part);
  }

  if ((hours === null) !== (intervalMs === null)) {
    throw new Error("Use `--hours` together with `--interval-hours` or `--interval-minutes`.");
  }
  if (extendHours !== null && shortenHours !== null) {
    throw new Error("Use either `--extend-hours` or `--shorten-hours`, not both.");
  }
  const managementFlagCount = [cancel, inspect, extendHours !== null, shortenHours !== null].filter(Boolean).length;
  if (managementFlagCount > 1) {
    throw new Error("Use only one of `--cancel`, `--inspect`, `--extend-hours`, or `--shorten-hours` at a time.");
  }
  if ((extendHours !== null || shortenHours !== null) && (hours !== null || intervalMs !== null)) {
    throw new Error("Use `--extend-hours` or `--shorten-hours` without `--hours` scheduling flags.");
  }

  return {
    message: messageParts.join(" ").trim() || "continue",
    hours,
    intervalMs,
    cancel,
    inspect,
    extendHours,
    shortenHours
  };
}

export function parseSlackCanvasUrl(text: string): ParsedSlackCanvasUrl | null {
  const trimmed = text.trim();
  const wrapped = /^<([^|>]+)(?:\|[^>]+)?>$/.exec(trimmed);
  const candidate = wrapped?.[1] ?? trimmed;
  const match = /^https:\/\/[^/\s]+\/docs\/([A-Z0-9]+)\/(F[A-Z0-9]+)\/?$/i.exec(candidate);
  if (!match) {
    return null;
  }
  return {
    teamId: match[1]!.trim(),
    canvasId: match[2]!.trim()
  };
}

export function resolveRepoSelection(repoPath: string, subpathRaw: string): { label: string; cwd: string } {
  const baseCwd = path.resolve(repoPath.trim());
  const subpath = subpathRaw.trim();
  if (!subpath) {
    return { label: path.basename(baseCwd), cwd: baseCwd };
  }
  if (path.isAbsolute(subpath)) {
    throw new Error("Repo subpath must be relative.");
  }
  const cwd = path.resolve(baseCwd, subpath);
  if (cwd !== baseCwd && !cwd.startsWith(`${baseCwd}${path.sep}`)) {
    throw new Error("Repo subpath must stay inside the selected repo.");
  }
  return { label: path.basename(baseCwd), cwd };
}

export function parseRuntimeSlackEventPayload(payload: unknown): ParsedRuntimeSlackEventPayload | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const kind = (payload as { kind?: unknown }).kind;
  const text = (payload as { text?: unknown }).text;
  const images = parseRuntimeSlackImages((payload as { images?: unknown }).images);
  const videos = parseRuntimeSlackVideos((payload as { videos?: unknown }).videos);
  if ((kind !== "progress" && kind !== "final") || typeof text !== "string" || images === null || videos === null) {
    return null;
  }
  const normalized = text.trim();
  if (kind === "progress" && (!normalized || images.length > 0 || videos.length > 0)) {
    return null;
  }
  if (kind === "final" && !normalized && images.length === 0 && videos.length === 0) {
    return null;
  }
  return {
    kind,
    text: normalized.slice(0, 12_000),
    images,
    videos
  };
}

function parseRuntimeSlackImages(value: unknown): RuntimeSlackImage[] | null {
  return parseRuntimeSlackMedia(value, "Attached image");
}

function parseRuntimeSlackVideos(value: unknown): RuntimeSlackVideo[] | null {
  return parseRuntimeSlackMedia(value, "Attached video");
}

function parseRuntimeSlackMedia<T extends RuntimeSlackImage | RuntimeSlackVideo>(
  value: unknown,
  defaultAlt: string
): T[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 8) {
    return null;
  }
  const media: T[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") {
      return null;
    }
    const pathValue = normalizeOptionalString((entry as { path?: unknown }).path);
    const urlValue = normalizeOptionalString((entry as { url?: unknown }).url);
    if ((pathValue ? 1 : 0) + (urlValue ? 1 : 0) !== 1) {
      return null;
    }
    if (pathValue && !path.isAbsolute(pathValue)) {
      return null;
    }
    if (urlValue && !/^https?:\/\//i.test(urlValue)) {
      return null;
    }
    const title = normalizeOptionalString((entry as { title?: unknown }).title)?.slice(0, 200) ?? null;
    const alt = (normalizeOptionalString((entry as { alt?: unknown }).alt) ?? title ?? defaultAlt).slice(0, 200);
    media.push({
      path: pathValue ?? null,
      url: urlValue ?? null,
      title,
      alt
    } as T);
  }
  return media;
}

function normalizeOptionalString(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized ? normalized : null;
}

export function parseHeroControlSelection(input: HeroControlSelectionInput): HeroControlSelection {
  const repoPath = input.selectedRepoPath.trim();
  if (!repoPath) {
    throw new Error("Choose a repo.");
  }

  const runtime = parseRuntimeId(input.runtime.trim() || input.defaultRuntime);
  const sandboxProfile = parseSandboxProfileId(input.sandboxProfile.trim() || "operator");
  const taskHomeKind = parseTaskHomeKind(input.taskHomeKind.trim() || "canvas");
  const existingTaskHomeLabel = input.existingTaskHomeLabel.trim() === "__none__" ? "" : input.existingTaskHomeLabel.trim();
  const taskHomeLabel = (existingTaskHomeLabel || input.taskHomeLabel.trim()) || (taskHomeKind === "canvas" ? "Hero Tasks" : "");
  const resolved = resolveRepoSelection(repoPath, input.subpath);

  return {
    repoPath,
    cwd: resolved.cwd,
    label: resolved.label,
    runtime,
    sandboxProfile,
    taskConfig: {
      provider: "mcp",
      homeKind: taskHomeKind,
      homeLabel: taskHomeKind === "none" ? null : taskHomeLabel,
      autoCreateHome: taskHomeKind === "canvas"
    }
  };
}

const SUPPORTED_RUNTIME_IDS: RuntimeId[] = ["claude-code", "codex", "operator-shell"];

export function parseRuntimeId(value: string): RuntimeId {
  if (SUPPORTED_RUNTIME_IDS.includes(value as RuntimeId)) {
    return value as RuntimeId;
  }
  throw new Error(`Unsupported runtime: ${value}`);
}

export function parseSandboxProfileId(value: string): SandboxProfileId {
  if (value === "read_only" || value === "repo_write" || value === "repo_write_with_shell" || value === "operator") {
    return value;
  }
  throw new Error(`Unsupported sandbox profile: ${value}`);
}

export function parseTaskHomeKind(value: string): TaskHomeKind {
  if (value === "canvas" || value === "none") {
    return value;
  }
  throw new Error(`Unsupported task home: ${value}`);
}
