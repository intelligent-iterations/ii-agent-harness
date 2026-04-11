import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { SessionTaskConfig } from "./types.js";

export type TaskHomeStatus = "active" | "queued" | "blocked" | "completed";

export interface TaskHomeTask {
  id: string;
  title: string;
  status: TaskHomeStatus;
  detail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskHomeState {
  version: 1;
  kind: "canvas";
  label: string;
  createdAt: string;
  updatedAt: string;
  tasks: TaskHomeTask[];
}

export interface TaskHomePaths {
  dir: string;
  markdownPath: string;
  statePath: string;
  markdownUri: string;
  stateUri: string;
  slug: string;
}

export interface EnsuredTaskHome {
  created: boolean;
  state: TaskHomeState;
  paths: TaskHomePaths;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function normalizeTaskHomeLabel(label: string | null | undefined): string {
  const trimmed = (label ?? "").trim();
  return trimmed || "Hero Tasks";
}

export function slugifyTaskHomeLabel(label: string): string {
  const normalized = normalizeTaskHomeLabel(label).toLowerCase();
  const base = normalized
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/g, "")
    .replace(/-+$/g, "");
  const slug = (base || "hero-tasks").slice(0, 80).replace(/-+$/g, "");
  return slug || "hero-tasks";
}

export function taskHomePaths(cwd: string, label: string): TaskHomePaths {
  const slug = slugifyTaskHomeLabel(label);
  const dir = path.join(cwd, ".hero", "canvases");
  return {
    dir,
    markdownPath: path.join(dir, `${slug}.md`),
    statePath: path.join(dir, `${slug}.json`),
    markdownUri: `hero-task://canvas/${slug}.md`,
    stateUri: `hero-task://canvas/${slug}.json`,
    slug
  };
}

export function renderTaskHomeMarkdown(state: TaskHomeState): string {
  const sections: TaskHomeStatus[] = ["active", "queued", "blocked", "completed"];
  const lines = [
    `# ${state.label}`,
    "",
    "_Managed by tmux-slack-hero task home MCP server._",
    "",
    `Updated: ${state.updatedAt}`,
    ""
  ];

  for (const status of sections) {
    lines.push(`## ${status[0]!.toUpperCase()}${status.slice(1)}`);
    const tasks = state.tasks.filter((task) => task.status === status);
    if (tasks.length === 0) {
      lines.push("- None");
      lines.push("");
      continue;
    }
    for (const task of tasks) {
      lines.push(`- [${task.id}] ${task.title}`);
      if (task.detail) {
        for (const detailLine of task.detail.split("\n")) {
          lines.push(`  ${detailLine}`);
        }
      }
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

export function createTaskHomeState(
  label: string,
  tasks: TaskHomeTask[] = [],
  timestamp: string = nowIso()
): TaskHomeState {
  return {
    version: 1,
    kind: "canvas",
    label: normalizeTaskHomeLabel(label),
    createdAt: timestamp,
    updatedAt: timestamp,
    tasks
  };
}

export function parseTaskHomeMarkdown(markdown: string, fallbackLabel: string): TaskHomeState {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const label = normalizeTaskHomeLabel(lines.find((line) => line.startsWith("# "))?.slice(2) ?? fallbackLabel);
  const now = nowIso();
  const tasks: TaskHomeTask[] = [];
  let status: TaskHomeStatus | null = null;
  let currentTask: TaskHomeTask | null = null;

  const flushCurrentTask = () => {
    if (currentTask) {
      currentTask.detail = currentTask.detail?.trim() || null;
      tasks.push(currentTask);
      currentTask = null;
    }
  };

  for (const line of lines) {
    const sectionMatch = /^##\s+(Active|Queued|Blocked|Completed)\s*$/.exec(line.trim());
    if (sectionMatch) {
      flushCurrentTask();
      status = sectionMatch[1]!.toLowerCase() as TaskHomeStatus;
      continue;
    }
    if (!status) {
      continue;
    }
    const taskMatch = /^-\s+\[([^\]]+)\]\s+(.+?)\s*$/.exec(line);
    if (taskMatch) {
      flushCurrentTask();
      currentTask = {
        id: taskMatch[1]!.trim(),
        title: taskMatch[2]!.trim(),
        status,
        detail: null,
        createdAt: now,
        updatedAt: now
      };
      continue;
    }
    if (!currentTask) {
      continue;
    }
    if (/^\s{2,}\S/.test(line)) {
      currentTask.detail = currentTask.detail ? `${currentTask.detail}\n${line.trim()}` : line.trim();
      continue;
    }
    if (!line.trim()) {
      continue;
    }
    flushCurrentTask();
  }
  flushCurrentTask();

  return {
    version: 1,
    kind: "canvas",
    label,
    createdAt: now,
    updatedAt: now,
    tasks
  };
}

export async function writeTaskHomeState(cwd: string, state: TaskHomeState): Promise<EnsuredTaskHome> {
  const paths = taskHomePaths(cwd, state.label);
  await writeTaskHome(state, paths);
  return {
    created: false,
    state,
    paths
  };
}

async function writeTaskHome(state: TaskHomeState, paths: TaskHomePaths): Promise<void> {
  await fs.mkdir(paths.dir, { recursive: true });
  await fs.writeFile(paths.statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
  await fs.writeFile(paths.markdownPath, renderTaskHomeMarkdown(state), "utf8");
}

export async function loadTaskHome(cwd: string, label: string): Promise<EnsuredTaskHome | null> {
  const normalizedLabel = normalizeTaskHomeLabel(label);
  const paths = taskHomePaths(cwd, normalizedLabel);
  try {
    const raw = await fs.readFile(paths.statePath, "utf8");
    const state = JSON.parse(raw) as TaskHomeState;
    return {
      created: false,
      state,
      paths
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function ensureTaskHome(cwd: string, taskConfig: SessionTaskConfig): Promise<EnsuredTaskHome | null> {
  if (taskConfig.homeKind !== "canvas" || !taskConfig.autoCreateHome) {
    return null;
  }
  const label = normalizeTaskHomeLabel(taskConfig.homeLabel);
  const existing = await loadTaskHome(cwd, label);
  if (existing) {
    return existing;
  }

  const createdAt = nowIso();
  const state = createTaskHomeState(label, [], createdAt);
  const paths = taskHomePaths(cwd, label);
  await writeTaskHome(state, paths);
  return {
    created: true,
    state,
    paths
  };
}

export async function prepareTaskHomeForSessionStart(cwd: string, taskConfig: SessionTaskConfig): Promise<EnsuredTaskHome | null> {
  return ensureTaskHome(cwd, taskConfig);
}

export async function listTaskHomes(cwd: string): Promise<EnsuredTaskHome[]> {
  const dir = path.join(cwd, ".hero", "canvases");
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const homes: EnsuredTaskHome[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }
      const statePath = path.join(dir, entry.name);
      const raw = await fs.readFile(statePath, "utf8");
      const state = JSON.parse(raw) as TaskHomeState;
      homes.push({
        created: false,
        state,
        paths: taskHomePaths(cwd, state.label)
      });
    }
    return homes.sort((a, b) => a.state.label.localeCompare(b.state.label));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

export async function writeTask(
  cwd: string,
  label: string,
  input: {
    id?: string;
    title: string;
    status?: TaskHomeStatus;
    detail?: string | null;
  }
): Promise<EnsuredTaskHome> {
  const ensured =
    (await loadTaskHome(cwd, label)) ??
    (await ensureTaskHome(cwd, {
      provider: "mcp",
      homeKind: "canvas",
      homeLabel: label,
      autoCreateHome: true
    }));
  if (!ensured) {
    throw new Error("Canvas task home is not configured.");
  }
  const timestamp = nowIso();
  const existing = input.id ? ensured.state.tasks.find((task) => task.id === input.id) : null;
  if (existing) {
    existing.title = input.title.trim() || existing.title;
    existing.status = input.status ?? existing.status;
    existing.detail = input.detail?.trim() || null;
    existing.updatedAt = timestamp;
  } else {
    ensured.state.tasks.push({
      id: input.id?.trim() || randomUUID(),
      title: input.title.trim(),
      status: input.status ?? "queued",
      detail: input.detail?.trim() || null,
      createdAt: timestamp,
      updatedAt: timestamp
    });
  }
  ensured.state.updatedAt = timestamp;
  await writeTaskHome(ensured.state, ensured.paths);
  return ensured;
}

export async function setTaskStatus(cwd: string, label: string, id: string, status: TaskHomeStatus): Promise<EnsuredTaskHome> {
  const ensured = await loadTaskHome(cwd, label);
  if (!ensured) {
    throw new Error(`Unknown canvas: ${label}`);
  }
  const task = ensured.state.tasks.find((item) => item.id === id);
  if (!task) {
    throw new Error(`Unknown task id: ${id}`);
  }
  task.status = status;
  task.updatedAt = nowIso();
  ensured.state.updatedAt = task.updatedAt;
  await writeTaskHome(ensured.state, ensured.paths);
  return ensured;
}
