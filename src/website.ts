import http from "node:http";

import { AuditDatabase } from "./auditDb.js";
import type { ContinuePromptRecord } from "./continuePromptStore.js";
import { resolveSessionByViewerToken, sessionCanvasViewerPath, sessionViewerPath } from "./sessionAccess.js";
import { buildSessionTaskSource, describeSessionTaskSource, resolveBoundSlackCanvasId } from "./taskSource.js";
import { readBoundSlackCanvas } from "./taskCanvasSync.js";
import type { SessionRecord } from "./types.js";

function escapeHtmlServer(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderCanvasHtml(input: {
  sessionId: string;
  label: string;
  markdown: string;
  backUrl: string;
}): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtmlServer(input.label)} · tmux-slack-hero canvas</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #09111f;
        --panel: rgba(10, 16, 28, 0.92);
        --line: rgba(151, 176, 210, 0.18);
        --text: #edf3ff;
        --muted: #92a3c0;
        --accent: #66d9ef;
        --mono: "IBM Plex Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
        --sans: "Söhne", "Inter", "Segoe UI", sans-serif;
      }
      body {
        margin: 0;
        padding: 24px;
        color: var(--text);
        font-family: var(--sans);
        background:
          radial-gradient(circle at top left, rgba(102, 217, 239, 0.12), transparent 26%),
          linear-gradient(180deg, #08101c 0%, #0b1324 45%, #09111f 100%);
      }
      .panel {
        max-width: 1100px;
        margin: 0 auto;
        border: 1px solid var(--line);
        border-radius: 24px;
        padding: 24px;
        background: var(--panel);
      }
      .eyebrow {
        margin: 0 0 10px;
        color: var(--accent);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.18em;
        text-transform: uppercase;
      }
      h1, p {
        margin: 0;
      }
      .meta {
        display: grid;
        gap: 8px;
        margin: 18px 0 22px;
        color: var(--muted);
        font-size: 14px;
      }
      pre {
        margin: 0;
        white-space: pre-wrap;
        word-break: break-word;
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 18px;
        background: rgba(6, 12, 22, 0.95);
        color: var(--text);
        font-family: var(--mono);
        line-height: 1.6;
      }
      a { color: var(--accent); }
    </style>
  </head>
  <body>
    <main class="panel">
      <p class="eyebrow">Canvas View</p>
      <h1>${escapeHtmlServer(input.label)}</h1>
      <div class="meta">
        <div>session: <code>${escapeHtmlServer(input.sessionId)}</code></div>
        <div><a href="${escapeHtmlServer(input.backUrl)}">Back to session</a></div>
      </div>
      <pre>${escapeHtmlServer(input.markdown)}</pre>
    </main>
  </body>
</html>`;
}

function renderSharedSessionHtml(input: {
  session: SessionRecord;
  executionUrl: string;
  canvasUrl: string | null;
  messages: Array<{ role: string; direction: string; createdAt: string; body: string }>;
  transcriptText: string;
}): string {
  const taskSource = describeSessionTaskSource(input.session.taskSource ?? buildSessionTaskSource(input.session.taskConfig));
  const messageItems = input.messages.length
    ? input.messages
        .slice(-24)
        .map(
          (message) => `        <article class="message">
          <div class="meta-row">
            <strong>${escapeHtmlServer(message.role)}</strong>
            <span>${escapeHtmlServer(message.direction)}</span>
            <span>${escapeHtmlServer(message.createdAt)}</span>
          </div>
          <pre>${escapeHtmlServer(message.body)}</pre>
        </article>`
        )
        .join("\n")
    : `        <div class="empty">No messages recorded for this session yet.</div>`;
  const transcriptBlock = input.transcriptText
    ? `<pre>${escapeHtmlServer(input.transcriptText)}</pre>`
    : `<div class="empty">No transcript captured for this session yet.</div>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtmlServer(input.session.sessionId)} · tmux-slack-hero shared view</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #09111f;
        --panel: rgba(10, 16, 28, 0.92);
        --line: rgba(151, 176, 210, 0.18);
        --text: #edf3ff;
        --muted: #92a3c0;
        --accent: #66d9ef;
        --mono: "IBM Plex Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
        --sans: "Söhne", "Inter", "Segoe UI", sans-serif;
      }
      body {
        margin: 0;
        padding: 24px;
        color: var(--text);
        font-family: var(--sans);
        background:
          radial-gradient(circle at top left, rgba(102, 217, 239, 0.12), transparent 26%),
          linear-gradient(180deg, #08101c 0%, #0b1324 45%, #09111f 100%);
      }
      main {
        max-width: 1100px;
        margin: 0 auto;
        display: grid;
        gap: 18px;
      }
      .panel {
        border: 1px solid var(--line);
        border-radius: 24px;
        padding: 24px;
        background: var(--panel);
      }
      .eyebrow {
        margin: 0 0 10px;
        color: var(--accent);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.18em;
        text-transform: uppercase;
      }
      h1, h2, p {
        margin: 0;
      }
      .meta-grid {
        display: grid;
        gap: 10px;
        margin-top: 18px;
        color: var(--muted);
      }
      .meta-row {
        display: flex;
        gap: 12px;
        flex-wrap: wrap;
        color: var(--muted);
        font-size: 13px;
      }
      .message {
        display: grid;
        gap: 10px;
        padding: 16px 0;
        border-top: 1px solid var(--line);
      }
      .message:first-child {
        border-top: 0;
        padding-top: 0;
      }
      pre {
        margin: 0;
        white-space: pre-wrap;
        word-break: break-word;
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 18px;
        background: rgba(6, 12, 22, 0.95);
        color: var(--text);
        font-family: var(--mono);
        line-height: 1.6;
      }
      a { color: var(--accent); }
      .empty {
        color: var(--muted);
      }
    </style>
  </head>
  <body>
    <main>
      <section class="panel">
        <p class="eyebrow">Shared Session View</p>
        <h1>${escapeHtmlServer(input.session.sessionId)}</h1>
        <div class="meta-grid">
          <div>runtime: <code>${escapeHtmlServer(input.session.runtime)}</code></div>
          <div>status: <code>${escapeHtmlServer(input.session.status)}</code></div>
          <div>cwd: <code>${escapeHtmlServer(input.session.cwd)}</code></div>
          <div>task source: <code>${escapeHtmlServer(taskSource)}</code></div>
          <div>execution url: <a href="${escapeHtmlServer(input.executionUrl)}">${escapeHtmlServer(input.executionUrl)}</a></div>
          ${input.canvasUrl ? `<div>canvas: <a href="${escapeHtmlServer(input.canvasUrl)}">Open shared canvas view</a></div>` : ""}
        </div>
      </section>
      <section class="panel">
        <p class="eyebrow">Conversation</p>
        <h2>Recent Messages</h2>
${messageItems}
      </section>
      <section class="panel">
        <p class="eyebrow">Transcript</p>
        <h2>Terminal Snapshot</h2>
        ${transcriptBlock}
      </section>
    </main>
  </body>
</html>`;
}

function renderHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>tmux-slack-hero audit</title>
    <style>
      :root {
        --bg: #09111f;
        --bg-alt: #101a2d;
        --bg-soft: rgba(15, 24, 42, 0.88);
        --panel: rgba(10, 16, 28, 0.84);
        --panel-strong: rgba(8, 13, 24, 0.94);
        --panel-lite: rgba(17, 28, 47, 0.9);
        --line: rgba(151, 176, 210, 0.16);
        --line-strong: rgba(151, 176, 210, 0.24);
        --text: #edf3ff;
        --muted: #92a3c0;
        --accent: #66d9ef;
        --accent-2: #8bffb0;
        --danger: #ff8d7a;
        --warning: #f4c56c;
        --user: #7cc8ff;
        --assistant: #91f2ba;
        --system: #f4c56c;
        --shadow: 0 30px 80px rgba(0, 0, 0, 0.35);
        --mono: "IBM Plex Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
        --sans: "Söhne", "Inter", "Segoe UI", sans-serif;
      }
      * {
        box-sizing: border-box;
      }
      html, body {
        min-height: 100%;
      }
      body {
        margin: 0;
        color: var(--text);
        font-family: var(--sans);
        background:
          radial-gradient(circle at top left, rgba(102, 217, 239, 0.12), transparent 26%),
          radial-gradient(circle at 85% 0%, rgba(139, 255, 176, 0.08), transparent 22%),
          linear-gradient(180deg, #08101c 0%, #0b1324 45%, #09111f 100%);
      }
      button, input, textarea, select {
        font: inherit;
      }
      .layout {
        display: grid;
        grid-template-columns: 320px minmax(0, 1fr);
        gap: 22px;
        min-height: 100vh;
        padding: 20px;
      }
      .sidebar, .panel, .hero {
        border: 1px solid var(--line);
        background: var(--panel);
        box-shadow: var(--shadow);
        backdrop-filter: blur(18px);
      }
      .sidebar {
        border-radius: 28px;
        padding: 22px;
        position: sticky;
        top: 20px;
        max-height: calc(100vh - 40px);
        overflow: auto;
      }
      .hero {
        border-radius: 28px;
        padding: 22px;
        background:
          linear-gradient(135deg, rgba(12, 21, 38, 0.96), rgba(8, 13, 24, 0.9)),
          radial-gradient(circle at top right, rgba(102, 217, 239, 0.12), transparent 28%);
      }
      .main {
        min-width: 0;
        display: grid;
        gap: 18px;
      }
      .eyebrow {
        margin: 0 0 10px;
        color: var(--accent);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.18em;
        text-transform: uppercase;
      }
      h1, h2, h3, p {
        margin: 0;
      }
      h1 {
        font-size: 1.9rem;
        line-height: 1;
        letter-spacing: -0.03em;
      }
      h2 {
        font-size: 1.15rem;
        letter-spacing: -0.02em;
      }
      .muted {
        color: var(--muted);
      }
      .sidebar-copy {
        display: grid;
        gap: 10px;
        margin-bottom: 18px;
      }
      .session-list {
        display: grid;
        gap: 12px;
      }
      .sidebar-controls,
      .session-filters,
      .turn-filters {
        display: grid;
        gap: 10px;
      }
      .search-input {
        width: 100%;
        border: 1px solid var(--line);
        border-radius: 14px;
        padding: 11px 13px;
        background: rgba(6, 12, 22, 0.9);
        color: var(--text);
      }
      .filter-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      .filter-chip {
        border: 1px solid var(--line);
        border-radius: 999px;
        padding: 8px 11px;
        background: rgba(14, 22, 38, 0.72);
        color: var(--muted);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.05em;
        text-transform: uppercase;
        cursor: pointer;
      }
      .filter-chip.active {
        border-color: rgba(102, 217, 239, 0.38);
        background: rgba(18, 46, 67, 0.98);
        color: var(--accent);
      }
      .session-empty-note {
        border: 1px dashed var(--line);
        border-radius: 16px;
        padding: 14px;
        color: var(--muted);
        font-size: 13px;
      }
      .session-card {
        width: 100%;
        border: 1px solid var(--line);
        border-radius: 20px;
        padding: 16px;
        background: linear-gradient(180deg, rgba(14, 22, 38, 0.96), rgba(8, 14, 25, 0.92));
        color: inherit;
        text-align: left;
        cursor: pointer;
        transition: transform 140ms ease, border-color 140ms ease, background 140ms ease;
      }
      .session-card:hover {
        transform: translateY(-1px);
        border-color: rgba(102, 217, 239, 0.34);
      }
      .session-card.active {
        border-color: rgba(102, 217, 239, 0.5);
        background:
          linear-gradient(180deg, rgba(21, 36, 61, 0.98), rgba(10, 17, 29, 0.96)),
          radial-gradient(circle at top right, rgba(102, 217, 239, 0.12), transparent 24%);
      }
      .session-top {
        display: flex;
        justify-content: space-between;
        gap: 10px;
        align-items: start;
        margin-bottom: 10px;
      }
      .session-id {
        font-family: var(--mono);
        font-size: 13px;
        line-height: 1.5;
        word-break: break-word;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        border-radius: 999px;
        padding: 4px 9px;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        white-space: nowrap;
        border: 1px solid rgba(151, 176, 210, 0.16);
      }
      .status-running, .status-ready, .status-idle {
        color: var(--accent-2);
        background: rgba(145, 242, 186, 0.12);
      }
      .status-error, .status-degraded {
        color: var(--danger);
        background: rgba(255, 141, 122, 0.12);
      }
      .status-waiting_approval, .status-waiting_user, .status-paused {
        color: var(--warning);
        background: rgba(244, 197, 108, 0.12);
      }
      .session-meta {
        display: grid;
        gap: 6px;
        font-size: 12px;
        color: var(--muted);
      }
      .session-summary {
        font-size: 12px;
        line-height: 1.5;
        color: var(--text);
      }
      .hero-grid {
        display: grid;
        grid-template-columns: minmax(0, 1.4fr) minmax(280px, 0.9fr);
        gap: 18px;
      }
      .hero-copy {
        display: grid;
        gap: 12px;
      }
      .hero-copy p {
        max-width: 58rem;
        line-height: 1.6;
      }
      .workflow-strip {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 12px;
        margin-top: 6px;
      }
      .workflow-card {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 14px;
        background: rgba(14, 22, 38, 0.72);
      }
      .workflow-card strong {
        display: block;
        margin-bottom: 6px;
        font-size: 13px;
      }
      .workflow-card p {
        font-size: 13px;
        line-height: 1.6;
      }
      .stats {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 12px;
        margin-top: 8px;
      }
      .stat {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 14px;
        background: rgba(14, 22, 38, 0.72);
      }
      .stat-value {
        font-size: 1.35rem;
        font-weight: 700;
      }
      .stat-label {
        margin-top: 4px;
        font-size: 11px;
        color: var(--muted);
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }
      .meta-card {
        display: grid;
        gap: 12px;
      }
      .meta-block {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 14px;
        background: rgba(14, 22, 38, 0.72);
      }
      .meta-kv {
        display: grid;
        gap: 8px;
      }
      .meta-row {
        display: grid;
        gap: 3px;
      }
      .meta-key {
        color: var(--muted);
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.1em;
        text-transform: uppercase;
      }
      .meta-value {
        font-size: 14px;
        line-height: 1.45;
        word-break: break-word;
      }
      a {
        color: var(--accent);
        text-decoration-color: rgba(102, 217, 239, 0.35);
        text-underline-offset: 0.18em;
      }
      code {
        display: inline-block;
        max-width: 100%;
        padding: 2px 6px;
        border-radius: 8px;
        background: rgba(151, 176, 210, 0.12);
        color: #d7eeff;
        font-family: var(--mono);
        font-size: 12px;
        overflow-wrap: anywhere;
      }
      .content-grid {
        display: grid;
        gap: 18px;
      }
      .panel {
        border-radius: 28px;
        padding: 18px;
      }
      .tab-bar {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
      }
      .tab-button {
        border: 1px solid var(--line);
        border-radius: 999px;
        padding: 10px 14px;
        background: rgba(14, 22, 38, 0.78);
        color: var(--muted);
        cursor: pointer;
      }
      .tab-button.active {
        border-color: rgba(102, 217, 239, 0.38);
        background: rgba(18, 46, 67, 0.98);
        color: var(--accent);
      }
      .tab-panels {
        display: grid;
      }
      .tab-panel {
        display: none;
      }
      .tab-panel.active {
        display: grid;
        gap: 18px;
      }
      .panel-header {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: end;
        margin-bottom: 14px;
      }
      .panel-header p {
        font-size: 13px;
        color: var(--muted);
      }
      .shell-frame {
        border: 1px solid rgba(143, 167, 200, 0.2);
        border-radius: 22px;
        overflow: hidden;
        background: #060c16;
      }
      .shell-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 12px 14px;
        border-bottom: 1px solid rgba(143, 167, 200, 0.14);
        background: linear-gradient(180deg, rgba(17, 28, 47, 0.96), rgba(10, 18, 31, 0.94));
      }
      .traffic {
        display: inline-flex;
        gap: 8px;
      }
      .dot {
        width: 10px;
        height: 10px;
        border-radius: 50%;
      }
      .dot.red {
        background: #ff6f61;
      }
      .dot.amber {
        background: #f4c56c;
      }
      .dot.green {
        background: #5ad086;
      }
      .shell-title {
        min-width: 0;
        font-family: var(--mono);
        font-size: 12px;
        color: var(--muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .shell-badge {
        border: 1px solid rgba(102, 217, 239, 0.18);
        background: rgba(102, 217, 239, 0.08);
        color: var(--accent);
      }
      .terminal-block {
        margin: 0;
        min-height: 68vh;
        max-height: 78vh;
        padding: 18px;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
        color: #d7e8ff;
        font: 12.5px/1.65 var(--mono);
        background:
          linear-gradient(180deg, rgba(6, 12, 22, 0.98), rgba(5, 10, 18, 0.98)),
          radial-gradient(circle at top left, rgba(102, 217, 239, 0.06), transparent 28%);
      }
      .stream-column,
      .detail-column {
        display: grid;
        gap: 14px;
        align-content: start;
      }
      .composer,
      .continue-card,
      .pending-card {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 14px;
        background: linear-gradient(180deg, rgba(16, 26, 44, 0.94), rgba(10, 16, 28, 0.92));
      }
      .pending-card {
        display: grid;
        gap: 10px;
        border-color: rgba(244, 197, 108, 0.28);
        background:
          radial-gradient(circle at top right, rgba(244, 197, 108, 0.08), transparent 30%),
          linear-gradient(180deg, rgba(28, 24, 16, 0.94), rgba(15, 14, 10, 0.92));
      }
      .pending-actions,
      .composer-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
      }
      .continue-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
      }
      .field-stack {
        display: grid;
        gap: 8px;
      }
      .field-stack label {
        color: var(--muted);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }
      .checkbox-row {
        display: flex;
        align-items: center;
        gap: 8px;
        color: var(--muted);
        font-size: 13px;
      }
      .action-button {
        border: 1px solid var(--line);
        border-radius: 12px;
        padding: 10px 12px;
        background: rgba(18, 31, 51, 0.94);
        color: var(--text);
        cursor: pointer;
      }
      .action-button.primary {
        border-color: rgba(102, 217, 239, 0.36);
        background: rgba(18, 46, 67, 0.98);
        color: var(--accent);
      }
      .action-button.warning {
        border-color: rgba(244, 197, 108, 0.3);
        color: var(--warning);
        background: rgba(58, 42, 14, 0.9);
      }
      .action-button.danger {
        border-color: rgba(255, 141, 122, 0.3);
        color: var(--danger);
        background: rgba(62, 24, 18, 0.9);
      }
      .action-button:disabled {
        opacity: 0.6;
        cursor: wait;
      }
      .composer textarea {
        width: 100%;
        min-height: 110px;
        resize: vertical;
        border: 1px solid var(--line);
        border-radius: 14px;
        padding: 12px 14px;
        background: rgba(6, 12, 22, 0.94);
        color: var(--text);
        font: 13px/1.6 var(--mono);
      }
      .composer textarea::placeholder {
        color: var(--muted);
      }
      .status-line {
        min-height: 18px;
        font-size: 12px;
        color: var(--muted);
      }
      .status-line.error {
        color: var(--danger);
      }
      .stream-tabs {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 8px;
      }
      .stream-tab {
        border: 1px solid var(--line);
        border-radius: 14px;
        padding: 12px;
        background: rgba(14, 22, 38, 0.72);
        cursor: pointer;
      }
      .stream-tab.active {
        border-color: rgba(102, 217, 239, 0.34);
        background: rgba(18, 31, 51, 0.9);
      }
      .stream-tab.selected {
        border-color: rgba(139, 255, 176, 0.34);
        background: rgba(18, 41, 38, 0.9);
      }
      .stream-tab strong {
        display: block;
        margin-bottom: 4px;
        font-size: 13px;
      }
      .turn-list, .span-list {
        display: grid;
        gap: 12px;
      }
      .reply-list {
        display: grid;
        gap: 10px;
      }
      .reply-item {
        border: 1px solid rgba(145, 242, 186, 0.2);
        border-radius: 18px;
        padding: 14px;
        background:
          radial-gradient(circle at top right, rgba(145, 242, 186, 0.08), transparent 32%),
          linear-gradient(180deg, rgba(11, 23, 24, 0.96), rgba(8, 17, 18, 0.92));
      }
      .reply-kicker {
        color: var(--assistant);
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.1em;
        text-transform: uppercase;
      }
      .turn {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 14px;
        background: linear-gradient(180deg, rgba(13, 20, 34, 0.94), rgba(9, 15, 25, 0.9));
      }
      .turn-header {
        display: flex;
        justify-content: space-between;
        gap: 10px;
        align-items: start;
        margin-bottom: 10px;
      }
      .turn-role {
        display: inline-flex;
        align-items: center;
        gap: 8px;
      }
      .role-pill {
        border-radius: 999px;
        padding: 4px 9px;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }
      .role-user {
        color: var(--user);
        background: rgba(124, 200, 255, 0.12);
      }
      .role-assistant {
        color: var(--assistant);
        background: rgba(145, 242, 186, 0.12);
      }
      .role-system {
        color: var(--system);
        background: rgba(244, 197, 108, 0.12);
      }
      .turn-direction {
        color: var(--muted);
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }
      .turn-time {
        font-size: 12px;
        color: var(--muted);
      }
      .turn-body {
        display: grid;
        gap: 10px;
      }
      .message-paragraph,
      .message-quote,
      .message-list,
      .message-heading {
        margin: 0;
      }
      .message-paragraph,
      .message-quote,
      .message-list {
        font-size: 14px;
        line-height: 1.65;
      }
      .message-heading {
        font-size: 1rem;
      }
      .message-list {
        padding-left: 18px;
      }
      .message-quote {
        padding: 10px 12px;
        border-left: 3px solid rgba(102, 217, 239, 0.34);
        background: rgba(102, 217, 239, 0.08);
        border-radius: 0 12px 12px 0;
      }
      .code-block, .json-block {
        margin: 0;
        padding: 12px 14px;
        border-radius: 14px;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
        border: 1px solid rgba(143, 167, 200, 0.16);
        background: rgba(10, 16, 28, 0.96);
        color: #d7e8ff;
        font: 12px/1.6 var(--mono);
      }
      .turn-meta {
        margin-top: 10px;
        padding-top: 10px;
        border-top: 1px solid rgba(143, 167, 200, 0.12);
      }
      .empty {
        border: 1px dashed var(--line-strong);
        border-radius: 18px;
        padding: 18px;
        background: rgba(14, 22, 38, 0.46);
      }
      .conversation-callout {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 14px;
        background:
          radial-gradient(circle at top right, rgba(102, 217, 239, 0.08), transparent 28%),
          linear-gradient(180deg, rgba(13, 24, 38, 0.92), rgba(9, 15, 25, 0.92));
      }
      .conversation-callout strong {
        display: block;
        margin-bottom: 4px;
        font-size: 13px;
      }
      .conversation-callout p {
        font-size: 13px;
        line-height: 1.6;
      }
      .conversation-callout ul {
        margin: 10px 0 0;
        padding-left: 18px;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.6;
      }
      .span-item {
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 14px;
        background: rgba(12, 19, 33, 0.78);
      }
      .inline-link {
        color: var(--accent);
      }
      @media (max-width: 1100px) {
        .layout,
        .hero-grid {
          grid-template-columns: 1fr;
        }
        .sidebar {
          position: static;
          max-height: none;
        }
        .stats,
        .stream-tabs,
        .workflow-strip {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
      }
      @media (max-width: 720px) {
        .layout {
          padding: 14px;
        }
        .stats,
        .stream-tabs,
        .workflow-strip {
          grid-template-columns: 1fr;
        }
        .panel-header {
          align-items: start;
          flex-direction: column;
        }
      }
    </style>
  </head>
  <body>
    <div class="layout">
      <aside class="sidebar">
        <div class="sidebar-copy">
          <div class="eyebrow">Audit Console</div>
          <h1>tmux-slack-hero</h1>
          <p class="muted">Run Slack-first operator sessions with a raw execution surface, a readable conversation layer, and recovery controls when the runtime misses a clean reply.</p>
        </div>
        <div class="sidebar-controls">
          <input id="session-search" class="search-input" type="search" placeholder="Search by session, channel, runtime, status" />
          <div class="session-filters">
            <div class="filter-row" id="session-filter-row">
              <button class="filter-chip active" type="button" data-session-filter="all">All</button>
              <button class="filter-chip" type="button" data-session-filter="active">Active</button>
              <button class="filter-chip" type="button" data-session-filter="waiting">Waiting</button>
              <button class="filter-chip" type="button" data-session-filter="issues">Issues</button>
            </div>
          </div>
        </div>
        <div id="sessions" class="session-list"></div>
        <div id="session-empty-note" class="session-empty-note" hidden>No sessions match the current filters.</div>
      </aside>
      <main class="main">
        <section class="hero">
          <div class="hero-grid">
            <div class="hero-copy">
              <div class="eyebrow">Live Session Tracking</div>
              <h2>Operate the runtime like a modern collaboration surface, not a terminal archaeology dig.</h2>
              <p>The shell stays available, but the primary workflow is session state first: what is blocked, what was said, what still needs a reply, and where to intervene next.</p>
              <div id="hero-stats" class="stats"></div>
              <div class="workflow-strip">
                <div class="workflow-card">
                  <strong>1. Pick The Session</strong>
                  <p>Search and filter the session list by runtime state instead of scanning raw IDs.</p>
                </div>
                <div class="workflow-card">
                  <strong>2. Read The Story</strong>
                  <p>Use the conversation tab to separate user, assistant, and system lanes into a clear timeline.</p>
                </div>
                <div class="workflow-card">
                  <strong>3. Recover Fast</strong>
                  <p>When the runtime fails to emit a clean reply, the recovery controls keep Slack readable and the operator in control.</p>
                </div>
              </div>
            </div>
            <div id="session-meta" class="meta-card"></div>
          </div>
        </section>
        <section class="panel">
          <div class="panel-header">
            <div>
              <div class="eyebrow">Workspace</div>
              <h2>Session Views</h2>
              <p>Switch between the live console, conversation controls, and runtime detail without juggling side-by-side mosaics.</p>
            </div>
          </div>
          <div class="tab-bar" id="view-tabs">
            <button class="tab-button active" type="button" data-tab="console">Console</button>
            <button class="tab-button" type="button" data-tab="conversation">Conversation</button>
            <button class="tab-button" type="button" data-tab="runtime">Runtime</button>
          </div>
        </section>
        <div class="tab-panels">
          <div class="tab-panel active" id="tab-console">
            <section class="panel">
              <div class="panel-header">
                <div>
                  <div class="eyebrow">Terminal</div>
                  <h2>Shell Transcript</h2>
                  <p>Raw TMUX capture rendered in a terminal frame.</p>
                </div>
              </div>
              <div class="shell-frame">
                <div class="shell-toolbar">
                  <div class="traffic">
                    <span class="dot red"></span>
                    <span class="dot amber"></span>
                    <span class="dot green"></span>
                  </div>
                  <div id="shell-title" class="shell-title">tmux://session</div>
                  <span id="shell-status" class="pill shell-badge">idle</span>
                </div>
                <div id="terminal"></div>
              </div>
            </section>
          </div>
          <div class="tab-panel" id="tab-conversation">
            <section class="panel">
              <div class="panel-header">
                <div>
                  <div class="eyebrow">Tracking</div>
                  <h2>Conversation Stream</h2>
                  <p>Filtered message lanes for inputs, outputs, and system activity.</p>
                </div>
              </div>
              <div class="detail-column">
                <div id="pending-interaction"></div>
                <div id="conversation-callout"></div>
                <div class="continue-card">
                  <div class="eyebrow">Continue Loop</div>
                  <div class="field-stack">
                    <label for="continue-prompt-select">Saved Prompt</label>
                    <select id="continue-prompt-select">
                      <option value="">Choose a saved prompt</option>
                    </select>
                  </div>
                  <div class="field-stack">
                    <label for="continue-prompt">Prompt</label>
                    <textarea id="continue-prompt" placeholder="Prompt to send on each continue run."></textarea>
                  </div>
                  <div class="continue-grid">
                    <div class="field-stack">
                      <label for="continue-hours">Hours</label>
                      <input id="continue-hours" type="number" min="0.1" step="0.1" value="2" />
                    </div>
                    <div class="field-stack">
                      <label for="continue-interval-minutes">Interval Minutes</label>
                      <input id="continue-interval-minutes" type="number" min="1" step="1" value="20" />
                    </div>
                  </div>
                  <label class="checkbox-row">
                    <input id="continue-save-prompt" type="checkbox" checked />
                    Save this prompt to the local prompt library
                  </label>
                  <div class="composer-actions">
                    <button id="continue-submit-button" class="action-button primary" type="button">Queue Continue Loop</button>
                    <button id="continue-cancel-button" class="action-button danger" type="button">Cancel Loop</button>
                  </div>
                  <div id="continue-status" class="status-line"></div>
                </div>
                <div class="composer">
                  <div class="eyebrow">Reply</div>
                  <textarea id="manual-input" placeholder="Send input directly to the session. When the runtime is waiting, answer here or use the action buttons above."></textarea>
                  <div class="composer-actions">
                    <button id="send-input-button" class="action-button primary" type="button">Send To Session</button>
                  </div>
                  <div id="input-status" class="status-line"></div>
                </div>
                <div class="panel">
                  <div class="panel-header">
                    <div>
                      <div class="eyebrow">Slack Surface</div>
                      <h2>Agent Replies</h2>
                      <p>Each assistant reply is listed separately so operators can review the clean user-facing output without system chatter.</p>
                    </div>
                  </div>
                  <div id="agent-replies"></div>
                </div>
                <div id="stream-summary" class="stream-tabs"></div>
                <div class="turn-filters">
                  <div class="filter-row" id="turn-filter-row">
                    <button class="filter-chip active" type="button" data-turn-filter="all">All</button>
                    <button class="filter-chip" type="button" data-turn-filter="user">User</button>
                    <button class="filter-chip" type="button" data-turn-filter="assistant">Assistant</button>
                    <button class="filter-chip" type="button" data-turn-filter="system">System</button>
                  </div>
                </div>
                <div class="stream-column">
                  <div id="turns"></div>
                </div>
              </div>
            </section>
          </div>
          <div class="tab-panel" id="tab-runtime">
            <section class="panel">
              <div class="panel-header">
                <div>
                  <div class="eyebrow">Runtime Detail</div>
                  <h2>Spans</h2>
                  <p>Structured internal events and attributes.</p>
                </div>
              </div>
              <div id="spans"></div>
            </section>
          </div>
        </div>
      </main>
    </div>
    <script>
      const selectedSessionFromPath = decodeURIComponent((location.pathname.match(/^\\/sessions\\/([^/]+)$/) || [])[1] || '');
      const backtick = String.fromCharCode(96);
      const codeFence = backtick.repeat(3);
      let currentSessionId = selectedSessionFromPath;
      let continuePrompts = [];
      let currentMessages = [];
      let activeTab = 'console';
      let sessionSearchQuery = '';
      let sessionFilter = 'all';
      let turnFilter = 'all';
      const timeFormatter = new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short'
      });

      async function loadSessions() {
        const sessions = await fetch('/api/sessions').then((r) => r.json());
        const container = document.getElementById('sessions');
        container.innerHTML = '';
        renderHeroStats(sessions);
        const filteredSessions = sessions.filter(matchesSessionFilter);
        filteredSessions.forEach((session) => {
          const card = document.createElement('button');
          card.className = 'session-card';
          card.dataset.sessionId = session.sessionId;
          if (session.sessionId === selectedSessionFromPath) {
            card.classList.add('active');
          }
          card.innerHTML = [
            '<div class="session-top">',
            '<div class="session-id">' + escapeHtml(session.sessionId) + '</div>',
            '<span class="pill ' + statusClass(session.status) + '">' + escapeHtml(session.status) + '</span>',
            '</div>',
            '<div class="session-meta">',
            '<div>' + escapeHtml(session.runtime) + ' · ' + escapeHtml(String(session.messageCount || 0)) + ' msgs</div>',
            '<div class="session-summary">' + escapeHtml(describeSessionState(session)) + '</div>',
            '<div>' + escapeHtml(session.channelId) + ' · ' + escapeHtml(formatTimestamp(session.lastMessageAt || session.createdAt)) + '</div>',
            '<div><code>' + escapeHtml(session.executionTarget) + '</code></div>',
            '</div>'
          ].join('');
          card.onclick = () => loadSession(session.sessionId);
          container.appendChild(card);
        });
        document.getElementById('session-empty-note').hidden = filteredSessions.length > 0;
        const selected = filteredSessions.find((session) => session.sessionId === selectedSessionFromPath) || filteredSessions[0] || sessions[0];
        if (selected) {
          loadSession(selected.sessionId);
        }
      }

      async function loadSession(sessionId) {
        const previousSessionId = currentSessionId;
        currentSessionId = sessionId;
        history.replaceState(null, '', '/sessions/' + encodeURIComponent(sessionId));
        const [messages, spans, transcript, sessions, prompts] = await Promise.all([
          fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/messages').then((r) => r.json()),
          fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/spans').then((r) => r.json()),
          fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/transcript').then((r) => r.json()),
          fetch('/api/sessions').then((r) => r.json()),
          fetch('/api/continue-prompts').then((r) => r.json())
        ]);
        continuePrompts = prompts;
        currentMessages = messages;
        const session = sessions.find((item) => item.sessionId === sessionId);
        const grouped = summarizeMessages(messages);
        if (sessionId !== previousSessionId && session && (session.pendingInteraction || session.status === 'waiting_user' || session.status === 'waiting_approval')) {
          activeTab = 'conversation';
        }

        updateSelectedSessionCard(sessionId);
        renderSessionMeta(session, transcript, grouped);
        renderTerminal(session, transcript);
        renderPendingInteraction(session);
        renderContinuePrompts(prompts);
        renderConversationCallout(session, grouped);
        renderAgentReplies(grouped.assistant);
        renderStreamSummary(grouped, transcript);
        renderTurns(messages);
        renderSpans(spans);
        applyActiveTab();
      }

      function renderHeroStats(sessions) {
        const counts = sessions.reduce((acc, session) => {
          acc.messages += Number(session.messageCount || 0);
          acc.runtimes.add(session.runtime);
          return acc;
        }, { messages: 0, runtimes: new Set() });
        document.getElementById('hero-stats').innerHTML = [
          statCard(String(sessions.length), 'Sessions'),
          statCard(String(counts.messages), 'Tracked Turns'),
          statCard(String(counts.runtimes.size), 'Runtimes')
        ].join('');
      }

      function runtimeDisplayName(runtime) {
        if (runtime === 'claude-code') {
          return 'Claude Code';
        }
        if (runtime === 'operator-shell') {
          return 'Operator Shell';
        }
        return 'Codex';
      }

      function renderSessionMeta(session, transcript, grouped) {
        document.getElementById('session-meta').innerHTML = session ? [
          renderMetaBlock('Execution URL', 'Execution URL: <a href="' + escapeHtml(session.executionUrl) + '">' + escapeHtml(session.executionUrl) + '</a>'),
          renderMetaBlock('Shell', '<div class="meta-kv">' +
            metaRow('Execution Target', '<code>' + escapeHtml(session.executionTarget) + '</code>') +
            metaRow('Runtime', escapeHtml(session.runtime)) +
            metaRow('Status', '<span class="pill ' + statusClass(session.status) + '">' + escapeHtml(session.status) + '</span>') +
            metaRow('Last Error', escapeHtml(session.lastError || 'none')) +
            metaRow('Task Source', escapeHtml(describeSessionTaskSource(session.taskSource ?? buildSessionTaskSource(session.taskConfig)))) +
          '</div>'),
          renderMetaBlock('Tracking', '<div class="meta-kv">' +
            metaRow('User Inputs', escapeHtml(String(grouped.user.length))) +
            metaRow('Assistant Outputs', escapeHtml(String(grouped.assistant.length))) +
            metaRow('System Notes', escapeHtml(String(grouped.system.length))) +
            metaRow('Transcript Chunks', escapeHtml(String((transcript.lines || []).length))) +
          '</div>'),
          renderMetaBlock('Thread', '<div class="meta-kv">' +
            metaRow('Channel', escapeHtml(session.channelId)) +
            metaRow('Thread TS', escapeHtml(session.threadTs)) +
            metaRow('Created', escapeHtml(formatTimestamp(session.createdAt))) +
            metaRow('Last Message', escapeHtml(formatTimestamp(session.lastMessageAt || session.createdAt))) +
          '</div>')
        ].join('') : renderEmptyState('No session selected.');
      }

      function renderConversationCallout(session, grouped) {
        const node = document.getElementById('conversation-callout');
        if (!session) {
          node.innerHTML = '';
          return;
        }
        const waiting = session.pendingInteraction
          ? 'Runtime is blocked on a structured interaction.'
          : session.status === 'waiting_user' || session.status === 'waiting_approval'
            ? 'Runtime is waiting, but no structured interaction was captured.'
            : session.lastError
              ? 'Runtime hit an issue and may need operator attention.'
              : 'Conversation is clear to continue.';
        const nextSteps = [];
        if (session.pendingInteraction) {
          nextSteps.push('Use the action buttons below or send a direct reply to unblock the runtime.');
        } else if (session.status === 'waiting_user' || session.status === 'waiting_approval') {
          nextSteps.push('Review the latest turns and send the missing answer from the reply box.');
        } else {
          nextSteps.push('Use Continue Loop for recurring nudges, or send a direct follow-up prompt.');
        }
        if (session.lastError) {
          nextSteps.push('Check Last Error in the session meta before restarting or sending more input.');
        }
        if (session.taskConfig && session.taskConfig.homeKind !== 'none') {
          nextSteps.push('Keep shared follow-up work in the registered task source so the session state stays recoverable.');
        }
        node.innerHTML = [
          '<div class="conversation-callout">',
          '<div class="eyebrow">Operator Snapshot</div>',
          '<strong>' + escapeHtml(waiting) + '</strong>',
          '<p class="muted">User turns: ' + escapeHtml(String(grouped.user.length)) + ' · Assistant turns: ' + escapeHtml(String(grouped.assistant.length)) + ' · System notes: ' + escapeHtml(String(grouped.system.length)) + '</p>',
          '<ul>' + nextSteps.map((step) => '<li>' + escapeHtml(step) + '</li>').join('') + '</ul>',
          '</div>'
        ].join('');
      }

      function renderTerminal(session, transcript) {
        document.getElementById('shell-title').textContent = session ? (session.executionTarget + ' · ' + session.runtime) : 'tmux://session';
        const shellStatus = document.getElementById('shell-status');
        shellStatus.className = 'pill shell-badge ' + (session ? statusClass(session.status) : '');
        shellStatus.textContent = session ? session.status : 'idle';
        const terminal = document.getElementById('terminal');
        terminal.innerHTML =
          transcript && transcript.text
            ? '<pre class="terminal-block">' + escapeHtml(transcript.text) + '</pre>'
            : renderEmptyState('No terminal transcript captured for this session yet.');
        const terminalBlock = terminal.querySelector('.terminal-block');
        if (terminalBlock) {
          terminalBlock.scrollTop = terminalBlock.scrollHeight;
        }
      }

      function renderStreamSummary(grouped, transcript) {
        document.getElementById('stream-summary').innerHTML = [
          streamCard('User Input', grouped.user.length, 'Commands and prompts sent into the session.', turnFilter === 'all' || turnFilter === 'user', 'user'),
          streamCard('Assistant Output', grouped.assistant.length, 'Responses emitted by the runtime.', turnFilter === 'all' || turnFilter === 'assistant', 'assistant'),
          streamCard('System', grouped.system.length, 'Bridging and orchestration notes.', turnFilter === 'all' || turnFilter === 'system', 'system'),
          streamCard('TMUX Chunks', (transcript.lines || []).length, 'Raw transcript segments recorded from the pane.', activeTab === 'console', 'console')
        ].join('');
        document.querySelectorAll('[data-stream-filter]').forEach((card) => {
          card.addEventListener('click', () => {
            const next = card.getAttribute('data-stream-filter') || 'all';
            if (next === 'console') {
              setActiveTab('console');
              return;
            }
            turnFilter = next;
            document.querySelectorAll('#turn-filter-row .filter-chip').forEach((chip) => {
              chip.classList.toggle('active', chip.getAttribute('data-turn-filter') === next);
            });
            renderTurns(currentMessages);
            renderStreamSummary(grouped, transcript);
          });
        });
      }

      function renderPendingInteraction(session) {
        const container = document.getElementById('pending-interaction');
        const pending = session && session.pendingInteraction ? session.pendingInteraction : null;
        if (!pending) {
          container.innerHTML = '';
          setInputStatus(session && (session.status === 'waiting_user' || session.status === 'waiting_approval')
            ? 'Session is waiting, but no structured prompt was captured.'
            : '');
          return;
        }

        const commandBlock = pending.command
          ? '<div class="meta-row"><div class="meta-key">Command</div><div class="meta-value"><code>' + escapeHtml(pending.command) + '</code></div></div>'
          : '';
        const optionsBlock = pending.kind === 'choice'
          ? '<div class="pending-actions">' + pending.options.map((option) =>
              '<button class="action-button primary" type="button" data-pending-input="' + escapeHtml(option.input) + '">' + escapeHtml(option.label) + '</button>'
            ).join('') + '</div>'
          : '<div class="pending-actions">' +
              '<button class="action-button warning" type="button" data-pending-input="' + escapeHtml(pending.approvalInput) + '">Approve</button>' +
              '<button class="action-button danger" type="button" data-pending-input="' + escapeHtml(pending.denyInput) + '">Deny</button>' +
            '</div>';

        container.innerHTML = [
          '<div class="pending-card">',
          '<div class="eyebrow">Waiting For Input</div>',
          '<h3>' + escapeHtml(pending.title) + '</h3>',
          '<p class="muted">' + escapeHtml(pending.detail) + '</p>',
          '<div class="meta-kv">' +
            '<div class="meta-row"><div class="meta-key">Requested</div><div class="meta-value">' + escapeHtml(formatTimestamp(pending.requestedAt)) + '</div></div>' +
            commandBlock +
          '</div>',
          optionsBlock,
          '</div>'
        ].join('');

        container.querySelectorAll('[data-pending-input]').forEach((button) => {
          button.addEventListener('click', () => submitSessionInput(button.getAttribute('data-pending-input') || ''));
        });
        setInputStatus(runtimeDisplayName(session.runtime) + ' is waiting on the prompt above. Use one of the action buttons or send a custom reply below.');
      }

      function renderContinuePrompts(prompts) {
        const select = document.getElementById('continue-prompt-select');
        const promptInput = document.getElementById('continue-prompt');
        const currentText = String(promptInput.value || '').trim();
        select.innerHTML = ['<option value="">Choose a saved prompt</option>']
          .concat((prompts || []).map((prompt) =>
            '<option value="' + escapeHtml(prompt.id) + '">' + escapeHtml(prompt.text.length > 96 ? prompt.text.slice(0, 93) + '...' : prompt.text) + '</option>'
          ))
          .join('');
        if (!currentText && prompts && prompts.length > 0) {
          select.value = prompts[0].id;
          promptInput.value = prompts[0].text;
        }
      }

      function renderTurns(messages) {
        const filtered = messages.filter((message) => turnFilter === 'all' || normalizeRole(message.role) === turnFilter);
        document.getElementById('turns').innerHTML = filtered.length
          ? '<div class="turn-list">' + filtered.map((message) => renderTurn(message)).join('') + '</div>'
          : renderEmptyState('No conversation messages recorded for this session.');
      }

      function renderAgentReplies(messages) {
        const replies = (messages || []).filter((message) => normalizeRole(message.role) === 'assistant');
        document.getElementById('agent-replies').innerHTML = replies.length
          ? '<div class="reply-list">' + replies.map((message, index) => renderAgentReply(message, replies.length - index)).join('') + '</div>'
          : renderEmptyState('No agent replies recorded for this session yet.');
      }

      function renderAgentReply(message, replyNumber) {
        return [
          '<article class="reply-item">',
          '<div class="turn-header">',
          '<div>',
          '<div class="reply-kicker">Agent Reply ' + escapeHtml(String(replyNumber)) + '</div>',
          '<div class="muted">' + escapeHtml(message.direction) + '</div>',
          '</div>',
          '<div class="turn-time">' + escapeHtml(formatTimestamp(message.createdAt)) + '</div>',
          '</div>',
          '<div class="turn-body">' + renderMessageBody(message.body) + '</div>',
          renderMessageMetadata(message.metadataJson),
          '</article>'
        ].join('');
      }

      function renderTurn(message) {
        const role = normalizeRole(message.role);
        return [
          '<article class="turn">',
          '<div class="turn-header">',
          '<div class="turn-role">',
          '<span class="role-pill role-' + escapeHtml(role) + '">' + escapeHtml(message.role) + '</span>',
          '<span class="turn-direction">' + escapeHtml(message.direction) + '</span>',
          '</div>',
          '<div class="turn-time">' + escapeHtml(formatTimestamp(message.createdAt)) + '</div>',
          '</div>',
          '<div class="turn-body">' + renderMessageBody(message.body) + '</div>',
          renderMessageMetadata(message.metadataJson),
          '</article>'
        ].join('');
      }

      function renderSpans(spans) {
        document.getElementById('spans').innerHTML = spans.length
          ? '<div class="span-list">' + spans.map((span) => [
              '<article class="span-item">',
              '<div class="turn-header">',
              '<div>',
              '<div><strong>' + escapeHtml(span.name) + '</strong></div>',
              '<div class="muted">' + escapeHtml(span.kind) + '</div>',
              '</div>',
              '<div class="turn-time">' + escapeHtml(formatTimestamp(span.startTime)) + '</div>',
              '</div>',
              renderAttributes(span.attributesJson),
              '</article>'
            ].join('')).join('') + '</div>'
          : renderEmptyState('No spans recorded for this session.');
      }

      function streamCard(label, count, detail, active, filter) {
        return '<button type="button" class="stream-tab' + (active ? ' selected' : '') + '" data-stream-filter="' + escapeHtml(filter) + '"><strong>' + escapeHtml(label) + '</strong><div class="muted">' + escapeHtml(String(count)) + '</div><div class="muted">' + escapeHtml(detail) + '</div></button>';
      }

      async function submitSessionInput(input) {
        if (!currentSessionId) {
          setInputStatus('No session selected.', true);
          return;
        }
        const sendButton = document.getElementById('send-input-button');
        const textarea = document.getElementById('manual-input');
        const value = String(input || textarea.value || '').trim();
        if (!value) {
          setInputStatus('Enter a reply before sending.', true);
          return;
        }
        sendButton.disabled = true;
        setActionButtonsDisabled(true);
        setInputStatus('Sending input to the session...');
        try {
          const response = await fetch('/api/sessions/' + encodeURIComponent(currentSessionId) + '/input', {
            method: 'POST',
            headers: {
              'content-type': 'application/json'
            },
            body: JSON.stringify({ input: value })
          });
          const body = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw new Error(body.error || 'Could not send input.');
          }
          textarea.value = '';
          setInputStatus('Input sent. Refreshing session state...');
          await loadSession(currentSessionId);
          setInputStatus('Input sent to the session.');
        } catch (error) {
          setInputStatus(error && error.message ? error.message : 'Could not send input.', true);
        } finally {
          sendButton.disabled = false;
          setActionButtonsDisabled(false);
        }
      }

      async function submitContinueRequest(cancel) {
        if (!currentSessionId) {
          setContinueStatus('No session selected.', true);
          return;
        }
        const prompt = String(document.getElementById('continue-prompt').value || '').trim();
        const hoursRaw = String(document.getElementById('continue-hours').value || '').trim();
        const intervalRaw = String(document.getElementById('continue-interval-minutes').value || '').trim();
        const savePrompt = document.getElementById('continue-save-prompt').checked;
        const submitButton = document.getElementById('continue-submit-button');
        const cancelButton = document.getElementById('continue-cancel-button');

        if (!cancel && !prompt) {
          setContinueStatus('Enter a continue prompt first.', true);
          return;
        }

        const hours = hoursRaw ? Number(hoursRaw) : null;
        const intervalMinutes = intervalRaw ? Number(intervalRaw) : null;
        if (!cancel && ((hours !== null && (!Number.isFinite(hours) || hours <= 0)) || (intervalMinutes !== null && (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0)))) {
          setContinueStatus('Hours and interval must be positive numbers.', true);
          return;
        }

        submitButton.disabled = true;
        cancelButton.disabled = true;
        setContinueStatus(cancel ? 'Cancelling continue loop...' : 'Queueing continue loop...');
        try {
          const response = await fetch('/api/sessions/' + encodeURIComponent(currentSessionId) + '/continue', {
            method: 'POST',
            headers: {
              'content-type': 'application/json'
            },
            body: JSON.stringify(
              cancel
                ? { cancel: true }
                : {
                    prompt,
                    hours,
                    intervalMinutes,
                    savePrompt
                  }
            )
          });
          const body = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw new Error(body.error || 'Could not queue continue loop.');
          }
          setContinueStatus(body.message || (cancel ? 'Continue loop cancelled.' : 'Continue loop queued.'));
          await loadSession(currentSessionId);
        } catch (error) {
          setContinueStatus(error && error.message ? error.message : 'Could not queue continue loop.', true);
        } finally {
          submitButton.disabled = false;
          cancelButton.disabled = false;
        }
      }

      function setActionButtonsDisabled(disabled) {
        document.querySelectorAll('[data-pending-input]').forEach((button) => {
          button.disabled = disabled;
        });
      }

      function setInputStatus(text, isError) {
        const node = document.getElementById('input-status');
        node.textContent = text || '';
        node.className = 'status-line' + (isError ? ' error' : '');
      }

      function setContinueStatus(text, isError) {
        const node = document.getElementById('continue-status');
        node.textContent = text || '';
        node.className = 'status-line' + (isError ? ' error' : '');
      }

      function statCard(value, label) {
        return '<div class="stat"><div class="stat-value">' + escapeHtml(value) + '</div><div class="stat-label">' + escapeHtml(label) + '</div></div>';
      }

      function renderMetaBlock(label, body) {
        return '<div class="meta-block"><div class="eyebrow">' + escapeHtml(label) + '</div>' + body + '</div>';
      }

      function metaRow(key, value) {
        return '<div class="meta-row"><div class="meta-key">' + escapeHtml(key) + '</div><div class="meta-value">' + value + '</div></div>';
      }

      function updateSelectedSessionCard(sessionId) {
        document.querySelectorAll('#sessions .session-card').forEach((card) => {
          card.classList.toggle('active', card.dataset.sessionId === sessionId);
        });
      }

      function matchesSessionFilter(session) {
        const haystack = [
          session.sessionId,
          session.channelId,
          session.runtime,
          session.status,
          session.executionTarget
        ].join(' ').toLowerCase();
        const queryMatch = !sessionSearchQuery || haystack.includes(sessionSearchQuery);
        if (!queryMatch) {
          return false;
        }
        if (sessionFilter === 'active') {
          return ['creating', 'ready', 'running', 'idle'].includes(String(session.status));
        }
        if (sessionFilter === 'waiting') {
          return String(session.status).startsWith('waiting');
        }
        if (sessionFilter === 'issues') {
          return ['error', 'degraded', 'recovering', 'paused'].includes(String(session.status));
        }
        return true;
      }

      function describeSessionState(session) {
        if (session.pendingInteraction) {
          return 'Waiting on a captured interaction.';
        }
        if (session.lastError) {
          return 'Last run reported an error.';
        }
        if (session.status === 'waiting_user' || session.status === 'waiting_approval') {
          return 'Waiting on operator follow-up.';
        }
        if (session.status === 'running' || session.status === 'creating') {
          return 'Runtime is actively working.';
        }
        if (session.status === 'paused') {
          return 'Session is paused.';
        }
        return 'Ready for the next prompt.';
      }

      function setActiveTab(nextTab) {
        activeTab = nextTab;
        applyActiveTab();
      }

      function applyActiveTab() {
        document.querySelectorAll('[data-tab]').forEach((button) => {
          button.classList.toggle('active', button.getAttribute('data-tab') === activeTab);
        });
        document.querySelectorAll('.tab-panel').forEach((panel) => {
          panel.classList.toggle('active', panel.id === 'tab-' + activeTab);
        });
      }

      function summarizeMessages(messages) {
        return messages.reduce((acc, message) => {
          const role = normalizeRole(message.role);
          acc[role].push(message);
          return acc;
        }, { user: [], assistant: [], system: [] });
      }

      function renderEmptyState(text) {
        return '<div class="empty"><h3>' + escapeHtml(text) + '</h3><p class="muted">Choose another session or wait for more runtime data.</p></div>';
      }

      function normalizeRole(role) {
        if (role === 'user' || role === 'assistant' || role === 'system') {
          return role;
        }
        return 'system';
      }

      function statusClass(status) {
        return 'status-' + String(status || 'idle').replace(/[^a-z_]+/gi, '_').toLowerCase();
      }

      function formatTimestamp(value) {
        if (!value) {
          return 'No activity yet';
        }
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
          return String(value);
        }
        return timeFormatter.format(date);
      }

      function renderAttributes(attributesJson) {
        const parsed = parseJson(attributesJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return '<pre class="json-block">' + escapeHtml(prettyJson(attributesJson)) + '</pre>';
        }
        const rows = Object.entries(parsed).map(([key, value]) => metaRow(key, escapeHtml(formatValue(value))));
        return rows.length ? '<div class="meta-kv">' + rows.join('') + '</div>' : '<pre class="json-block">{}</pre>';
      }

      function renderMessageMetadata(metadataJson) {
        const parsed = parseJson(metadataJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
          return '';
        }
        return '<div class="turn-meta">' + renderAttributes(metadataJson) + '</div>';
      }

      function renderMessageBody(body) {
        const blocks = tokenizeBlocks(String(body || ''));
        return blocks.map(renderBlock).join('');
      }

      function tokenizeBlocks(text) {
        const lines = text.replace(/\\r\\n?/g, '\\n').split('\\n');
        const blocks = [];
        let i = 0;

        while (i < lines.length) {
          const line = lines[i];
          const trimmed = line.trim();

          if (!trimmed) {
            i += 1;
            continue;
          }

          const fenceMatch = trimmed.startsWith(codeFence)
            ? [trimmed, trimmed.slice(codeFence.length).trim()]
            : null;
          if (fenceMatch) {
            const language = fenceMatch[1] || '';
            const codeLines = [];
            i += 1;
            while (i < lines.length && !lines[i].trim().startsWith(codeFence)) {
              codeLines.push(lines[i]);
              i += 1;
            }
            if (i < lines.length) {
              i += 1;
            }
            blocks.push({ type: 'code', language, text: codeLines.join('\\n') });
            continue;
          }

          if (/^#{1,3}\\s+/.test(trimmed)) {
            blocks.push({ type: 'heading', text: trimmed.replace(/^#{1,3}\\s+/, '') });
            i += 1;
            continue;
          }

          if (/^>\\s?/.test(trimmed)) {
            const quoteLines = [];
            while (i < lines.length && /^>\\s?/.test(lines[i].trim())) {
              quoteLines.push(lines[i].trim().replace(/^>\\s?/, ''));
              i += 1;
            }
            blocks.push({ type: 'quote', text: quoteLines.join(' ') });
            continue;
          }

          const unordered = trimmed.match(/^([-*])\\s+(.+)$/);
          const ordered = trimmed.match(/^(\\d+)\\.\\s+(.+)$/);
          if (unordered || ordered) {
            const orderedList = Boolean(ordered);
            const items = [];
            while (i < lines.length) {
              const current = lines[i].trim();
              const match = orderedList ? current.match(/^(\\d+)\\.\\s+(.+)$/) : current.match(/^([-*])\\s+(.+)$/);
              if (!match) {
                break;
              }
              items.push(match[2]);
              i += 1;
            }
            blocks.push({ type: 'list', ordered: orderedList, items });
            continue;
          }

          const paragraphLines = [];
          while (i < lines.length) {
            const current = lines[i];
            const currentTrimmed = current.trim();
            if (!currentTrimmed) {
              i += 1;
              break;
            }
            if (currentTrimmed.startsWith(codeFence) || /^#{1,3}\\s+/.test(currentTrimmed) || /^>\\s?/.test(currentTrimmed) || /^([-*])\\s+/.test(currentTrimmed) || /^(\\d+)\\.\\s+/.test(currentTrimmed)) {
              break;
            }
            paragraphLines.push(currentTrimmed);
            i += 1;
          }
          blocks.push({ type: 'paragraph', text: paragraphLines.join(' ') });
        }

        return blocks;
      }

      function renderBlock(block) {
        if (block.type === 'code') {
          return '<pre class="code-block">' + escapeHtml(block.text) + '</pre>';
        }
        if (block.type === 'heading') {
          return '<h3 class="message-heading">' + renderInline(block.text) + '</h3>';
        }
        if (block.type === 'quote') {
          return '<blockquote class="message-quote">' + renderInline(block.text) + '</blockquote>';
        }
        if (block.type === 'list') {
          const tag = block.ordered ? 'ol' : 'ul';
          return '<' + tag + ' class="message-list">' + block.items.map((item) => '<li>' + renderInline(item) + '</li>').join('') + '</' + tag + '>';
        }
        return '<p class="message-paragraph">' + renderInline(block.text) + '</p>';
      }

      function renderInline(text) {
        const tokens = [];
        const inlineCodePattern = new RegExp(backtick + '([^' + backtick + ']+)' + backtick, 'g');
        let source = String(text || '');

        source = source.replace(inlineCodePattern, (_, code) => stashToken(tokens, '<code>' + escapeHtml(code) + '</code>'));
        source = source.replace(/\\*\\*([^*]+)\\*\\*/g, (_, strong) => stashToken(tokens, '<strong>' + escapeHtml(strong) + '</strong>'));
        source = source.replace(/(^|\\s)\\*([^*]+)\\*(?=\\s|$)/g, (match, prefix, emphasis) => prefix + stashToken(tokens, '<em>' + escapeHtml(emphasis) + '</em>'));
        source = escapeHtml(source);
        source = source.replace(/(https?:\\/\\/[^\\s<]+)/g, (url) => '<a class="inline-link" href="' + url + '">' + url + '</a>');

        return restoreTokens(source, tokens);
      }

      function stashToken(tokens, html) {
        const key = '@@TOKEN_' + tokens.length + '@@';
        tokens.push({ key, html });
        return key;
      }

      function restoreTokens(text, tokens) {
        let output = text;
        tokens.forEach((token) => {
          output = output.replaceAll(token.key, token.html);
        });
        return output;
      }

      function parseJson(text) {
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      }

      function prettyJson(text) {
        const parsed = parseJson(text);
        if (parsed === null) {
          return String(text || '');
        }
        return JSON.stringify(parsed, null, 2);
      }

      function formatValue(value) {
        if (value === null) {
          return 'null';
        }
        if (typeof value === 'string') {
          return value;
        }
        if (typeof value === 'number' || typeof value === 'boolean') {
          return String(value);
        }
        return JSON.stringify(value);
      }

      function escapeHtml(text) {
        return String(text)
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;');
      }

      document.getElementById('send-input-button').addEventListener('click', () => submitSessionInput(''));
      document.getElementById('continue-submit-button').addEventListener('click', () => submitContinueRequest(false));
      document.getElementById('continue-cancel-button').addEventListener('click', () => submitContinueRequest(true));
      document.getElementById('continue-prompt-select').addEventListener('change', (event) => {
        const selected = continuePrompts.find((prompt) => prompt.id === event.target.value);
        if (selected) {
          document.getElementById('continue-prompt').value = selected.text;
        }
      });
      document.getElementById('session-search').addEventListener('input', (event) => {
        sessionSearchQuery = String(event.target.value || '').trim().toLowerCase();
        loadSessions();
      });
      document.querySelectorAll('[data-session-filter]').forEach((button) => {
        button.addEventListener('click', () => {
          sessionFilter = button.getAttribute('data-session-filter') || 'all';
          document.querySelectorAll('[data-session-filter]').forEach((node) => node.classList.toggle('active', node === button));
          loadSessions();
        });
      });
      document.querySelectorAll('[data-turn-filter]').forEach((button) => {
        button.addEventListener('click', () => {
          turnFilter = button.getAttribute('data-turn-filter') || 'all';
          document.querySelectorAll('[data-turn-filter]').forEach((node) => node.classList.toggle('active', node === button));
          if (currentSessionId) {
            loadSession(currentSessionId);
          }
        });
      });
      document.querySelectorAll('[data-tab]').forEach((button) => {
        button.addEventListener('click', () => setActiveTab(button.getAttribute('data-tab') || 'console'));
      });
      loadSessions();
    </script>
  </body>
</html>`;
}

