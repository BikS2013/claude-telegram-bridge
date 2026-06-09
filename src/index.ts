/**
 * claude-telegram-bridge — entry point.
 *
 * Wiring: config → state dirs → audit → SdkDriver → TelegramBridge.
 * Graceful shutdown on SIGINT/SIGTERM.
 */

import { loadConfig, ensureStateDirs, ConfigError } from './config.js';
import { appendAudit } from './audit.js';
import { SdkDriver } from './sdk-driver.js';
import { TelegramBridge } from './telegram.js';

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  ensureStateDirs(cfg);

  appendAudit(cfg.logsDir, {
    ts: new Date().toISOString(),
    direction: 'system',
    meta: {
      event: 'bridge_starting',
      workdir: cfg.claudeWorkdir,
      permissionMode: cfg.permissionMode,
      allowedUsers: cfg.allowedUserIds.length,
    },
  });

  const driver = new SdkDriver(cfg);
  const bridge = new TelegramBridge(cfg, driver);

  await driver.start();
  await bridge.start();

  process.stdout.write('claude-telegram-bridge is running (long-polling). Ctrl+C to stop.\n');

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`\nReceived ${signal} — shutting down...\n`);
    appendAudit(cfg.logsDir, {
      ts: new Date().toISOString(),
      direction: 'system',
      meta: { event: 'bridge_stopping', signal },
    });
    try {
      await bridge.stop();
      await driver.stop();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${String(err?.stack ?? err)}\n`);
  process.exit(1);
});
