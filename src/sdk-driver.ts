/**
 * SdkDriver — ClaudeDriver implementation on top of @anthropic-ai/claude-agent-sdk.
 *
 * Architecture (per docs/research/claude-agent-sdk-streaming-sessions.md):
 * - One long-lived query() call in streaming-input mode: the prompt is a
 *   pushable AsyncIterable<SDKUserMessage>; each Telegram message becomes one
 *   yielded user turn. The CLI subprocess stays alive between turns.
 * - session_id is captured from the system/init message and persisted to
 *   state/session.json; on restart we reopen with options.resume.
 * - options.env REPLACES the subprocess environment (SDK 0.2.113/0.3.149
 *   behavior) — we always spread {...process.env} so Vertex/Foundry
 *   credentials (CLAUDE_CODE_USE_VERTEX / CLAUDE_CODE_USE_FOUNDRY etc.)
 *   flow through.
 * - Crash supervision: if the for-await loop throws, the in-flight turn is
 *   failed with a system event (at-most-once delivery — the message is NOT
 *   redelivered automatically; the user can resend), we wait 3 s, rebuild the
 *   input iterable and re-query() with the persisted session id.
 * - Turn serialization: strictly one in-flight turn; sendMessage calls queue
 *   FIFO on an internal promise chain.
 *
 * Permission posture (documented behavior):
 * - permissionMode bypassPermissions / acceptEdits → canUseTool allows
 *   everything that reaches it.
 * - permissionMode default / plan → canUseTool allows only read-only tools
 *   (Read, Glob, Grep, WebFetch, WebSearch, TodoRead, NotebookRead) and
 *   denies everything else with "denied by bridge policy". v1 has NO
 *   interactive permission relay to Telegram — recorded as future work in
 *   "Issues - Pending Items.md".
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  query,
  type SDKUserMessage,
  type CanUseTool,
  type PermissionResult,
  type Options,
} from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeDriver, ClaudeReplyEvent } from './driver.js';
import type { Config } from './config.js';
import { appendAudit } from './audit.js';

const RESTART_DELAY_MS = 3_000;

const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'TodoRead',
  'NotebookRead',
]);

interface SessionFileData {
  sessionId: string;
  cwd: string;
  updatedAt: string;
}

interface InFlightTurn {
  onEvent: (e: ClaudeReplyEvent) => Promise<void>;
  resolve: () => void;
  /** Text accumulated from assistant messages, fallback if result.result is empty. */
  assistantBuffer: string;
}

/** Pushable async iterable: queue + promise wake-up. */
class PushableUserStream implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(msg: SDKUserMessage): void {
    if (this.closed) return;
    this.queue.push(msg);
    this.wake?.();
    this.wake = null;
  }

  end(): void {
    this.closed = true;
    this.wake?.();
    this.wake = null;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

function userEnvelope(text: string): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    session_id: '',
  } as SDKUserMessage;
}

export class SdkDriver implements ClaudeDriver {
  private readonly cfg: Config;
  private stream: PushableUserStream = new PushableUserStream();
  private abort: AbortController = new AbortController();
  private sessionId: string | undefined;
  private currentTurn: InFlightTurn | null = null;
  /** FIFO serialization of turns. */
  private turnChain: Promise<void> = Promise.resolve();
  private stopping = false;
  private loopPromise: Promise<void> | null = null;

  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  async start(): Promise<void> {
    this.sessionId = this.loadSessionId();
    this.openSession();
  }

