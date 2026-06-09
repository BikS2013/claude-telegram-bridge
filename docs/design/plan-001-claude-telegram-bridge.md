# Plan 001 — claude-telegram-bridge

**Provenance chain:**
- REFINED_REQUEST_FILE: `docs/reference/refined-request-claude-telegram-bridge.md`
- INVESTIGATION_FILE: `docs/reference/investigation-claude-telegram-bridge.md`
- TECHNICAL_RESEARCH_FILES: `docs/research/claude-agent-sdk-streaming-sessions.md`
- CODEBASE_SCAN_FILE: *(skipped — greenfield project; reference implementation is the official telegram plugin at `~/.claude/plugins/cache/claude-plugins-official/telegram/0.0.5/server.ts`, read-only)*

## Objective

A standalone, portable TypeScript daemon that bridges Telegram ↔ Claude Code **without** the `--channels` mechanism, so it works on installations configured for Google Vertex AI (`CLAUDE_CODE_USE_VERTEX`) or Microsoft Foundry (`CLAUDE_CODE_USE_FOUNDRY`).

## Chosen architecture (from investigation)

**Claude Agent SDK (TypeScript) with streaming input** behind a thin `ClaudeDriver` interface:
- grammY long-polling receives Telegram messages → serialized queue → pushed as user turns into one persistent `query()` streaming session.
- Final text extracted from `result` messages → chunked → sent back via Bot API.
- `session_id` persisted from `system/init`; on restart, reopen with `options.resume`.
- Subprocess crash → catch around the for-await loop, delay, re-`query()` with resume.
- `options.env` must be `{ ...process.env }` spread (SDK replaces, not merges — research finding #7).
- Pin `@anthropic-ai/claude-agent-sdk` **exact** (0.3.170); `grammy` ^1.43.0 (vet via npm audit).

## File layout (new folder = project root)

```
claude-telegram-bridge/
├── package.json / tsconfig.json / .env.example / .gitignore
├── README.md / INSTALL.md
├── Issues - Pending Items.md
├── src/
│   ├── index.ts        # entry: config → audit → bot → driver, graceful shutdown
│   ├── config.ts       # env loading (.env via dotenv + shell env precedence). NO fallbacks: missing required var → throw ConfigError
│   ├── access.ts       # allowlist check by numeric Telegram user ID
│   ├── telegram.ts     # grammY bot: gate, typing indicator, 4096-char chunking, photo/doc download to inbox/, outbound file send
│   ├── driver.ts       # ClaudeDriver interface (sendMessage → async reply; events)
│   ├── sdk-driver.ts   # Agent SDK streaming driver: pushable async iterable, turn serialization, resume persistence (state/session.json), crash supervision
│   ├── audit.ts        # JSONL audit log (logs/, 0600)
│   └── chunk.ts        # message chunking util
├── test_scripts/       # smoke tests (config errors, chunking, access)
└── docs/{reference,research,design}
```

## Configuration (required — no defaults, throw if missing)

| Var | Purpose |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot token from BotFather |
| `TELEGRAM_ALLOWED_USER_IDS` | Comma-separated numeric user IDs (allowlist) |
| `CLAUDE_WORKDIR` | Working directory for the Claude session on the target machine |
| `CLAUDE_PERMISSION_MODE` | `default` \| `acceptEdits` \| `bypassPermissions` \| `plan` |

Optional (genuinely optional, absence = feature off, not a silent default): `CLAUDE_MODEL`, `CLAUDE_PATH` (pathToClaudeCodeExecutable).

State directory is NOT a configuration setting: it is a fixed path convention at `<project-root>/state/` (session.json, inbox/, logs/). No env var, no fallback logic involved.

Resolution order: shell env > `.env` in project root (dotenv does not override existing env).

## Implementation steps

1. Scaffold package.json (vetted pinned deps), tsconfig (NodeNext, strict), .gitignore, .env.example.
2. `config.ts` + `chunk.ts` + `access.ts` + `audit.ts` (pure, testable).
3. `driver.ts` interface + `sdk-driver.ts` (core: queue, streaming query, resume, supervision, canUseTool wired to permission mode; deny-by-default note for `default` mode).
4. `telegram.ts` (gate → audit → enqueue → typing loop → reply chunks; photos downloaded to `state/inbox/` and path appended to the prompt text).
5. `index.ts` wiring + graceful SIGINT/SIGTERM shutdown.
6. Build with `tsc`; smoke tests in `test_scripts/`; `npm audit` (zero HIGH+).
7. Docs: README.md, INSTALL.md (transfer to Vertex/Foundry machine + launchd template), configuration-guide.md, project-design.md, project-functions.MD.

## Out of scope (v1)

Groups/mention-gating, pairing-code flow (allowlist only), webhooks (long-polling only), voice transcription, reactions/edit-message tools, multi-session routing.

## Acceptance criteria

See refined request — key: works with Vertex/Foundry env passthrough, session continuity across restarts, allowlist enforcement, no config fallbacks, portable install via INSTALL.md checklist.
