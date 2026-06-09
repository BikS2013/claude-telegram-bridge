# claude-telegram-bridge

A standalone, portable TypeScript daemon that bridges **Telegram ↔ Claude Code**
using the official **Claude Agent SDK** — with **no dependency on the
`--channels` mechanism**, so it works on Claude installations configured for
**Google Vertex AI** (`CLAUDE_CODE_USE_VERTEX`) or **Microsoft Foundry**
(`CLAUDE_CODE_USE_FOUNDRY`), as well as the standard Anthropic API.

## Why not `--channels plugin:telegram@...`?

The official Telegram plugin is injected through Claude Code's `--channels`
CLI mechanism, which only works against the standard Anthropic API backend.
On machines configured for Vertex or Foundry the channel never connects. This
bridge replaces that transport: it runs its own Telegram long-polling loop and
drives Claude through the Agent SDK, inheriting the full shell environment —
so Vertex/Foundry credentials flow straight through to the Claude subprocess.

## Architecture

```
 Telegram user (allowlisted)
        │  DM text / photo / document
        ▼
 ┌─────────────────────┐    long-polling (getUpdates)
 │   Telegram Bot API  │◄───────────────────────────────┐
 └─────────┬───────────┘                                │
           ▼                                            │
 ┌──────────────────────────────────────────────────────┴──┐
 │             claude-telegram-bridge (Node daemon)        │
 │                                                         │
 │  telegram.ts ── gate (allowlist) ── audit (JSONL)       │
 │      │  prompt text (+ inbox file paths)                │
 │      ▼                                                  │
 │  driver.ts (ClaudeDriver interface)                     │
 │      ▼                                                  │
 │  sdk-driver.ts ── one persistent streaming query()      │
 │      │   • turn queue (strict FIFO, one in flight)      │
 │      │   • session.json persistence + options.resume    │
 │      │   • crash supervision (3s delay, re-query)       │
 │      │   • env: {...process.env}  ← Vertex/Foundry vars │
 │      ▼                                                  │
 │  Claude Code CLI subprocess (Agent SDK spawned)         │
 └─────────────────────────────────────────────────────────┘
           │ final result text
           ▼
   chunked ≤4096 chars → sendMessage → Telegram chat
```

State lives in a fixed convention directory `<project-root>/state/`:
`session.json` (resume id), `inbox/` (downloaded attachments), `logs/`
(daily JSONL audit trail). Dirs are 0700, files 0600.

## Quick start

```bash
# 1. Install (Node.js >= 20)
npm install

# 2. Configure — NO defaults exist; all 4 required vars must be set
cp .env.example .env && chmod 600 .env
$EDITOR .env   # TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS,
               # CLAUDE_WORKDIR, CLAUDE_PERMISSION_MODE

# 3. Build & smoke-test
npm run build
npm run smoke

# 4. Run
npm start
```

Send a DM to your bot from an allowlisted account; Claude's answer comes back
in the same chat. Follow-up messages continue the same Claude session, and
the session survives daemon restarts (`options.resume`).

## Behavior notes

- **Access control:** users not on `TELEGRAM_ALLOWED_USER_IDS` are *silently*
  ignored (no reply that would leak the bot's existence); the attempt is
  recorded in the audit log.
- **Permission modes:** in `default`/`plan` mode the bridge denies all
  non-read-only tools ("denied by bridge policy") — v1 has no interactive
  permission relay to Telegram. Use `acceptEdits` or `bypassPermissions` for
  hands-off operation.
- **Attachments:** inbound photos/documents are downloaded to `state/inbox/`
  and surfaced to Claude as `[attached file: <path>]` appended to the caption.
- **Long replies** are chunked at Telegram's 4096-char limit, plain text
  (no parse_mode).
- **Crash recovery:** if the Claude subprocess dies mid-turn, the in-flight
  message is *not* redelivered (at-most-once); the user is told to resend,
  and the session is restored from the persisted session id.
- **409 Conflict:** means another `getUpdates` consumer uses the same bot
  token — use a dedicated bot for the bridge.

## Layout

| Path | Purpose |
|---|---|
| `src/index.ts` | Entry point, wiring, graceful shutdown |
| `src/config.ts` | Env loading — throws `ConfigError`, never falls back |
| `src/access.ts` | Allowlist gate |
| `src/telegram.ts` | grammY bot: gating, typing indicator, chunking, downloads |
| `src/driver.ts` | `ClaudeDriver` interface (swap-in point for a headless-CLI driver) |
| `src/sdk-driver.ts` | Agent SDK streaming session, resume, supervision |
| `src/audit.ts` | Daily JSONL audit log (0600) |
| `src/chunk.ts` | 4096-char chunker |
| `test_scripts/` | Smoke tests (`npm run smoke`) |
