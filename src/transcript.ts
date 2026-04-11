import fs from "node:fs/promises";
import path from "node:path";

import type { SessionRecord, TmuxCaptureChunk } from "./types.js";

const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SECRET_PATTERNS = [
  /(xox[baprs]-[A-Za-z0-9-]+)/g,
  /(gho_[A-Za-z0-9]+)/g,
  /(sk-[A-Za-z0-9]+)/g
];

export interface StoredTranscriptChunk {
  ts: string;
  sessionId: string;
  rawText: string;
  normalizedText: string;
  nextCursorPaneLine: number;
}

export class TranscriptStore {
  constructor(private readonly baseDir: string) {}

  async appendChunks(session: SessionRecord, chunks: TmuxCaptureChunk[]): Promise<StoredTranscriptChunk[]> {
    const stored: StoredTranscriptChunk[] = [];
    for (const chunk of chunks) {
      const entry: StoredTranscriptChunk = {
        ts: new Date().toISOString(),
        sessionId: session.sessionId,
        rawText: chunk.text,
        normalizedText: normalizeTranscriptText(chunk.text),
        nextCursorPaneLine: chunk.nextCursor.paneLine
      };
      const filePath = this.resolveTranscriptPath(session.sessionId);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
      stored.push(entry);
    }
    return stored;
  }

  async readNormalizedTranscript(sessionId: string): Promise<string[]> {
    try {
      const raw = await fs.readFile(this.resolveTranscriptPath(sessionId), "utf8");
      return raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as StoredTranscriptChunk)
        .map((entry) => entry.normalizedText);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  async clear(sessionId: string): Promise<void> {
    try {
      await fs.unlink(this.resolveTranscriptPath(sessionId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
  }

  resolveTranscriptPath(sessionId: string): string {
    return path.join(this.baseDir, "transcripts", `${sessionId}.jsonl`);
  }
}

export function normalizeTranscriptText(input: string): string {
  let text = input.replace(ANSI_PATTERN, "");
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "[REDACTED]");
  }
  return text.replace(/\r/g, "").trimEnd();
}
