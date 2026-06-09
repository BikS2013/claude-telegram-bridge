# Project Design — claude-telegram-bridge

**Status:** v0.1.0 implemented (2026-06-09)

**Evidence chain:** `docs/reference/refined-request-claude-telegram-bridge.md` → `docs/reference/investigation-claude-telegram-bridge.md` → `docs/research/claude-agent-sdk-streaming-sessions.md` → `docs/design/plan-001-claude-telegram-bridge.md`

## Problem

The official Claude Code Telegram plugin injects inbound messages via the `--channels` CLI mechanism, which **requires the standard Anthropic API backend**. Installations configured for Google Vertex AI (`CLAUDE_CODE_USE_VERTEX`) or Microsoft Foundry (`CLAUDE_CODE_USE_FOUNDRY`) cannot use it. This component provides the same control-Claude-via-Telegram capability without `--channels`.

## Architecture

```
Telegram cloud ⇄ (long polling, grammY) ⇄ TelegramBridge ─→ ClaudeDriver (interface)
                                              │                    │
                                        access gate          SdkDriver
                                        audit JSONL               │
                                        chunking          @anthropic-ai/claude-agent-sdk
                                        typing loop       persistent streaming query()
                                        inbox downloads          │
                                                          spawns local `claude` CLI
                                                          (inherits process.env →
                                                           Vertex/Foundry passthrough)
```

### Key decisions (with rationale source)

| Decision | Rationale |
|---|---|
| Agent SDK streaming session (not per-message `claude -p`) | Investigation §Recommendation: no per-turn CLI cold start, native session continuity, `interrupt()` available, `canUseTool` hook |
| `ClaudeDriver` interface between bot and SDK | Swap-in point for a headless-CLI driver if the SDK misbehaves on the target machine |
| `env: { ...process.env }` always | Research finding: SDK `options.env` REPLACES the subprocess env; spreading is what makes Vertex/Foundry credentials flow through |
| `session_id` persisted to `state/session.json`, reopened via `options.resume` | Survives daemon/machine restarts (AC6) |
| Strict FIFO turn serialization | One Claude session, one in-flight turn — avoids interleaved responses |
| At-most-once delivery on crash | On session crash the in-flight turn fails with a "please resend" notice; no automatic redelivery (avoids duplicate side-effecting turns) |
| Allowlist by numeric Telegram user ID, silent ignore | Mirrors official plugin's policy; silent = no bot-existence leak |
| Plain-text replies, no parse_mode | Avoids MarkdownV2 escaping failures; formatting is future work |
| Exact pin `@anthropic-ai/claude-agent-sdk@0.3.170` | Pre-1.0 package with breaking minors (3 breaking changes in 0.3.142 alone) |
| Fixed `state/` path convention, not configurable | Keeps the no-config-fallback rule intact — paths are conventions, not settings |

### Permission posture

- `bypassPermissions` / `acceptEdits` → `canUseTool` allows all tools.
- `default` / `plan` → only read-only tools (Read, Glob, Grep, WebFetch, WebSearch, TodoRead, NotebookRead); everything else denied with an audited message. v1 has **no interactive permission relay** to Telegram (future work, see Issues file).

### Security

- `.env`, audit logs, session file, inbox files: mode 0600; `state/` dirs: 0700.
- No fallback configuration values — missing required vars throw `ConfigError` at startup.
- Audit trail: daily JSONL in `state/logs/` (in/out/denied/system records, text truncated at 500 chars).
- Prompt-injection surface: inbound Telegram text goes to Claude as a user turn; the allowlist is the perimeter. Group chats are out of scope in v1 (DM-only by virtue of allowlist + silent ignore).

## Module map

| File | Responsibility |
|---|---|
| `src/index.ts` | Wiring, ConfigError → exit 1, SIGINT/SIGTERM graceful shutdown |
| `src/config.ts` | Env resolution (shell > .env), validation, fixed state paths |
| `src/access.ts` | Allowlist check, denial audit record |
| `src/telegram.ts` | grammY bot: gate, prompts, attachments→inbox, typing, chunked replies, 409 diagnostics |
| `src/driver.ts` | `ClaudeDriver` interface + `ClaudeReplyEvent` union |
| `src/sdk-driver.ts` | Streaming session, resume, crash supervision, canUseTool |
| `src/chunk.ts` | 4096-char chunking (paragraph→line→space→hard) |
| `src/audit.ts` | JSONL audit writer |

## Verification on the target machine

Vertex/Foundry cannot be exercised on the development machine; final verification follows the checklist in `INSTALL.md` (§Verification).
