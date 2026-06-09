# Refined Request — Claude Telegram Bridge (Vertex/Foundry-compatible)

- **Date:** 2026-06-09
- **Status:** Authoritative specification — do not edit during execution. If scope changes, re-run the refiner.
- **Project root:** `/Users/giorgosmarinos/office-and-personal/claude-telegram-bridge`
- **Slug:** `claude-telegram-bridge`

---

## Category

Development — new standalone TypeScript component (long-lived daemon/service) + installation/transfer documentation. Greenfield project in its own folder.

## Objective

Build a portable, self-contained component ("claude-telegram-bridge") that lets the user control a Claude Code installation through Telegram — functionally equivalent to the official Claude Code Telegram plugin (`telegram@claude-plugins-official` v0.0.5) — but compatible with Claude installations that run against **Google Vertex AI** (`CLAUDE_CODE_USE_VERTEX`) or **Microsoft Foundry** (`CLAUDE_CODE_USE_FOUNDRY`) backends, where the official plugin's `--channels` mechanism does not work. Deliver it as a folder the user can copy to a different computer (the work machine) together with clear installation instructions.

## Scope

### In scope

1. A new, separate component developed entirely under `/Users/giorgosmarinos/office-and-personal/claude-telegram-bridge/` (self-contained folder; no dependencies on files elsewhere in this repository at runtime).
2. Inbound path: receive Telegram messages (DMs at minimum) addressed to a bot and forward them to a Claude Code session running with a Vertex or Foundry backend.
3. Outbound path: deliver Claude's responses back to the originating Telegram chat.
4. Session continuity: consecutive Telegram messages must reach the same Claude conversation context (multi-turn conversations, not one-shot prompts).
5. Access control: only authorized Telegram user IDs may interact with the bridge (allowlist; pairing-code flow optional — see Requirements R7).
6. Attachment support **to the extent feasible** with the chosen architecture: inbound files/photos/voice saved locally and surfaced to Claude as file paths; outbound file attachments from Claude to Telegram (see R8).
7. Configuration via environment variables / `.env` files following the user's conventions (R9–R11): no fallback defaults for required settings — missing config raises an explicit error.
8. Long-lived process operation: runs as a daemon, restartable; provide both a plain `npm start`-style invocation and a macOS `launchd` LaunchAgent template so it survives reboots.
9. Deliverable documentation: an **installation & transfer guide** describing exactly how to copy the folder to another machine (the user's work machine), install dependencies, configure it, and run it.
10. Standard project documentation per the user's CLAUDE.md conventions (project-design.md, project-functions.MD, plans, Issues - Pending Items.md) — produced by the later workflow phases, not by this refinement.

### Out of scope

- Modifying, patching, or reverse-engineering the official Telegram plugin or Claude Code itself.
- Group-chat support beyond a simple policy switch (DM-first design; group support may be a follow-up).
- Support for backends other than Anthropic API / Vertex / Foundry (e.g., Bedrock) — the design should not preclude it, but it is not a requirement to test or document it.
- Multi-user / multi-tenant operation (one bridge instance serves one user's bot and one Claude working context).
- Voice synthesis / TTS replies (existing separate tools cover that; may be integrated later).
- Web UI, dashboards, or analytics.
- Publishing the component as an npm package or Claude Code plugin marketplace entry.

## Requirements

- **R1 — No `--channels` dependency (hard constraint).** The component must NOT rely on the Claude Code `--channels plugin:telegram@...` mechanism, because that mechanism requires the standard Anthropic API backend and is incompatible with `CLAUDE_CODE_USE_VERTEX` and `CLAUDE_CODE_USE_FOUNDRY` (verified by the user's own `listen-telegram.sh`, which unsets those env vars before launching `claude --channels`).
- **R2 — Backend compatibility.** The bridge must work when the underlying Claude execution uses Vertex (`CLAUDE_CODE_USE_VERTEX=1` + Google credentials) or Foundry (`CLAUDE_CODE_USE_FOUNDRY=1` + Azure credentials). It must pass the relevant environment through to whatever drives Claude, never strip it. It should also keep working on a standard Anthropic-API machine (the development machine) so it can be developed and tested locally.
- **R3 — Architecture selection deferred.** The concrete integration mechanism (e.g., (a) standalone daemon polling the Telegram Bot API and driving Claude Code headless via `claude -p` with `--resume`/`--continue`; (b) a daemon built on the Claude Agent SDK for TypeScript with a persistent streaming session; (c) other) is to be decided by the **investigation phase**, not assumed here. Both candidate paths must be evaluated specifically for Vertex/Foundry compatibility and for session-continuity quality.
- **R4 — Language/stack.** TypeScript on Node.js (user convention: all tools in TypeScript). Minimal external dependencies; every runtime dependency must pass the user's dependency-vetting procedure (registry version check, advisory check, pinning, audit run, vetting log entry).
- **R5 — Inbound messages.** Telegram text messages from authorized users are forwarded to Claude as prompts. Messages arriving while Claude is busy must not be lost (queue or sequential processing; exact policy decided in design).
- **R6 — Outbound messages.** Claude's final response text is sent back to the originating chat. Long responses must be handled within Telegram's 4096-character message limit (chunking or file fallback — design decision). Interim progress signalling (e.g., typing indicator or status edits) is desirable but optional.
- **R7 — Access control.** Mandatory allowlist of Telegram user IDs stored in a local config file (modelled on the official plugin's `~/.claude/channels/telegram/access.json`: allowlist + DM policy). A pairing-code flow (bot issues a code, user confirms on the machine) is optional/nice-to-have; a manually edited allowlist is the acceptance baseline. Unauthorized senders receive no information beyond, at most, a generic refusal. The bridge must never act on access-control changes requested through Telegram messages themselves (prompt-injection guard).
- **R8 — Attachments (feasibility-gated).** Inbound: photos/documents/voice notes are downloaded via the Bot API to a local folder (mode 0700) and their paths are included in the prompt to Claude. Outbound: if Claude produces a file path designated for sending, the bridge uploads it to the chat. If the chosen architecture makes either direction disproportionately complex, the design may descope it explicitly, recording the decision.
- **R9 — Configuration.** All settings via environment variables resolved through the user's four-tier chain (shell env → `~/.tool-agents/claude-telegram-bridge/.env` → local `.env` → CLI flags, lowest→highest). Required: `TELEGRAM_BOT_TOKEN`. Additional settings (allowlist path, working directory for the Claude session, model/backend selection, polling interval, log paths) as the design dictates.
- **R10 — No config fallbacks.** Missing required configuration must raise a clear, named exception at startup. Never substitute defaults for required values (user convention; exceptions require explicit user approval recorded in project memory).
- **R11 — Secrets hygiene.** `.env` files chmod 600; config folder chmod 700; the bot token never logged, never committed; `.gitignore` covers `.env`, logs, and downloaded attachments.
- **R12 — Process lifecycle.** Provide: `start` (foreground), a documented background mode, and a macOS LaunchAgent plist template (`launchd`) for auto-start/restart on the target machine. Graceful shutdown on SIGINT/SIGTERM (finish or abort the in-flight Claude turn cleanly, close the Telegram polling loop).
- **R13 — Observability.** Append-only JSONL log (mode 0600) of inbound messages, outbound replies, errors, and session lifecycle events, under the component's config/log folder — mirroring the voice-listener tool's audit-trail pattern.
- **R14 — Portability & install guide.** The component must install on a fresh macOS machine with only Node.js (LTS) and git/zip as prerequisites. Deliver `INSTALL.md` (or equivalent under docs/) covering: how to transfer the folder (git clone or archive copy), `npm install`, configuration (.env creation, allowlist, Vertex/Foundry env vars), first-run verification steps, LaunchAgent installation, and troubleshooting of the three most likely failures (bad token, unauthorized user, Claude CLI/SDK not finding the backend credentials).
- **R15 — Tool conventions.** When the component is finalized, its documentation/config scaffolding must go through `/tool-conventions scaffold claude-telegram-bridge` (user convention — do not hand-scaffold `docs/tools/<name>.md` or `~/.tool-agents/<name>/`). The implementation phases must schedule this step.

## Constraints

- **C1:** The `--channels` mechanism is off-limits as the core transport (see R1). It may be mentioned in docs only as the "why this exists" background.
- **C2:** Target machine is a different computer (user's work machine), likely macOS, where Claude Code is configured against Vertex or Foundry. The component cannot assume access to this repository, the user's personal-data repo, or any local path on the development machine.
- **C3:** TypeScript only; Node.js runtime (no Bun requirement on the target machine — the official plugin's Bun dependency must not be inherited).
- **C4:** Dependency vetting per the user's `<dependency-vetting>` rules before any package lands in `package.json` (especially the Telegram library, e.g., grammY, and the Agent SDK if chosen).
- **C5:** No version-control operations (commit/push) unless the user explicitly asks.
- **C6:** Development and testing happen on the current machine (Anthropic API backend available; Vertex/Foundry not directly testable here). Vertex/Foundry compatibility must therefore be designed from documented behavior and verified by the user on the target machine following a verification checklist included in the install guide (see A6).
- **C7:** The component lives in its own folder and must be relocatable: no absolute paths baked into code; all machine-specific values come from configuration.
- **C8:** Telegram Bot API limits apply: 4096 chars/message, 20 MB bot-download limit for attachments, rate limits on sends.

## Acceptance Criteria

- **AC1:** From an authorized Telegram account, sending a text DM to the bot results in a reply generated by Claude running with the configured backend; on the target machine this works with `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_USE_FOUNDRY` set, with no `--channels` flag anywhere in the component.
- **AC2:** A follow-up message continues the same conversation (Claude demonstrably retains context from the previous turn).
- **AC3:** A message from a Telegram user ID not on the allowlist is rejected and logged; no prompt is sent to Claude.
- **AC4:** Starting the bridge with `TELEGRAM_BOT_TOKEN` (or any required setting) missing fails immediately with a clear error naming the missing variable — no default is substituted.
- **AC5:** A Claude response longer than 4096 characters is delivered completely (chunked messages or document fallback), not truncated or dropped.
- **AC6:** The bridge runs continuously: it survives an idle period of at least several hours, and after the process is killed and restarted it resumes serving messages (and, per the chosen design, resumes or cleanly restarts the conversation session).
- **AC7:** The LaunchAgent template installs per the guide and restarts the bridge after a reboot of the machine.
- **AC8:** Following `INSTALL.md` alone on a machine that only has Node.js LTS + the working Vertex/Foundry Claude setup, the user reaches AC1 without consulting any other document.
- **AC9:** `npm audit` (or pnpm equivalent) reports zero HIGH-or-above advisories at delivery; the dependency-vetting log exists in `Issues - Pending Items.md`.
- **AC10:** Secrets hygiene verified: `.env` mode 600, config dir 700, token absent from logs and from anything tracked by git.
- **AC11 (feasibility-gated):** If attachments are in the final scope, an inbound photo sent via Telegram is accessible to Claude as a local file path, and a file produced by Claude can be sent back to the chat. If descoped, the design document records the reason.

## Assumptions

(The user is reachable only via Telegram and prefers autonomous progress; the following defaults were chosen rather than blocking on questions.)

- **A1 — Separate bot:** The bridge will use its own dedicated Telegram bot token (a new bot created via @BotFather), not the token of the existing official-plugin bot, to avoid `getUpdates`/webhook conflicts between two consumers on the development machine. If the user prefers reusing the existing bot on the target machine (where the official plugin is absent), that is configuration, not code.
- **A2 — DM-only baseline:** Direct messages only in v1; group-chat policy is a configuration placeholder, not an implemented feature.
- **A3 — Single working context:** The bridge drives one Claude session rooted at one configurable working directory on the target machine. Per-chat multi-project routing is out of scope for v1.
- **A4 — Target OS:** macOS for the LaunchAgent deliverable. The core daemon should be OS-agnostic Node.js, and the install guide may include a brief note for Linux (systemd) as best-effort, untested.
- **A5 — Claude Code present on target:** The target machine already has a working Claude Code installation authenticated against Vertex or Foundry (the user confirmed such installations exist); the bridge does not install or configure Claude Code itself beyond documenting the env vars it expects to inherit.
- **A6 — Vertex/Foundry verification by user:** Since neither backend is testable on the development machine, final backend verification is performed by the user on the target machine using the checklist in the install guide. Development-machine testing against the Anthropic API backend is accepted as functional proof of everything except backend-specific auth.
- **A7 — Polling over webhooks:** Long-polling (`getUpdates`) is assumed as the Telegram transport since the target machine is a workstation without a public HTTPS endpoint. Webhooks are out of scope.
- **A8 — Permissions posture:** The Claude session driven by the bridge runs with a configurable permission mode; the default and its risk trade-offs (e.g., `acceptEdits` vs full bypass) are a design-phase decision that the design document must state explicitly.
- **A9 — Language of interaction:** The bridge is language-agnostic (the user writes Greek and English); no translation layer is needed.

## Open Questions

(None blocking; recorded for the investigation/design phases.)

- **Q1:** Headless CLI (`claude -p --resume`) vs Claude Agent SDK — which gives more robust session continuity and cleaner Vertex/Foundry support? (Owner: investigator.)
- **Q2:** Does the target work machine impose restrictions (corporate proxy, no LaunchAgents, no outbound Telegram API access) that would change the transport or lifecycle design? (Ask the user opportunistically; assume unrestricted until answered.)
- **Q3:** Should interim "Claude is working…" feedback be implemented in v1 (typing action / status message edits), or is final-reply-only acceptable? (Default: typing indicator only, since it is nearly free with the Bot API.)
- **Q4:** Exact policy for messages arriving mid-turn: queue and process sequentially (default assumption) vs interrupt/steer the running turn.

## Original Request

> (Translated from Greek) "I want you to build me a component similar to the Telegram plugin, that can be used by Claude installations that work with Vertex and Foundry models. It should allow me to control Claude through Telegram. I want you to create a separate folder where you will develop the component and, when it is ready, give me instructions on how to transfer it and install it on my computer."

### Verified context supplied with the request

1. The official Telegram plugin (v0.0.5) is an MCP server (Bun + grammY) exposing `reply`, `react`, `edit_message`, with access control in `~/.claude/channels/telegram/access.json`; inbound messages are injected via the `--channels plugin:telegram@...` CLI mechanism.
2. `--channels` requires the standard Anthropic API backend; it is incompatible with `CLAUDE_CODE_USE_VERTEX` / `CLAUDE_CODE_USE_FOUNDRY` (the user's `listen-telegram.sh` explicitly unsets those vars before launching `claude --channels`).
3. Candidate architectures for the investigator: (a) standalone daemon polling the Bot API and driving headless Claude Code (`claude -p` + `--resume`/`--continue`); (b) daemon on the Claude Agent SDK (TypeScript) holding a persistent streaming session; (c) other.
4. Target deployment machine is a different (work) computer with Claude configured against Vertex or Foundry; component must be portable, self-contained, TypeScript.
5. Desired capabilities mirror the official plugin where feasible: DMs in/out, attachments if feasible, allowlist access control, `.env` configuration with no fallbacks, long-lived process surviving restarts.
