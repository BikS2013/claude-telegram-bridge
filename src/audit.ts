/**
 * Append-only JSONL audit log. One file per day: audit-YYYY-MM-DD.jsonl,
 * created with mode 0600 inside the fixed state/logs/ directory.
 *
 * The bot token is NEVER written here. Text payloads are truncated to
 * 500 characters to keep the trail compact.
 */

import fs from 'node:fs';
import path from 'node:path';

export type AuditDirection = 'in' | 'out' | 'system' | 'denied';

export interface AuditRecord {
  ts: string;
  direction: AuditDirection;
  chatId?: number;
  userId?: number;
  text?: string;
  meta?: Record<string, unknown>;
}

const TEXT_TRUNCATE = 500;

function auditFilePath(logsDir: string, now: Date): string {
  const day = now.toISOString().slice(0, 10); // YYYY-MM-DD
  return path.join(logsDir, `audit-${day}.jsonl`);
}

export function appendAudit(logsDir: string, record: AuditRecord): void {
  const sanitized: AuditRecord = {
    ...record,
    ...(record.text !== undefined
      ? { text: record.text.length > TEXT_TRUNCATE ? record.text.slice(0, TEXT_TRUNCATE) + '…' : record.text }
      : {}),
  };
  const file = auditFilePath(logsDir, new Date());
  const line = JSON.stringify(sanitized) + '\n';
  try {
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch (err) {
    // Auditing must never crash the daemon.
    process.stderr.write(`audit write failed: ${String(err)}\n`);
  }
}
