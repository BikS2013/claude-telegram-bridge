/**
 * Smoke test: config loading — missing vars throw ConfigError naming the
 * variable; invalid values are rejected; valid fake values produce a correct
 * frozen Config. Uses an isolated fake env object (loadConfig reads from the
 * passed env, so process.env / .env files cannot pollute the assertions).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, ConfigError } from '../src/config.js';

function expectConfigError(env: NodeJS.ProcessEnv, mustMention: string, label: string): void {
  try {
    loadConfig(env);
    assert.fail(`${label}: expected ConfigError, got none`);
  } catch (err) {
    assert.ok(err instanceof ConfigError, `${label}: expected ConfigError, got ${String(err)}`);
    assert.ok(
      err.message.includes(mustMention),
      `${label}: error message should mention "${mustMention}", got: ${err.message}`,
    );
  }
}

const tmpWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-smoke-'));

// 1. Each required var missing, in order → named error.
expectConfigError({}, 'TELEGRAM_BOT_TOKEN', 'missing token');
expectConfigError({ TELEGRAM_BOT_TOKEN: 'fake:token' }, 'TELEGRAM_ALLOWED_USER_IDS', 'missing allowlist');
expectConfigError(
  { TELEGRAM_BOT_TOKEN: 'fake:token', TELEGRAM_ALLOWED_USER_IDS: '123' },
  'CLAUDE_WORKDIR',
  'missing workdir',
);
expectConfigError(
  { TELEGRAM_BOT_TOKEN: 'fake:token', TELEGRAM_ALLOWED_USER_IDS: '123', CLAUDE_WORKDIR: tmpWorkdir },
  'CLAUDE_PERMISSION_MODE',
  'missing permission mode',
);

// 2. Empty string counts as missing (no fallback ever).
expectConfigError({ TELEGRAM_BOT_TOKEN: '   ' }, 'TELEGRAM_BOT_TOKEN', 'blank token');

// 3. Invalid permission mode rejected with legal values listed.
expectConfigError(
  {
    TELEGRAM_BOT_TOKEN: 'fake:token',
    TELEGRAM_ALLOWED_USER_IDS: '123',
    CLAUDE_WORKDIR: tmpWorkdir,
    CLAUDE_PERMISSION_MODE: 'yolo',
  },
  'CLAUDE_PERMISSION_MODE',
  'bad permission mode',
);

// 4. Non-numeric allowlist entry rejected.
expectConfigError(
  {
    TELEGRAM_BOT_TOKEN: 'fake:token',
    TELEGRAM_ALLOWED_USER_IDS: '123,abc',
    CLAUDE_WORKDIR: tmpWorkdir,
    CLAUDE_PERMISSION_MODE: 'acceptEdits',
  },
  'non-numeric',
  'non-numeric allowlist',
);

// 5. Allowlist with only separators rejected.
expectConfigError(
  {
    TELEGRAM_BOT_TOKEN: 'fake:token',
    TELEGRAM_ALLOWED_USER_IDS: ' , ,',
    CLAUDE_WORKDIR: tmpWorkdir,
    CLAUDE_PERMISSION_MODE: 'acceptEdits',
  },
  'TELEGRAM_ALLOWED_USER_IDS',
  'empty allowlist',
);

// 6. Nonexistent workdir rejected.
expectConfigError(
  {
    TELEGRAM_BOT_TOKEN: 'fake:token',
    TELEGRAM_ALLOWED_USER_IDS: '123',
    CLAUDE_WORKDIR: '/nonexistent/path/ctb-smoke',
    CLAUDE_PERMISSION_MODE: 'acceptEdits',
  },
  'does not exist',
  'nonexistent workdir',
);

// 7. Valid fake values → correct, frozen Config; fixed state-dir convention.
const cfg = loadConfig({
  TELEGRAM_BOT_TOKEN: 'fake:token',
  TELEGRAM_ALLOWED_USER_IDS: ' 123, 456 ',
  CLAUDE_WORKDIR: tmpWorkdir,
  CLAUDE_PERMISSION_MODE: 'acceptEdits',
  CLAUDE_MODEL: 'claude-sonnet-4-5',
});
assert.equal(cfg.botToken, 'fake:token');
assert.deepEqual([...cfg.allowedUserIds], [123, 456]);
assert.equal(cfg.claudeWorkdir, tmpWorkdir);
assert.equal(cfg.permissionMode, 'acceptEdits');
assert.equal(cfg.model, 'claude-sonnet-4-5');
assert.equal(cfg.claudePath, undefined, 'absent optional var stays undefined — no default');
assert.ok(Object.isFrozen(cfg), 'config must be frozen');
assert.ok(cfg.stateDir.endsWith(path.join('claude-telegram-bridge', 'state')), `stateDir: ${cfg.stateDir}`);
assert.equal(cfg.inboxDir, path.join(cfg.stateDir, 'inbox'));
assert.equal(cfg.logsDir, path.join(cfg.stateDir, 'logs'));
assert.equal(cfg.sessionFile, path.join(cfg.stateDir, 'session.json'));

fs.rmSync(tmpWorkdir, { recursive: true, force: true });
console.log('smoke-config: PASS');
