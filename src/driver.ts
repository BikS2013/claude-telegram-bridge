/**
 * ClaudeDriver — the abstraction boundary between the Telegram layer and
 * whatever drives Claude. telegram.ts depends ONLY on this interface, so a
 * future headless-CLI driver (claude -p --resume) can be swapped in without
 * touching the Telegram side.
 */

export type ClaudeReplyEvent =
  /** Final assistant text for the turn — deliver to the chat. */
  | { kind: 'text'; text: string }
  /** Bridge/system notice (errors, session restarts) — deliver to the chat, prefixed. */
  | { kind: 'system'; text: string };

export interface ClaudeDriver {
  /** Start the underlying session (spawn subprocess, resume persisted session). */
  start(): Promise<void>;

  /**
   * Send one user turn. Resolves when the turn completes (a result was
   * received or the turn failed). Turns are serialized internally — calls
   * made while a turn is in flight are queued FIFO.
   */
  sendMessage(text: string, onEvent: (e: ClaudeReplyEvent) => Promise<void>): Promise<void>;

  /** Graceful shutdown: end the input stream and abort the subprocess. */
  stop(): Promise<void>;
}
