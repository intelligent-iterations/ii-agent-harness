import fs from "node:fs/promises";
import path from "node:path";

import { createId, nowIso } from "./utils.js";

export interface ContinuePromptRecord {
  id: string;
  text: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string;
}

interface ContinuePromptFile {
  prompts: ContinuePromptRecord[];
}

const EMPTY_PROMPTS: ContinuePromptFile = {
  prompts: []
};

export class ContinuePromptStore {
  constructor(private readonly filePath: string) {}

  async list(): Promise<ContinuePromptRecord[]> {
    const state = await this.read();
    return [...state.prompts].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  async rememberPrompt(text: string): Promise<ContinuePromptRecord> {
    const normalized = text.trim();
    if (!normalized) {
      throw new Error("Prompt text is required.");
    }
    const state = await this.read();
    const existing = state.prompts.find((prompt) => prompt.text === normalized);
    const timestamp = nowIso();
    if (existing) {
      existing.updatedAt = timestamp;
      existing.lastUsedAt = timestamp;
      await this.write(state);
      return existing;
    }
    const created: ContinuePromptRecord = {
      id: createId("continue_prompt"),
      text: normalized,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastUsedAt: timestamp
    };
    state.prompts.push(created);
    await this.write(state);
    return created;
  }

  private async read(): Promise<ContinuePromptFile> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ContinuePromptFile>;
      return {
        prompts: Array.isArray(parsed.prompts) ? parsed.prompts.filter(this.isPromptRecord) : []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      await this.write(EMPTY_PROMPTS);
      return { prompts: [] };
    }
  }

  private async write(state: ContinuePromptFile): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }

  private isPromptRecord(value: unknown): value is ContinuePromptRecord {
    if (!value || typeof value !== "object") {
      return false;
    }
    const candidate = value as Partial<ContinuePromptRecord>;
    return (
      typeof candidate.id === "string" &&
      typeof candidate.text === "string" &&
      typeof candidate.createdAt === "string" &&
      typeof candidate.updatedAt === "string" &&
      typeof candidate.lastUsedAt === "string"
    );
  }
}