export class HeroWebsite {
  constructor(
    private readonly auditDb: AuditDatabase,
    private readonly websitePort: number,
    private readonly options: {
      getSessionState?: (sessionId: string) => SessionRecord | undefined;
      listSessionStates?: () => SessionRecord[];
      readCanvas?: (input: { sessionId: string; state: SessionRecord }) => Promise<{ label: string; markdown: string }>;
      readTranscript?: (sessionId: string) => Promise<string[]>;
      getContinuePrompts?: () => Promise<ContinuePromptRecord[]>;
      handleSessionInput?: (input: { sessionId: string; input: string }) => Promise<{ ok: true }>;
      handleContinueRequest?: (input: {
        sessionId: string;
        prompt: string;
        hours: number | null;
        intervalMinutes: number | null;
        savePrompt: boolean;
      }) => Promise<{ text: string }>;
      handleContinueCancel?: (input: { sessionId: string }) => Promise<{ text: string }>;
      handleRuntimeSlackEvent?: (input: { sessionId: string; token: string; payload: unknown }) => Promise<{ status: number; body: unknown }>;
    } = {}
  ) {}

  createServer(): http.Server {
    return http.createServer(async (req, res) => {
      const allSessionStates = (): SessionRecord[] => this.options.listSessionStates?.() ?? [];
      const sessionStateById = (sessionId: string): SessionRecord | undefined =>
        this.options.getSessionState?.(sessionId) ?? allSessionStates().find((session) => session.sessionId === sessionId);
      const sessionStateByViewerToken = (token: string): SessionRecord | null => resolveSessionByViewerToken(token, allSessionStates());
      const sessionSummary = (session: { sessionId: string; channelId?: string; createdAt?: string; messageCount?: number }, state?: SessionRecord) => ({
        ...session,
        pendingInteraction: state?.pendingInteraction ?? null,
        taskConfig: state?.taskConfig ?? null,
        taskSource: state?.taskSource ?? buildSessionTaskSource(state?.taskConfig),
        lastError: state?.lastError ?? null,
        canvasUrl:
          state?.taskConfig?.homeKind === "canvas" && state
            ? `http://127.0.0.1:${this.websitePort}${sessionCanvasViewerPath(state)}`
            : null,
        executionUrl: state
          ? `http://127.0.0.1:${this.websitePort}${sessionViewerPath(state)}`
          : `http://127.0.0.1:${this.websitePort}/sessions/${encodeURIComponent(session.sessionId)}`,
        executionTarget: `tmux:${session.sessionId}`
      });
      const writeJson = (status: number, body: unknown): void => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      const readRequestBody = async (): Promise<Buffer> => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
      };
      const parseJsonBody = async <T>(): Promise<T> => {
        return JSON.parse((await readRequestBody()).toString("utf8") || "{}") as T;
      };

      const sessionPagePattern = new RegExp("^/sessions/[^/]+$");
      const sessionCanvasPagePattern = new RegExp("^/sessions/([^/]+)/canvas$");
      const sharedSessionPagePattern = new RegExp("^/session-access/([^/]+)$");
      const sharedSessionCanvasPagePattern = new RegExp("^/session-access/([^/]+)/canvas$");
      const messagesPattern = new RegExp("^/api/sessions/([^/]+)/messages$");
      const spansPattern = new RegExp("^/api/sessions/([^/]+)/spans$");
      const transcriptPattern = new RegExp("^/api/sessions/([^/]+)/transcript$");
      const canvasPattern = new RegExp("^/api/sessions/([^/]+)/canvas$");
      const continuePattern = new RegExp("^/api/sessions/([^/]+)/continue$");
      const sharedSessionPattern = new RegExp("^/api/session-access/([^/]+)/session$");
      const sharedMessagesPattern = new RegExp("^/api/session-access/([^/]+)/messages$");
      const sharedSpansPattern = new RegExp("^/api/session-access/([^/]+)/spans$");
      const sharedTranscriptPattern = new RegExp("^/api/session-access/([^/]+)/transcript$");
      const sharedCanvasPattern = new RegExp("^/api/session-access/([^/]+)/canvas$");
      const sharedInputPattern = new RegExp("^/api/session-access/([^/]+)/input$");
      const sharedContinuePattern = new RegExp("^/api/session-access/([^/]+)/continue$");
      const runtimeSlackPattern = new RegExp("^/api/internal/sessions/([^/]+)/slack$");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && (url.pathname === "/" || sessionPagePattern.test(url.pathname))) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderHtml());
        return;
      }

      const sessionCanvasPageMatch = sessionCanvasPagePattern.exec(url.pathname);
      if (req.method === "GET" && sessionCanvasPageMatch) {
        const sessionId = decodeURIComponent(sessionCanvasPageMatch[1]);
        const state = sessionStateById(sessionId);
        const canvasId = state ? resolveBoundSlackCanvasId(state) : "";
        if (!state || state.taskConfig.homeKind !== "canvas" || !canvasId) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Canvas not found.");
          return;
        }
        const taskHome = this.options.readCanvas
          ? await this.options.readCanvas({ sessionId, state })
          : await readBoundSlackCanvas({
              label: state.taskConfig.homeLabel ?? "Hero Tasks",
              env: {
                ...process.env,
                HERO_TASK_SLACK_CANVAS_ID: canvasId
              }
            });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          renderCanvasHtml({
            sessionId,
            label: taskHome.label,
            markdown: taskHome.markdown,
            backUrl: `/sessions/${encodeURIComponent(sessionId)}`
          })
        );
        return;
      }

      const sharedSessionPageMatch = sharedSessionPagePattern.exec(url.pathname);
      if (req.method === "GET" && sharedSessionPageMatch) {
        const token = decodeURIComponent(sharedSessionPageMatch[1]);
        const state = sessionStateByViewerToken(token);
        if (!state) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Session not found.");
          return;
        }
        const messages = this.auditDb.listMessages(state.sessionId).map((message) => ({
          role: message.role,
          direction: message.direction,
          createdAt: message.createdAt,
          body: message.body
        }));
        const transcriptLines = this.options.readTranscript ? await this.options.readTranscript(state.sessionId) : [];
        const executionUrl = `http://127.0.0.1:${this.websitePort}${sessionViewerPath(state)}`;
        const canvasUrl =
          state.taskConfig.homeKind === "canvas" && resolveBoundSlackCanvasId(state)
            ? `http://127.0.0.1:${this.websitePort}${sessionCanvasViewerPath(state)}`
            : null;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          renderSharedSessionHtml({
            session: state,
            executionUrl,
            canvasUrl,
            messages,
            transcriptText: transcriptLines.join("\n\n")
          })
        );
        return;
      }

      const sharedSessionCanvasPageMatch = sharedSessionCanvasPagePattern.exec(url.pathname);
      if (req.method === "GET" && sharedSessionCanvasPageMatch) {
        const token = decodeURIComponent(sharedSessionCanvasPageMatch[1]);
        const state = sessionStateByViewerToken(token);
        const canvasId = state ? resolveBoundSlackCanvasId(state) : "";
        if (!state || state.taskConfig.homeKind !== "canvas" || !canvasId) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Canvas not found.");
          return;
        }
        const taskHome = this.options.readCanvas
          ? await this.options.readCanvas({ sessionId: state.sessionId, state })
          : await readBoundSlackCanvas({
              label: state.taskConfig.homeLabel ?? "Hero Tasks",
              env: {
                ...process.env,
                HERO_TASK_SLACK_CANVAS_ID: canvasId
              }
            });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          renderCanvasHtml({
            sessionId: state.sessionId,
            label: taskHome.label,
            markdown: taskHome.markdown,
            backUrl: sessionViewerPath(state)
          })
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/sessions") {
        const sessions = await Promise.all(
          this.auditDb.listSessions().map(async (session) => {
            const state = sessionStateById(session.sessionId);
            return sessionSummary(session, state);
          })
        );
        writeJson(200, sessions);
        return;
      }

      const sharedSessionMatch = sharedSessionPattern.exec(url.pathname);
      if (req.method === "GET" && sharedSessionMatch) {
        const state = sessionStateByViewerToken(decodeURIComponent(sharedSessionMatch[1]));
        if (!state) {
          writeJson(404, { error: "not_found" });
          return;
        }
        const auditSession = this.auditDb.listSessions().find((session) => session.sessionId === state.sessionId) ?? {
          sessionId: state.sessionId,
          channelId: state.channelId,
          createdAt: state.createdAt,
          messageCount: this.auditDb.listMessages(state.sessionId).length
        };
        writeJson(200, sessionSummary(auditSession, state));
        return;
      }

      const messagesMatch = messagesPattern.exec(url.pathname);
      if (req.method === "GET" && messagesMatch) {
        writeJson(200, this.auditDb.listMessages(decodeURIComponent(messagesMatch[1])));
        return;
      }

      const sharedMessagesMatch = sharedMessagesPattern.exec(url.pathname);
      if (req.method === "GET" && sharedMessagesMatch) {
        const state = sessionStateByViewerToken(decodeURIComponent(sharedMessagesMatch[1]));
        if (!state) {
          writeJson(404, { error: "not_found" });
          return;
        }
        writeJson(200, this.auditDb.listMessages(state.sessionId));
        return;
      }

      const spansMatch = spansPattern.exec(url.pathname);
      if (req.method === "GET" && spansMatch) {
        writeJson(200, this.auditDb.listSpans(decodeURIComponent(spansMatch[1])));
        return;
      }

      const sharedSpansMatch = sharedSpansPattern.exec(url.pathname);
      if (req.method === "GET" && sharedSpansMatch) {
        const state = sessionStateByViewerToken(decodeURIComponent(sharedSpansMatch[1]));
        if (!state) {
          writeJson(404, { error: "not_found" });
          return;
        }
        writeJson(200, this.auditDb.listSpans(state.sessionId));
        return;
      }

      const transcriptMatch = transcriptPattern.exec(url.pathname);
      if (req.method === "GET" && transcriptMatch) {
        const sessionId = decodeURIComponent(transcriptMatch[1]);
        const lines = this.options.readTranscript ? await this.options.readTranscript(sessionId) : [];
        writeJson(200, { sessionId, lines, text: lines.join("\\n\\n") });
        return;
      }

      const sharedTranscriptMatch = sharedTranscriptPattern.exec(url.pathname);
      if (req.method === "GET" && sharedTranscriptMatch) {
        const state = sessionStateByViewerToken(decodeURIComponent(sharedTranscriptMatch[1]));
        if (!state) {
          writeJson(404, { error: "not_found" });
          return;
        }
        const lines = this.options.readTranscript ? await this.options.readTranscript(state.sessionId) : [];
        writeJson(200, { sessionId: state.sessionId, lines, text: lines.join("\\n\\n") });
        return;
      }

      const canvasMatch = canvasPattern.exec(url.pathname);
      if (req.method === "GET" && canvasMatch) {
        const sessionId = decodeURIComponent(canvasMatch[1]);
        const state = sessionStateById(sessionId);
        const canvasId = state ? resolveBoundSlackCanvasId(state) : "";
        if (!state || state.taskConfig.homeKind !== "canvas" || !canvasId) {
          writeJson(404, { error: "not_found" });
          return;
        }
        const taskHome = this.options.readCanvas
          ? await this.options.readCanvas({ sessionId, state })
          : await readBoundSlackCanvas({
              label: state.taskConfig.homeLabel ?? "Hero Tasks",
              env: {
                ...process.env,
                HERO_TASK_SLACK_CANVAS_ID: canvasId
              }
            });
        writeJson(200, {
          sessionId,
          label: taskHome.label,
          markdown: taskHome.markdown,
          canvasUrl: `http://127.0.0.1:${this.websitePort}${sessionCanvasViewerPath(state)}`
        });
        return;
      }

      const sharedCanvasMatch = sharedCanvasPattern.exec(url.pathname);
      if (req.method === "GET" && sharedCanvasMatch) {
        const state = sessionStateByViewerToken(decodeURIComponent(sharedCanvasMatch[1]));
        const canvasId = state ? resolveBoundSlackCanvasId(state) : "";
        if (!state || state.taskConfig.homeKind !== "canvas" || !canvasId) {
          writeJson(404, { error: "not_found" });
          return;
        }
        const taskHome = this.options.readCanvas
          ? await this.options.readCanvas({ sessionId: state.sessionId, state })
          : await readBoundSlackCanvas({
              label: state.taskConfig.homeLabel ?? "Hero Tasks",
              env: {
                ...process.env,
                HERO_TASK_SLACK_CANVAS_ID: canvasId
              }
            });
        writeJson(200, {
          sessionId: state.sessionId,
          label: taskHome.label,
          markdown: taskHome.markdown,
          canvasUrl: `http://127.0.0.1:${this.websitePort}${sessionCanvasViewerPath(state)}`
        });
        return;
      }

      const inputMatch = new RegExp("^/api/sessions/([^/]+)/input$").exec(url.pathname);
      if (req.method === "POST" && inputMatch) {
        if (!this.options.handleSessionInput) {
          writeJson(404, { error: "not_found" });
          return;
        }
        let payload: { input?: unknown };
        try {
          payload = await parseJsonBody<{ input?: unknown }>();
        } catch {
          writeJson(400, { error: "invalid_json" });
          return;
        }
        const input = typeof payload.input === "string" ? payload.input.trim() : "";
        if (!input) {
          writeJson(400, { error: "missing_input" });
          return;
        }
        try {
          await this.options.handleSessionInput({
            sessionId: decodeURIComponent(inputMatch[1]),
            input
          });
          writeJson(200, { ok: true });
        } catch (error) {
          writeJson(400, { error: (error as Error).message });
        }
        return;
      }

      const sharedInputMatch = sharedInputPattern.exec(url.pathname);
      if (req.method === "POST" && sharedInputMatch) {
        if (!this.options.handleSessionInput) {
          writeJson(404, { error: "not_found" });
          return;
        }
        const state = sessionStateByViewerToken(decodeURIComponent(sharedInputMatch[1]));
        if (!state) {
          writeJson(404, { error: "not_found" });
          return;
        }
        let payload: { input?: unknown };
        try {
          payload = await parseJsonBody<{ input?: unknown }>();
        } catch {
          writeJson(400, { error: "invalid_json" });
          return;
        }
        const input = typeof payload.input === "string" ? payload.input.trim() : "";
        if (!input) {
          writeJson(400, { error: "missing_input" });
          return;
        }
        try {
          await this.options.handleSessionInput({
            sessionId: state.sessionId,
            input
          });
          writeJson(200, { ok: true });
        } catch (error) {
          writeJson(400, { error: (error as Error).message });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/continue-prompts") {
        const prompts = this.options.getContinuePrompts ? await this.options.getContinuePrompts() : [];
        writeJson(200, prompts);
        return;
      }

      const continueMatch = continuePattern.exec(url.pathname);
      const sharedContinueMatch = sharedContinuePattern.exec(url.pathname);
      if (req.method === "POST" && (continueMatch || sharedContinueMatch)) {
        const sharedState = sharedContinueMatch ? sessionStateByViewerToken(decodeURIComponent(sharedContinueMatch[1])) : null;
        if (sharedContinueMatch && !sharedState) {
          writeJson(404, { error: "not_found" });
          return;
        }
        let payload: {
          prompt?: unknown;
          hours?: unknown;
          intervalMinutes?: unknown;
          savePrompt?: unknown;
          cancel?: unknown;
        };
        try {
          payload = await parseJsonBody<{
            prompt?: unknown;
            hours?: unknown;
            intervalMinutes?: unknown;
            savePrompt?: unknown;
            cancel?: unknown;
          }>();
        } catch {
          writeJson(400, { error: "invalid_json" });
          return;
        }
        const sessionId = sharedState?.sessionId ?? decodeURIComponent(continueMatch![1]);
        try {
          if (payload.cancel === true) {
            if (!this.options.handleContinueCancel) {
              throw new Error("Continue cancel is not available.");
            }
            const result = await this.options.handleContinueCancel({ sessionId });
            writeJson(200, { ok: true, message: result.text });
            return;
          }
          if (!this.options.handleContinueRequest) {
            throw new Error("Continue scheduling is not available.");
          }
          const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
          if (!prompt) {
            throw new Error("missing_prompt");
          }
          const hours = payload.hours === null || payload.hours === undefined ? null : Number(payload.hours);
          const intervalMinutes = payload.intervalMinutes === null || payload.intervalMinutes === undefined ? null : Number(payload.intervalMinutes);
          const result = await this.options.handleContinueRequest({
            sessionId,
            prompt,
            hours: Number.isFinite(hours) ? hours : null,
            intervalMinutes: Number.isFinite(intervalMinutes) ? intervalMinutes : null,
            savePrompt: payload.savePrompt !== false
          });
          writeJson(200, { ok: true, message: result.text });
        } catch (error) {
          writeJson(400, { error: (error as Error).message });
        }
        return;
      }

      const runtimeSlackMatch = runtimeSlackPattern.exec(url.pathname);
      if (req.method === "POST" && runtimeSlackMatch) {
        if (!this.options.handleRuntimeSlackEvent) {
          writeJson(404, { error: "not_found" });
          return;
        }
        let payload: unknown;
        try {
          payload = await parseJsonBody<unknown>();
        } catch {
          writeJson(400, { error: "invalid_json" });
          return;
        }
        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
        const result = await this.options.handleRuntimeSlackEvent({
          sessionId: decodeURIComponent(runtimeSlackMatch[1]),
          token,
          payload
        });
        res.writeHead(result.status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result.body));
        return;
      }

      writeJson(404, { error: "not_found" });
    });
  }
}

export { renderHtml };
