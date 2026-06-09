/**
 * Access control: numeric Telegram user-ID allowlist.
 *
 * Policy: unknown users get NO reply at all (silent ignore) to avoid leaking
 * the bot's existence — the denial is recorded in the audit log only.
 */

import type { Config } from './config.js';
import type { AuditRecord } from './audit.js';

export function isAllowed(userId: number, cfg: Pick<Config, 'allowedUserIds'>): boolean {
  return cfg.allowedUserIds.includes(userId);
}

/** Format an audit record for a silently-denied inbound message. */
export function denialRecord(
  userId: number,
  chatId: number,
  text: string | undefined,
): AuditRecord {
  return {
    ts: new Date().toISOString(),
    direction: 'denied',
    chatId,
    userId,
    ...(text !== undefined ? { text } : {}),
    meta: { reason: 'user not on allowlist; silently ignored' },
  };
}
