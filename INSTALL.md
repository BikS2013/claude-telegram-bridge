# INSTALL — claude-telegram-bridge

How to transfer this component to another machine (e.g. a work Mac where Claude Code runs against **Vertex AI** or **Microsoft Foundry**) and run it.

## 0. Prerequisites on the target machine

| Requirement | Check |
|---|---|
| Node.js ≥ 20 (with npm) | `node -v` |
| Claude Code CLI installed **and already working** against your backend | `claude -p "ping"` answers |
| Outbound HTTPS to `api.telegram.org` | corporate proxies may block this — verify with `curl -s https://api.telegram.org` |

> The single most important precondition: **`claude -p "ping"` must work in the same shell environment that will run the daemon.** The bridge inherits that environment verbatim — if the CLI works, the bridge works.

## 1. Package on the source machine

```bash
cd /Users/giorgosmarinos/office-and-personal
tar --exclude='node_modules' --exclude='dist' --exclude='state' --exclude='.env' \
    -czf /tmp/claude-telegram-bridge.tgz claude-telegram-bridge
```

Transfer `/tmp/claude-telegram-bridge.tgz` however you like (AirDrop, USB, scp, private repo). It contains **no secrets** (`.env` and `state/` are excluded).

## 2. Unpack & build on the target machine

```bash
cd ~                                # or wherever you want it to live
tar -xzf claude-telegram-bridge.tgz
cd claude-telegram-bridge
npm install
npm run build
npm run smoke                       # 3 × PASS expected
```

## 3. Create a dedicated Telegram bot

1. DM [@BotFather](https://t.me/BotFather) → `/newbot` → pick a name + username → copy the token.
   ⚠️ **Do not reuse** a token that any other process polls (the official plugin, another bridge) — Telegram allows only one `getUpdates` consumer per token (otherwise: `409 Conflict`).
2. DM [@userinfobot](https://t.me/userinfobot) from your personal account → note your **numeric user ID**.

## 4. Configure

```bash
cp .env.example .env
chmod 600 .env
```

Edit `.env` — all four required, no defaults exist:

```dotenv
TELEGRAM_BOT_TOKEN=123456789:AAH...
TELEGRAM_ALLOWED_USER_IDS=123456789
CLAUDE_WORKDIR=/Users/you/projects/the-folder-claude-should-work-in
CLAUDE_PERMISSION_MODE=bypassPermissions   # or: acceptEdits | default | plan
# Optional:
# CLAUDE_MODEL=...
# CLAUDE_PATH=/opt/homebrew/bin/claude     # set when running under launchd
```

Permission-mode cheat sheet: `bypassPermissions` = full autonomy (trusted machine/folder only); `default`/`plan` = Claude is restricted to read-only tools in v1. Details: `docs/design/configuration-guide.md`.

**Backend variables** (Vertex/Foundry) are NOT set in `.env` — they must already be in the environment that launches the daemon (the same place that makes `claude -p` work): `CLAUDE_CODE_USE_VERTEX=1` + `CLOUD_ML_REGION` + `ANTHROPIC_VERTEX_PROJECT_ID`, or `CLAUDE_CODE_USE_FOUNDRY=1` + `ANTHROPIC_FOUNDRY_*`.

## 5. Run

```bash
npm start
```

Then DM your bot: `/start` → help text appears → send a real question → typing indicator → reply.

## 6. (Optional) Run at login via launchd (macOS)

Create `~/Library/LaunchAgents/com.biks.claude-telegram-bridge.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.biks.claude-telegram-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>   <!-- adjust: `which node` -->
    <string>/Users/YOU/claude-telegram-bridge/dist/src/index.js</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/YOU/claude-telegram-bridge</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/claude-telegram-bridge.out</string>
  <key>StandardErrorPath</key><string>/tmp/claude-telegram-bridge.err</string>
  <key>EnvironmentVariables</key>
  <dict>
    <!-- launchd does NOT source your shell profile: set backend vars here -->
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>CLAUDE_CODE_USE_VERTEX</key><string>1</string>
    <key>CLOUD_ML_REGION</key><string>us-east5</string>
    <key>ANTHROPIC_VERTEX_PROJECT_ID</key><string>your-project</string>
    <!-- Foundry instead:
    <key>CLAUDE_CODE_USE_FOUNDRY</key><string>1</string>
    <key>ANTHROPIC_FOUNDRY_RESOURCE</key><string>your-resource</string>
    <key>ANTHROPIC_FOUNDRY_API_KEY</key><string>...</string> -->
  </dict>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.biks.claude-telegram-bridge.plist
```

Also set `CLAUDE_PATH` in `.env` under launchd (the daemon may not find `claude` on launchd's PATH otherwise).

## 7. Verification checklist (target machine)

- [ ] `npm run smoke` → 3 × PASS
- [ ] Start with `.env` missing a var → daemon exits with `Configuration error: Missing required configuration variable: ...` (no silent default)
- [ ] `/start` from an allowlisted account → help text
- [ ] Message from a NON-allowlisted account → no reply; a `denied` record appears in `state/logs/audit-<date>.jsonl`
- [ ] Real question → answer arrives; `state/session.json` now exists
- [ ] Restart the daemon, ask "what did I just ask you?" → it remembers (session resume works)
- [ ] Confirm the answer was produced by your backend (Vertex/Foundry console shows the request, or `claude` config has no Anthropic API key)

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `409 Conflict` in stderr/audit log | Another process polls the same bot token. Stop it or create a new bot. |
| `Configuration error: Missing required…` | Set the named variable in `.env` or shell. There are no defaults by design. |
| Replies fail with "denied by bridge policy" | You are in `default`/`plan` mode — read-only tools only in v1. Switch to `acceptEdits`/`bypassPermissions` if you trust the setup. |
| Daemon starts but Claude turns fail | Run `claude -p "ping"` in the same environment; fix backend env first. Under launchd, remember `CLAUDE_PATH` + EnvironmentVariables. |
| Bot silent for your messages | Your numeric user ID is not in `TELEGRAM_ALLOWED_USER_IDS` (check `state/logs/` for `denied` records). |
| Session forgot everything after moving `CLAUDE_WORKDIR` | Resume is per working directory by design; a new workdir starts a new session. |
