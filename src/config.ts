/**
 * Configuration loader for claude-telegram-bridge.
 *
 * Resolution order (lowest → highest): `.env` in project root → shell env.
 * dotenv does NOT override variables already present in the shell environment,
 * so shell env always wins — this matches the user's convention.
 *
 * HARD RULE: no fallback values for required settings. A missing or invalid
 * required variable throws a ConfigError naming the variable. Optional
 * variables (CLAUDE_MODEL, CLAUDE_PATH): absence means "do not pass the
 * option to the SDK" — never a substituted default.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface Config {
  readonly botToken: string;
  readonly allowedUserIds: readonly number[];
  readonly claudeWorkdir: string;
  readonly permissionMode: PermissionMode;
  readonly model?: string;
  readonly claudePath?: string;
  /** Fixed convention: <project-root>/state/ — NOT configurable. */
  readonly stateDir: string;
  readonly inboxDir: string;
  readonly logsDir: string;
  readonly sessionFile: string;
}

/** Project root = one level above the compiled dist/src/ (or src/) directory. */
export function projectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // here = <root>/dist/src when compiled, <root>/src when run from source.
  const parent = path.dirname(here);
  return path.basename(parent) === 'dist' ? path.dirname(parent) : parent;
}

function requireEnv(name: string, env: NodeJS.ProcessEnv): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new ConfigError(
      `Missing required configuration variable: ${name}. ` +
        `Set it in the shell environment or in ${path.join(projectRoot(), '.env')}.`,
    );
  }
  return value.trim();
}

function parseAllowedUserIds(raw: string): number[] {
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new ConfigError(
      'TELEGRAM_ALLOWED_USER_IDS is set but contains no user IDs. ' +
        'Provide a comma-separated list of numeric Telegram user IDs.',
    );
  }
  const ids = parts.map((p) => {
    if (!/^\d+$/.test(p)) {
      throw new ConfigError(
        `TELEGRAM_ALLOWED_USER_IDS contains a non-numeric entry: "${p}". ` +
          'Only numeric Telegram user IDs are accepted.',
      );
    }
    return Number(p);
  });
  return ids;
}

function parsePermissionMode(raw: string): PermissionMode {
  if (!(PERMISSION_MODES as readonly string[]).includes(raw)) {
    throw new ConfigError(
      `CLAUDE_PERMISSION_MODE has invalid value "${raw}". ` +
        `Legal values: ${PERMISSION_MODES.join(' | ')}.`,
    );
  }
  return raw as PermissionMode;
}

/**
 * Load and validate configuration. Throws ConfigError on any missing or
 * invalid required variable. Never substitutes defaults.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const root = projectRoot();

  // Load .env without overriding already-set shell env (dotenv default).
  dotenv.config({ path: path.join(root, '.env'), quiet: true });

  const botToken = requireEnv('TELEGRAM_BOT_TOKEN', env);
  const allowedUserIds = parseAllowedUserIds(requireEnv('TELEGRAM_ALLOWED_USER_IDS', env));
  const claudeWorkdir = requireEnv('CLAUDE_WORKDIR', env);
  const permissionMode = parsePermissionMode(requireEnv('CLAUDE_PERMISSION_MODE', env));

  if (!fs.existsSync(claudeWorkdir)) {
    throw new ConfigError(
      `CLAUDE_WORKDIR points to a directory that does not exist: ${claudeWorkdir}`,
    );
  }
  if (!fs.statSync(claudeWorkdir).isDirectory()) {
    throw new ConfigError(`CLAUDE_WORKDIR is not a directory: ${claudeWorkdir}`);
  }

  // Optional vars: absence = do not pass the option to the SDK. No defaults.
  const model = env['CLAUDE_MODEL']?.trim() || undefined;
  const claudePath = env['CLAUDE_PATH']?.trim() || undefined;

  // Fixed state-directory convention (NOT configuration).
  const stateDir = path.join(root, 'state');
  const inboxDir = path.join(stateDir, 'inbox');
  const logsDir = path.join(stateDir, 'logs');
  const sessionFile = path.join(stateDir, 'session.json');

  return Object.freeze({
    botToken,
    allowedUserIds: Object.freeze(allowedUserIds),
    claudeWorkdir,
    permissionMode,
    ...(model !== undefined ? { model } : {}),
    ...(claudePath !== undefined ? { claudePath } : {}),
    stateDir,
    inboxDir,
    logsDir,
    sessionFile,
  });
}

/** Create the fixed state directories with the mandated modes (0700). */
export function ensureStateDirs(cfg: Config): void {
  for (const dir of [cfg.stateDir, cfg.inboxDir, cfg.logsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}