  async sendMessage(
    text: string,
    onEvent: (e: ClaudeReplyEvent) => Promise<void>,
  ): Promise<void> {
    if (this.stopping) {
      throw new Error('driver is stopping; message rejected');
    }
    const run = this.turnChain.then(() => this.runTurn(text, onEvent));
    // Keep the chain alive even if a turn rejects.
    this.turnChain = run.catch(() => {});
    return run;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stream.end();
    this.abort.abort();
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
    }
    appendAudit(this.cfg.logsDir, {
      ts: new Date().toISOString(),
      direction: 'system',
      meta: { event: 'driver_stopped' },
    });
  }

  // ---------------------------------------------------------------- private

  private runTurn(
    text: string,
    onEvent: (e: ClaudeReplyEvent) => Promise<void>,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      this.currentTurn = { onEvent, resolve, assistantBuffer: '' };
      this.stream.push(userEnvelope(text));
    });
  }

  private buildOptions(): Options {
    const opts: Options = {
      cwd: this.cfg.claudeWorkdir,
      permissionMode: this.cfg.permissionMode,
      // CRITICAL: options.env REPLACES the subprocess env — always spread
      // process.env so PATH/HOME and Vertex/Foundry credentials pass through.
      env: { ...process.env },
      includePartialMessages: false,
      settingSources: ['user', 'project'],
      canUseTool: this.makeCanUseTool(),
      abortController: this.abort,
      ...(this.sessionId !== undefined ? { resume: this.sessionId } : {}),
      ...(this.cfg.model !== undefined ? { model: this.cfg.model } : {}),
      ...(this.cfg.claudePath !== undefined
        ? { pathToClaudeCodeExecutable: this.cfg.claudePath }
        : {}),
      ...(this.cfg.permissionMode === 'bypassPermissions'
        ? { allowDangerouslySkipPermissions: true }
        : {}),
    };
    return opts;
  }

  private makeCanUseTool(): CanUseTool {
    const mode = this.cfg.permissionMode;
    return async (toolName, input): Promise<PermissionResult> => {
      if (mode === 'bypassPermissions' || mode === 'acceptEdits') {
        return { behavior: 'allow', updatedInput: input };
      }
      // 'default' | 'plan': read-only tools only — v1 has no interactive
      // permission relay to Telegram.
      if (READ_ONLY_TOOLS.has(toolName)) {
        return { behavior: 'allow', updatedInput: input };
      }
      appendAudit(this.cfg.logsDir, {
        ts: new Date().toISOString(),
        direction: 'system',
        meta: { event: 'tool_denied', toolName, permissionMode: mode },
      });
      return {
        behavior: 'deny',
        message: `denied by bridge policy (permission mode: ${mode})`,
      };
    };
  }

  private openSession(): void {
    this.stream = new PushableUserStream();
    this.abort = new AbortController();
    const q = query({ prompt: this.stream, options: this.buildOptions() });
    this.loopPromise = this.consumeLoop(q);
  }

  private async consumeLoop(q: AsyncIterable<unknown>): Promise<void> {
    try {
      for await (const raw of q) {
        const msg = raw as Record<string, unknown> & { type: string };

        if (msg.type === 'system' && (msg as { subtype?: string }).subtype === 'init') {
          const sid = (msg as { session_id?: string }).session_id;
          if (sid) {
            this.sessionId = sid;
            this.saveSessionId(sid);
            appendAudit(this.cfg.logsDir, {
              ts: new Date().toISOString(),
              direction: 'system',
              meta: { event: 'session_init', sessionId: sid },
            });
          }
          continue;
        }

        if (msg.type === 'assistant' && this.currentTurn) {
          // Collect text blocks as a fallback for the final result text.
          const content = (msg as { message?: { content?: unknown } }).message?.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block && typeof block === 'object' && (block as { type?: string }).type === 'text') {
                this.currentTurn.assistantBuffer += (block as { text?: string }).text ?? '';
              }
            }
          }
          continue;
        }

        if (msg.type === 'result') {
          const turn = this.currentTurn;
          this.currentTurn = null;
          const subtype = (msg as { subtype?: string }).subtype;
          // Keep the session id fresh (also present on result messages).
          const sid = (msg as { session_id?: string }).session_id;
          if (sid && sid !== this.sessionId) {
            this.sessionId = sid;
            this.saveSessionId(sid);
          }
          if (!turn) continue;
          if (subtype === 'success') {
            const resultText = (msg as { result?: string }).result;
            const text =
              resultText && resultText.length > 0 ? resultText : turn.assistantBuffer;
            await turn.onEvent({ kind: 'text', text });
          } else {
            const errors = (msg as { errors?: string[] }).errors;
            const detail = Array.isArray(errors) && errors.length > 0 ? ` — ${errors.join('; ')}` : '';
            await turn.onEvent({
              kind: 'system',
              text: `Claude turn failed (${subtype ?? 'unknown error'})${detail}`,
            });
          }
          turn.resolve();
        }
      }
      // Generator completed normally — input iterable exhausted (stop()).
    } catch (err) {
      if (this.stopping) return;
      appendAudit(this.cfg.logsDir, {
        ts: new Date().toISOString(),
        direction: 'system',
        meta: { event: 'session_crash', error: String(err) },
      });
      // Fail the in-flight turn (at-most-once: no automatic redelivery).
      const turn = this.currentTurn;
      this.currentTurn = null;
      if (turn) {
        await turn
          .onEvent({
            kind: 'system',
            text:
              'The Claude session crashed while processing your message. ' +
              'The session is being restored — please resend your last message.',
          })
          .catch(() => {});
        turn.resolve();
      }
      await new Promise((r) => setTimeout(r, RESTART_DELAY_MS));
      if (this.stopping) return;
      appendAudit(this.cfg.logsDir, {
        ts: new Date().toISOString(),
        direction: 'system',
        meta: { event: 'session_restart', resume: this.sessionId ?? null },
      });
      this.openSession();
    }
  }

  private loadSessionId(): string | undefined {
    try {
      const raw = fs.readFileSync(this.cfg.sessionFile, 'utf8');
      const data = JSON.parse(raw) as SessionFileData;
      // Only resume sessions created for the same working directory.
      if (data.cwd === this.cfg.claudeWorkdir && typeof data.sessionId === 'string') {
        return data.sessionId;
      }
      return undefined;
    } catch {
      return undefined; // first run — no session file yet
    }
  }

  private saveSessionId(sessionId: string): void {
    const data: SessionFileData = {
      sessionId,
      cwd: this.cfg.claudeWorkdir,
      updatedAt: new Date().toISOString(),
    };
    try {
      fs.mkdirSync(path.dirname(this.cfg.sessionFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.cfg.sessionFile, JSON.stringify(data, null, 2), { mode: 0o600 });
    } catch (err) {
      process.stderr.write(`failed to persist session id: ${String(err)}\n`);
    }
  }
}
