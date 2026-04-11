import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { SessionRecord } from "./types.js";

export interface AuditSessionSummary {
  sessionId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  runtime: string;
  ownerUserId: string;
  status: string;
  createdAt: string;
  lastMessageAt: string | null;
  messageCount: number;
}

export interface AuditMessageRow {
  id: string;
  sessionId: string;
  traceId: string;
  spanId: string;
  direction: "input" | "output" | "system";
  role: "user" | "assistant" | "system";
  body: string;
  createdAt: string;
  metadataJson: string;
}

export interface AuditSpanRow {
  spanId: string;
  traceId: string;
  parentSpanId: string | null;
  sessionId: string;
  name: string;
  kind: string;
  startTime: string;
  endTime: string;
  attributesJson: string;
}

export interface AuditEventInput {
  session: SessionRecord;
  name: string;
  kind: string;
  body?: string;
  direction?: "input" | "output" | "system";
  role?: "user" | "assistant" | "system";
  parentSpanId?: string | null;
  attributes?: Record<string, string | number | boolean | null>;
}

function createTraceId(): string {
  return randomUUID().replace(/-/g, "");
}

function createSpanId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 16);
}

export class AuditDatabase {
  private db: DatabaseSync | null = null;

  constructor(private readonly dbPath: string) {}

  init(): void {
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS audited_sessions (
        session_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        runtime TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS spans (
        span_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        session_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        attributes_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        role TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session_created_at ON messages(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_spans_session_start_time ON spans(session_id, start_time);
    `);
  }

  ensureSession(session: SessionRecord): string {
    const db = this.requireDb();
    const existing = db
      .prepare("SELECT trace_id FROM audited_sessions WHERE session_id = ?")
      .get(session.sessionId) as { trace_id: string } | undefined;
    const traceId = existing?.trace_id ?? createTraceId();

    db.prepare(`
      INSERT INTO audited_sessions (
        session_id, trace_id, team_id, channel_id, thread_ts, runtime, owner_user_id, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        status = excluded.status,
        updated_at = excluded.updated_at
    `).run(
      session.sessionId,
      traceId,
      session.teamId,
      session.channelId,
      session.threadTs,
      session.runtime,
      session.ownerUserId,
      session.status,
      session.createdAt,
      session.updatedAt
    );

    return traceId;
  }

  recordEvent(input: AuditEventInput): { traceId: string; spanId: string } {
    const db = this.requireDb();
    const traceId = this.ensureSession(input.session);
    const spanId = createSpanId();
    const now = new Date().toISOString();
    const attributes = {
      "messaging.system": "slack",
      "messaging.destination.name": input.session.channelId,
      "session.thread_ts": input.session.threadTs,
      "hero.runtime": input.session.runtime,
      ...input.attributes
    };

    db.prepare(`
      INSERT INTO spans (
        span_id, trace_id, parent_span_id, session_id, name, kind, start_time, end_time, attributes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      spanId,
      traceId,
      input.parentSpanId ?? null,
      input.session.sessionId,
      input.name,
      input.kind,
      now,
      now,
      JSON.stringify(attributes)
    );

    if (input.body) {
      db.prepare(`
        INSERT INTO messages (
          id, session_id, trace_id, span_id, direction, role, body, created_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        input.session.sessionId,
        traceId,
        spanId,
        input.direction ?? "system",
        input.role ?? "system",
        input.body,
        now,
        JSON.stringify(attributes)
      );
    }

    return { traceId, spanId };
  }

  listSessions(): AuditSessionSummary[] {
    const db = this.requireDb();
    return db.prepare(`
      SELECT
        s.session_id as sessionId,
        s.team_id as teamId,
        s.channel_id as channelId,
        s.thread_ts as threadTs,
        s.runtime as runtime,
        s.owner_user_id as ownerUserId,
        s.status as status,
        s.created_at as createdAt,
        MAX(m.created_at) as lastMessageAt,
        COUNT(m.id) as messageCount
      FROM audited_sessions s
      LEFT JOIN messages m ON m.session_id = s.session_id
      GROUP BY s.session_id
      ORDER BY COALESCE(MAX(m.created_at), s.created_at) DESC
    `).all() as unknown as AuditSessionSummary[];
  }

  listMessages(sessionId: string): AuditMessageRow[] {
    const db = this.requireDb();
    return db.prepare(`
      SELECT
        id as id,
        session_id as sessionId,
        trace_id as traceId,
        span_id as spanId,
        direction as direction,
        role as role,
        body as body,
        created_at as createdAt,
        metadata_json as metadataJson
      FROM messages
      WHERE session_id = ?
      ORDER BY created_at ASC, id ASC
    `).all(sessionId) as unknown as AuditMessageRow[];
  }

  listSpans(sessionId: string): AuditSpanRow[] {
    const db = this.requireDb();
    return db.prepare(`
      SELECT
        span_id as spanId,
        trace_id as traceId,
        parent_span_id as parentSpanId,
        session_id as sessionId,
        name as name,
        kind as kind,
        start_time as startTime,
        end_time as endTime,
        attributes_json as attributesJson
      FROM spans
      WHERE session_id = ?
      ORDER BY start_time ASC, span_id ASC
    `).all(sessionId) as unknown as AuditSpanRow[];
  }

  resolvePath(): string {
    return path.resolve(this.dbPath);
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new Error("Audit database not initialized.");
    }
    return this.db;
  }
}
