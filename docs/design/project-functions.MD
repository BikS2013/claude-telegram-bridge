# Project Functions — claude-telegram-bridge

Functional requirements and feature descriptions. Status: ✅ implemented in v0.1.0, 🔜 future work.

| # | Function | Description | Status |
|---|---|---|---|
| F1 | Telegram inbound relay | Receive DMs (text, photo, document) via Bot API long polling and forward to the Claude session as user turns | ✅ |
| F2 | Claude outbound relay | Extract the final text of each Claude turn and send it back to the originating chat, chunked at 4096 chars | ✅ |
| F3 | Backend independence | Work with Claude Code configured for the standard Anthropic API, Google Vertex AI, or Microsoft Foundry — by spawning the local CLI with full env passthrough, never using `--channels` | ✅ |
| F4 | Session continuity | One persistent Claude session; `session_id` persisted and resumed across daemon restarts (same working directory only) | ✅ |
| F5 | Access control | Allowlist of numeric Telegram user IDs; unknown senders silently ignored and audited | ✅ |
| F6 | Strict configuration | 4 required env vars (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS`, `CLAUDE_WORKDIR`, `CLAUDE_PERMISSION_MODE`); missing/invalid → startup error, never a default | ✅ |
| F7 | Permission posture | Mode-dependent `canUseTool`: allow-all for `bypassPermissions`/`acceptEdits`; read-only allowlist for `default`/`plan` | ✅ |
| F8 | Inbound attachments | Photos/documents downloaded to `state/inbox/` (0600) and surfaced to Claude as `[attached file: <path>]` | ✅ |
| F9 | Audit logging | Daily JSONL audit files (in/out/denied/system) in `state/logs/`, 0600 | ✅ |
| F10 | Crash supervision | Session crash → in-flight turn fails with "please resend", 3 s delay, automatic re-open with resume | ✅ |
| F11 | UX signals | Typing indicator during processing; `/start` help for allowed users; clear 409-conflict diagnostics | ✅ |
| F12 | Graceful shutdown | SIGINT/SIGTERM stop polling, end the input stream, abort the session | ✅ |
| F13 | Portability | Self-contained folder; build with `tsc`, run with plain `node`; INSTALL.md transfer guide + launchd template | ✅ |
| F14 | Interactive permission relay | Telegram inline buttons to Allow/Deny tool calls in `default` mode | 🔜 |
| F15 | Outbound attachments | Claude sending files back to Telegram | 🔜 |
| F16 | Rich formatting | MarkdownV2 rendering of replies | 🔜 |
| F17 | Groups / mention gating | Group-chat support with mention detection | 🔜 |
