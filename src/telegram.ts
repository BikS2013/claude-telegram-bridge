/**
 * Telegram side of the bridge (grammY, long-polling).
 *
 * - Allowlist gate: non-allowed users are silently ignored (audit-only) —
 *   no reply leaks the bot's existence.
 * - Photos/documents are downloaded to state/inbox/ and surfaced to Claude
 *   as "[attached file: <abs path>]" appended to the caption.
 * - Typing indicator every ~5 s while a turn is in flight.
 * - Replies are sent as plain text (no parse_mode) chunked at 4096 chars.
 *   MarkdownV2 formatting is a documented future enhancement.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Bot, GrammyError } from 'grammy';
import type { Context } from 'grammy';
import type { Config } from './config.js';
import type { ClaudeDriver } from './driver.js';
import { isAllowed, denialRecord } from './access.js';
import { chunkText } from './chunk.js';
import { appendAudit } from './audit.js';

const TYPING_INTERVAL_MS = 5_000;

const HELP_TEXT =
  'claude-telegram-bridge is running.\n' +
  'Send me a text message (or a photo/document with a caption) and I will ' +
  'forward it to the Claude Code session. Replies come back here.';

export class TelegramBridge {
  private readonly bot: Bot;
  private readonly cfg: Config;
  private readonly driver: ClaudeDriver;

  constructor(cfg: Config, driver: ClaudeDriver) {
    this.cfg = cfg;
    this.driver = driver;
    this.bot = new Bot(cfg.botToken);
    this.wire();
  }

  async start(): Promise<void> {
    // bot.start() resolves only when polling stops; do not await it here.
    void this.bot.start({
      onStart: (me) => {
        appendAudit(this.cfg.logsDir, {
          ts: new Date().toISOString(),
          direction: 'system',
          meta: { event: 'bot_started', username: me.username },
        });
      },
    });
  }

  async stop(): Promise<void> {
    await this.bot.stop();
    appendAudit(this.cfg.logsDir, {
      ts: new Date().toISOString(),
      direction: 'system',
      meta: { event: 'bot_stopped' },
    });
  }

  // ---------------------------------------------------------------- private

  private wire(): void {
    this.bot.command('start', async (ctx) => {
      if (!this.gate(ctx)) return;
      await ctx.reply(HELP_TEXT);
    });

    this.bot.on('message:text', async (ctx) => {
      if (!this.gate(ctx)) return;
      await this.handlePrompt(ctx, ctx.message.text);
    });

    this.bot.on('message:photo', async (ctx) => {
      if (!this.gate(ctx)) return;
      const caption = ctx.message.caption ?? '(photo)';
      const photos = ctx.message.photo;
      const best = photos[photos.length - 1]; // largest size is last
      const saved = best
        ? await this.downloadToInbox(best.file_id, best.file_unique_id)
        : undefined;
      const prompt = saved ? `${caption}\n[attached file: ${saved}]` : caption;
      await this.handlePrompt(ctx, prompt);
    });

    this.bot.on('message:document', async (ctx) => {
      if (!this.gate(ctx)) return;
      const doc = ctx.message.document;
      const caption = ctx.message.caption ?? `(document: ${doc.file_name ?? 'file'})`;
      const saved = await this.downloadToInbox(doc.file_id, doc.file_unique_id, doc.file_name);
      const prompt = saved ? `${caption}\n[attached file: ${saved}]` : caption;
      await this.handlePrompt(ctx, prompt);
    });

    this.bot.catch((err) => {
      const e = err.error;
      if (e instanceof GrammyError && e.error_code === 409) {
        process.stderr.write(
          'Telegram 409 Conflict: another getUpdates consumer is running with this ' +
            'bot token (e.g. the official plugin or a second bridge instance). ' +
            'Stop the other consumer or use a dedicated bot token.\n',
        );
      }
      appendAudit(this.cfg.logsDir, {
        ts: new Date().toISOString(),
        direction: 'system',
        meta: { event: 'bot_error', error: String(e) },
      });
    });
  }

  /** Returns true if the sender is allowlisted; otherwise audits and stays silent. */
  private gate(ctx: Context): boolean {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (userId === undefined || chatId === undefined) return false;
    if (isAllowed(userId, this.cfg)) return true;
    appendAudit(this.cfg.logsDir, denialRecord(userId, chatId, ctx.message?.text));
    return false;
  }

  private async handlePrompt(ctx: Context, prompt: string): Promise<void> {
    const chatId = ctx.chat!.id;
    const userId = ctx.from!.id;

    appendAudit(this.cfg.logsDir, {
      ts: new Date().toISOString(),
      direction: 'in',
      chatId,
      userId,
      text: prompt,
    });

    // Typing indicator while the turn is in flight.
    const sendTyping = () => void ctx.api.sendChatAction(chatId, 'typing').catch(() => {});
    sendTyping();
    const typing = setInterval(sendTyping, TYPING_INTERVAL_MS);

    try {
      await this.driver.sendMessage(prompt, async (event) => {
        const text = event.kind === 'system' ? `[bridge] ${event.text}` : event.text;
        await this.sendChunked(chatId, text);
        appendAudit(this.cfg.logsDir, {
          ts: new Date().toISOString(),
          direction: 'out',
          chatId,
          text,
          meta: { kind: event.kind },
        });
      });
    } catch (err) {
      appendAudit(this.cfg.logsDir, {
        ts: new Date().toISOString(),
        direction: 'system',
        chatId,
        meta: { event: 'turn_dispatch_failed', error: String(err) },
      });
      await this.sendChunked(chatId, `[bridge] Failed to process the message: ${String(err)}`).catch(
        () => {},
      );
    } finally {
      clearInterval(typing);
    }
  }

  private async sendChunked(chatId: number, text: string): Promise<void> {
    // Plain text, no parse_mode — avoids MarkdownV2 escaping pitfalls.
    for (const part of chunkText(text)) {
      await this.bot.api.sendMessage(chatId, part);
    }
  }

  private async downloadToInbox(
    fileId: string,
    uniqueId: string,
    originalName?: string,
  ): Promise<string | undefined> {
    try {
      const file = await this.bot.api.getFile(fileId);
      if (!file.file_path) return undefined;
      const url = `https://api.telegram.org/file/bot${this.cfg.botToken}/${file.file_path}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const ext = path.extname(originalName ?? file.file_path) || '.bin';
      const safeBase = (originalName ? path.basename(originalName, ext) : uniqueId).replace(
        /[^\w.-]+/g,
        '_',
      );
      const dest = path.join(this.cfg.inboxDir, `${Date.now()}-${safeBase}${ext}`);
      fs.mkdirSync(this.cfg.inboxDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, buf, { mode: 0o600 });
      return dest;
    } catch (err) {
      appendAudit(this.cfg.logsDir, {
        ts: new Date().toISOString(),
        direction: 'system',
        meta: { event: 'attachment_download_failed', error: String(err) },
      });
      return undefined;
    }
  }
}
