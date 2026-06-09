# Configuration Guide — claude-telegram-bridge

## Configuration sources & priority

Two sources, lowest → highest priority:

1. **`.env` file** in the project root (loaded via dotenv; chmod 600).
2. **Shell environment** — always wins; dotenv never overrides an already-set variable.

There are **no CLI parameters** and **no fallback defaults**: every required variable that is missing or invalid stops the daemon at startup with a `ConfigError` naming the variable.

> The Claude **backend** variables (Vertex/Foundry) are *not* bridge configuration — they belong to the environment that launches the daemon and are passed through verbatim to the spawned `claude` CLI. See the last section.

## Required variables

### `TELEGRAM_BOT_TOKEN`
- **Purpose:** authenticates the bridge as a Telegram bot (long polling + sending).
- **How to obtain:** chat with [@BotFather](https://t.me/BotFather) → `/newbot` → copy the token (`123456789:AAH...` — the whole string including the number and colon).
- **Storage:** `.env` (chmod 600). Never commit; `.gitignore` already excludes `.env`.
- **Options/default:** none — any valid token. **No default.**
- ⚠️ Use a **dedicated bot** for the bridge. Reusing a token that another process polls (e.g. the official plugin) causes `409 Conflict` errors.
- **Expiry:** Telegram bot tokens do not expire, but can be revoked/regenerated via BotFather. If you regenerate, update `.env`.

### `TELEGRAM_ALLOWED_USER_IDS`
- **Purpose:** the access-control allowlist; only these numeric Telegram user IDs can talk to the bridge. Everyone else is silently ignored (audited).
- **How to obtain:** message [@userinfobot](https://t.me/userinfobot) from the account(s) you want to allow; it replies with your numeric ID.
- **Storage:** `.env`.
- **Format:** comma-separated numeric IDs, e.g. `123456789` or `123456789,987654321`. Empty list or non-numeric entries → startup error. **No default.**

### `CLAUDE_WORKDIR`
- **Purpose:** the working directory (project folder) the Claude session runs in on the target machine — determines which files Claude sees and which project CLAUDE.md applies.
- **How to obtain:** pick an existing absolute path (e.g. `/Users/you/projects/my-repo`). The directory must exist; the daemon verifies this at startup.
- **Storage:** `.env`. **No default.**

### `CLAUDE_PERMISSION_MODE`
- **Purpose:** how much autonomy the Claude session has on the host machine.
- **Options:**
  - `bypassPermissions` — all tools allowed without prompting. Maximum capability; use only on a machine/folder you trust the bot's allowlisted users with.
  - `acceptEdits` — file edits auto-accepted; the bridge's `canUseTool` also allows other tools in this mode.
  - `default` — bridge restricts Claude to read-only tools (Read, Glob, Grep, WebFetch, WebSearch, TodoRead, NotebookRead); everything else is denied (v1 has no interactive Allow/Deny relay).
  - `plan` — planning mode; same read-only restriction as `default`.
- **Storage:** `.env`. **No default** — you must choose explicitly.

## Optional variables (absence = feature off, never a substituted value)

### `CLAUDE_MODEL`
- **Purpose:** override the model for the session. If unset, the option is not passed to the SDK and the Claude installation's own configuration decides.
- **Format per backend:** Vertex uses Vertex model IDs (e.g. `claude-sonnet-4-6@20250929` style slugs), Foundry uses the deployment name configured in the Foundry resource. Check the target machine's working `claude` setup for the correct slug.

### `CLAUDE_PATH`
- **Purpose:** absolute path to the `claude` executable, passed as `pathToClaudeCodeExecutable`. Set it when `claude` is not on the daemon's PATH (typical under launchd, which does not source your shell profile).
- **How to obtain:** `which claude` in a terminal on the target machine.

## Backend (pass-through) environment

Set these in the **shell or launchd environment that starts the daemon** — the bridge spreads its entire `process.env` into the spawned CLI:

| Backend | Variables |
|---|---|
| Vertex AI | `CLAUDE_CODE_USE_VERTEX=1`, `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID` (+ working `gcloud auth application-default login`) |
| Microsoft Foundry | `CLAUDE_CODE_USE_FOUNDRY=1`, `ANTHROPIC_FOUNDRY_RESOURCE` or `ANTHROPIC_FOUNDRY_ENDPOINT`, `ANTHROPIC_FOUNDRY_API_KEY` |
| Anthropic API | `ANTHROPIC_API_KEY` |

Litmus test: if `claude -p "ping"` works in the same shell, the bridge will work there too.

### Expiring credentials — recommendation

Foundry API keys and Google application-default credentials **do expire/rotate**. Recommended practice (per project convention): keep a companion note of expiry dates — e.g. add commented lines in `.env`:

```
# ANTHROPIC_FOUNDRY_API_KEY_EXPIRES=2026-09-01
```

so any future audit (or Claude session reading the file) can warn you before the credential lapses. If you want, a v2 feature can read `*_EXPIRES` companions at startup and warn proactively — recorded in `Issues - Pending Items.md`.

## Non-configurable conventions

`<project-root>/state/` (session.json, inbox/, logs/) is a fixed path convention, deliberately not configurable — it keeps the strict no-fallback rule clean. Directories are created at startup with mode 0700; files inside at 0600.
