# Investigation — Architecture for a Standalone Telegram↔Claude Bridge (Vertex/Foundry-compatible)

- **Date:** 2026-06-09
- **Status:** Final — authoritative options-and-recommendation document. Do not edit during execution; re-run the investigator if new options surface.
- **Refined request:** `docs/reference/refined-request-claude-telegram-bridge.md`
- **Investigation question:** What is the best architecture for a standalone Telegram↔Claude bridge daemon that works with Claude Code installations configured for Google Vertex AI or Microsoft Foundry backends (where the built-in `--channels` mechanism is unavailable)?

---

## Executive Summary

Three credible architectures were evaluated: **(A)** a headless CLI loop that spawns `claude -p --resume <id>` per inbound message, **(B)** a daemon embedding the official **Claude Agent SDK for TypeScript** (`@anthropic-ai/claude-agent-sdk`) with streaming input, and **(C)** a hand-rolled persistent `claude -p --input-format stream-json --output-format stream-json` process driven over stdin/stdout.

All three satisfy the hard Vertex/Foundry requirement, because all three ultimately drive the Claude Code CLI as a child process which inherits `CLAUDE_CODE_USE_VERTEX=1` / `CLAUDE_CODE_USE_FOUNDRY=1` and the provider credentials from the environment. The Agent SDK documentation explicitly lists **Bedrock, Vertex AI, and Foundry** as supported authentication methods (set the env var + provider credentials), and the headless docs confirm "Bedrock, Vertex, and Foundry use their usual provider credentials" even in `--bare` mode.

**Recommendation: Option B — Claude Agent SDK (TypeScript) with streaming input**, wrapped behind a small "Claude driver" interface and combined with persisted-session-ID + `resume` for crash/restart recovery. It gives the best session continuity, the lowest per-message latency, native `interrupt()` support, and — uniquely — a `canUseTool` callback that enables a Telegram-based permission-approval flow (inline Allow/Deny buttons), mirroring the official plugin's permission relay. Option A is documented as the contingency fallback (the driver interface keeps it swappable); Option C is rejected as re-implementing the SDK by hand.

---

## Context

### Why this project exists

The user runs the official Claude Code Telegram plugin (`telegram@claude-plugins-official` v0.0.5) on the development machine via `listen-telegram.sh`, which launches `claude --channels plugin:telegram@...`. That mechanism:

1. **Requires the standard Anthropic API backend.** `listen-telegram.sh` defensively *unsets* `CLAUDE_CODE_USE_FOUNDRY`, `CLAUDE_CODE_USE_VERTEX` and all related credentials before launching (`listen-telegram.sh:11-15`), because `--channels` does not work against Vertex/Foundry.
2. **Is fragile across Claude Code updates.** Decision 006 (2026-06-09) documents how the 2.1.170 update silently broke the channel: `--channels` became a mere allowlist over already-connected MCP servers, requiring session-scoped plugin enablement via `--settings`. The channel mechanism is also gated by a remote Anthropic feature flag (`tengu_harbor_ledger`) and an approved-channels allowlist — `server:` entries need `--dangerously-load-development-channels` with interactive confirmation, unusable for an unattended daemon.

The target machine (work computer) runs Claude Code against **Vertex or Foundry**, so the bridge must drive Claude through a mechanism that (a) is officially supported on third-party backends, and (b) does not depend on the channels feature gate at all.

### What the official plugin actually does (reference implementation)

`/Users/giorgosmarinos/.claude/plugins/cache/claude-plugins-official/telegram/0.0.5/server.ts` (1065 lines, Bun + grammY + MCP SDK) is an MCP server: inbound Telegram messages become `notifications/claude/channel` MCP notifications injected into the session by Claude Code's channels machinery; outbound replies are MCP tools (`reply`, `react`, `edit_message`, `download_attachment`). The *injection* path is what the new bridge must replace; almost everything else in the file is **directly reusable pattern code** regardless of the chosen architecture — see "Reusable patterns" below.

### Authoritative facts established during this investigation

| Fact | Source |
|---|---|
| `claude -p` (headless / "Agent SDK via CLI") supports `--continue` and `--resume <session-id>`; the session ID is returned in `--output-format json` (`.session_id`) | code.claude.com/docs/en/headless |
| `--resume` reuses the original session ID by default; `--fork-session` exists to force a new ID instead | code.claude.com/docs/en/cli-reference |
| `--input-format stream-json` + `--output-format stream-json` allows a persistent print-mode process driven over stdin/stdout; `--replay-user-messages` acknowledges inbound turns | code.claude.com/docs/en/cli-reference |
| The Agent SDK (TS) `query()` accepts `prompt: string \| AsyncIterable<SDKUserMessage>` — streaming input mode pushes successive user turns into one persistent session | Agent SDK TypeScript docs (Context7) |
| The SDK supports `options.resume: <sessionId>`; the session ID is captured from the `system/init` message | Agent SDK sessions guide (Context7) |
| The SDK's only allowed auth methods are `ANTHROPIC_API_KEY`, **Bedrock (`CLAUDE_CODE_USE_BEDROCK=1`)**, **Vertex (`CLAUDE_CODE_USE_VERTEX=1`)**, **Foundry (`CLAUDE_CODE_USE_FOUNDRY=1`)** — OAuth/subscription login is not allowed for embedded use | Agent SDK overview (Context7) |
| `options.env` passes environment to the SDK-spawned CLI (e.g. `{ ...process.env, EXTRA: '1' }`); by default the child inherits the daemon's env, so Vertex/Foundry vars flow through | Agent SDK docs (Context7) |
| SDK exposes `canUseTool` (per-tool allow/deny callback), `permissionMode` (`default`/`acceptEdits`/`bypassPermissions`/`plan`), dynamic `setPermissionMode()`, and `interrupt()` on streaming sessions | Agent SDK permissions guide (Context7) |
| Vertex config: `CLAUDE_CODE_USE_VERTEX=1`, `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID`, ADC or `GOOGLE_APPLICATION_CREDENTIALS`; model pinning via `ANTHROPIC_MODEL`/`ANTHROPIC_DEFAULT_*_MODEL` | code.claude.com/docs/en/google-vertex-ai |
| Billing note: from **June 15, 2026**, `claude -p`/SDK usage on *subscription plans* draws from a separate Agent SDK credit. Irrelevant on Vertex/Foundry (pay-per-token cloud billing), but affects dev-machine testing on the Max plan | code.claude.com/docs/en/headless |
| Current npm versions: `@anthropic-ai/claude-agent-sdk` **0.3.170** (pre-1.0; Node ≥18), `grammy` **1.43.0** | npm registry, 2026-06-09 |

---

## Options Identified

### Option A — Headless CLI loop (spawn-per-message)

A Node/TypeScript daemon long-polls the Telegram Bot API (grammY). For each authorized inbound message it spawns:

```bash
claude -p "<message>" \
  --output-format json \
  --resume "$SESSION_ID" \          # omitted on first turn; captured from .session_id
  --permission-mode acceptEdits \   # or bypassPermissions / dontAsk, per config
  --allowedTools "..."              # optional fine-grained allow rules
```

in the configured working directory, waits for exit, parses the JSON envelope (`.result`, `.session_id`, `.total_cost_usd`, `.is_error`), and sends `.result` back to the chat (chunked at 4096). The session ID is persisted to disk so continuity survives daemon restarts.

- **Vertex/Foundry:** child inherits the daemon env → fully compatible. `--bare` is available for deterministic startup, with the caveat that it skips CLAUDE.md/MCP/skills unless re-supplied via flags.
- **Continuity:** `--resume <id>` reuses the same session ID per the CLI reference; the conversation file lives under `~/.claude/projects/` on the target machine.
- **Latency:** pays full CLI startup + context reload **per message** (typically 2–6 s before the model even starts). Noticeable on chatty exchanges.
- **Robustness:** excellent — the daemon holds no in-flight Claude state; a wedged turn is killed with a child-process timeout; restart logic is trivial.
- **Permissions:** static only (`--permission-mode`, `--allowedTools`). No mid-turn approval channel — anything not pre-allowed aborts the turn.
- **Interrupt/steering:** only by killing the child process (loses the turn).
- **Dependencies:** grammY only.

### Option B — Claude Agent SDK (TypeScript), streaming input *(recommended)*

The daemon embeds `@anthropic-ai/claude-agent-sdk`. One `query()` call is opened with an **async-generator prompt**; each authorized Telegram message is `yield`-ed as a `{ type: 'user', message: { role: 'user', content } }` turn, and the SDK streams back assistant/result messages which the daemon relays to the chat.

```ts
import { query } from '@anthropic-ai/claude-agent-sdk'

const q = query({
  prompt: telegramTurns(),          // AsyncIterable<SDKUserMessage> fed by the bot
  options: {
    cwd: config.workdir,
    resume: persistedSessionId,     // restores context after a restart
    permissionMode: config.permissionMode,
    canUseTool: telegramApprovalCallback,  // optional: Allow/Deny inline buttons
    env: { ...process.env },        // Vertex/Foundry vars flow through to the CLI child
  },
})
for await (const message of q) { /* init → capture sessionId; result → reply to chat */ }
```

The SDK spawns the locally installed Claude Code CLI as a subprocess — the same binary that already works against Vertex/Foundry on the target machine — and speaks the stream-json protocol to it on the bridge's behalf.

- **Vertex/Foundry:** explicitly documented as supported auth methods; env passthrough verified (`options.env`, default inherit). Same compatibility class as Option A, since the execution engine is the same CLI.
- **Continuity:** best-in-class — a genuinely persistent session between restarts of nothing; across daemon restarts, capture `session_id` from the `system/init` message, persist it, and pass `options.resume` on the next start (documented pattern).
- **Latency:** CLI startup paid **once per daemon lifetime**, not per message. Follow-up messages go straight to the model. Optional `includePartialMessages` enables interim progress (e.g., editing a status message).
- **Robustness:** the long-lived subprocess can die mid-session → the daemon must supervise it (catch generator termination, re-open `query()` with `resume`). More moving parts than A, but the recovery primitive (resume) is first-class.
- **Permissions:** strongest story — `canUseTool(toolName, input) → allow/deny` lets the bridge forward permission requests to Telegram as inline-keyboard buttons (exactly the UX the official plugin's permission relay provides), plus `setPermissionMode()` at runtime.
- **Interrupt/steering:** `q.interrupt()` is supported in streaming mode — a `/stop` Telegram command can cancel a runaway turn without killing the session.
- **Dependencies:** grammY + `@anthropic-ai/claude-agent-sdk` (official Anthropic package, but **0.3.x pre-1.0** — API churn is a real, manageable risk; pin and vet per the dependency rules).

### Option C — Hand-rolled persistent stream-json process

Spawn `claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages` once, write user-turn JSON lines to stdin, parse event lines from stdout. This is **exactly the wire protocol the Agent SDK implements** under the hood.

- **Vertex/Foundry:** same as A/B (inherited env).
- **Continuity/latency:** same runtime characteristics as B.
- **Why it loses:** zero dependency benefit at the cost of re-implementing an unversioned, evolving NDJSON protocol (message schemas, init/result/permission events) without types or compatibility guarantees. Every Claude Code release becomes a potential silent breakage — the same fragility class that motivated this project (Decision 006). No `canUseTool` equivalent without reverse-engineering the control-protocol messages.

### Option D — discarded variants (for completeness)

- **Keep `--channels` and switch backends per message** — violates R1; the channels feature is gated and update-fragile (Decision 006).
- **Direct Anthropic/Vertex/Foundry API calls from the daemon (no Claude Code)** — would lose the entire point: tools, file access, CLAUDE.md, the agent loop on the host machine; and would require re-implementing agentic execution. Out of scope by the request's objective ("control a Claude Code installation").

---

## Comparison Matrix

Scale: ●●● strong / ●●○ adequate / ●○○ weak.

| Criterion | A — CLI loop (spawn-per-msg) | B — Agent SDK streaming | C — hand-rolled stream-json |
|---|---|---|---|
| **Vertex/Foundry compatibility (hard req.)** | ●●● documented, env inherited | ●●● documented SDK auth method | ●●● same CLI underneath |
| Session/conversation continuity | ●●○ `--resume` per turn; context reloaded each spawn | ●●● persistent session + `resume` across restarts | ●●● same as B |
| Latency per reply | ●○○ 2–6 s CLI startup every message | ●●● startup once; instant follow-ups | ●●● same as B |
| Robustness / crash recovery | ●●● stateless daemon, trivial restart | ●●○ needs subprocess supervision + resume-on-restart | ●○○ supervision **and** protocol fragility |
| Implementation complexity | ●●● low (spawn, parse JSON, send) | ●●○ medium (generator plumbing, lifecycle) | ●○○ high (protocol re-implementation) |
| Dependency footprint | ●●● grammY only | ●●○ grammY + SDK (official, pre-1.0) | ●●● grammY only |
| Tools / file access on host | ●●● full Claude Code toolset | ●●● full Claude Code toolset | ●●● full Claude Code toolset |
| Permission-control story | ●○○ static flags only; no mid-turn approval | ●●● `canUseTool` → Telegram Allow/Deny buttons; `setPermissionMode()` | ●○○ would need control-protocol reverse-engineering |
| Attachment support | ●●○ file paths embedded in prompt text | ●●● file paths in turns; streaming partials for progress | ●●○ as A |
| Interrupt / steer a running turn | ●○○ kill child (turn lost) | ●●● `interrupt()` built-in | ●○○ undocumented control message |
| Long-term maintainability (API stability) | ●●● CLI flags are the most stable public surface | ●●○ official SDK, semver pre-1.0 (pin + vet) | ●○○ unversioned internal protocol |

---

## Recommendation

**Adopt Option B — Claude Agent SDK (TypeScript) with streaming input — structured behind a thin driver interface, with Option A documented as the contingency fallback.**

Justification:

1. **The hard requirement is met identically by A and B** (both drive the same CLI with inherited env; both are documented for Vertex/Foundry), so the decision falls to the soft criteria — where B wins on continuity, latency, permissions, and interruption.
2. **Conversation quality is the product.** A Telegram chat is a rapid multi-turn medium; Option A's 2–6 s cold start per message plus full context reload makes every exchange sluggish and burns Vertex/Foundry tokens re-priming context. B holds the session open.
3. **The permission story matters for an unattended daemon on a work machine.** With A, the only workable modes are blanket `bypassPermissions`/`acceptEdits`. With B, `canUseTool` lets the bridge relay risky tool calls to Telegram as Allow/Deny inline buttons — reproducing the official plugin's permission UX (`server.ts:399-430, 736-790` is a ready-made pattern) with an auditable trail. A8 in the refined request explicitly defers this trade-off to design; B keeps both doors open.
4. **Restart behavior satisfies AC6 cleanly:** persist the `session_id` from `system/init` to disk; on daemon restart, open the new streaming `query()` with `options.resume` — the documented Agent SDK pattern. Crash recovery becomes "reconnect with resume", not "lose the conversation".
5. **Maintainability risk is bounded.** The SDK is the *official, documented* programmatic surface for Claude Code (the headless docs now describe `claude -p` itself as "the Agent SDK via the CLI"). Its pre-1.0 version churn is mitigated by (a) pinning per the dependency-vetting rules, and (b) the **driver interface**: all SDK calls live in one `ClaudeDriver` module with a narrow contract (`start()`, `send(text)`, `onReply(cb)`, `interrupt()`, `stop()`), so if the SDK ever misbehaves on the target machine, an Option-A driver (spawn `claude -p --resume`) can be substituted without touching the Telegram layer. This costs almost nothing now and de-risks C2/C6 (Vertex/Foundry not testable on the dev machine).
6. **Option C is strictly dominated** by B: same runtime behavior, no dependency saved that matters, and it inherits the precise failure mode (silent protocol drift across Claude Code updates) this project exists to escape.

Decision boundary / reversal condition: if user verification on the target machine (per C6/A6) shows the SDK subprocess failing against Vertex/Foundry in a way the plain CLI does not, fall back to the Option-A driver — compatibility there is maximal because the bridge then runs the exact commands the user can test by hand.

### Reusable patterns from the official plugin (`server.ts`), applicable regardless of driver

| Pattern | server.ts location | Reuse in the bridge |
|---|---|---|
| grammY long polling + 409-Conflict retry/backoff loop | 1019–1065 | adopt nearly verbatim (R5, AC6) |
| PID file + stale-poller kill on startup | 53–69 | adopt (one `getUpdates` consumer per token) |
| `access.json` gate: `dmPolicy` pairing/allowlist, pending codes, atomic temp-file save | 89–285 | adopt schema + gate logic (R7); pairing optional |
| `bot.catch` so handler errors never stop polling | 1012–1014 | adopt |
| 4096-char chunking with paragraph-aware `newline` mode | 344–363 | adopt (R6, AC5) |
| Typing indicator `sendChatAction` + optional ack reaction | 959–972 | adopt (Q3 default) |
| Photo/document/voice/audio/video handlers; download **deferred until after the gate** | 792–890 | adopt for R8 inbound |
| `download_attachment` via `getFile` + sanitized filename into `inbox/` | 584–601 | adopt for R8 |
| `safeName()` sanitization of uploader-controlled names | 903–905 | adopt (prompt-injection hygiene) |
| `assertSendable()` — refuse to send the bridge's own state dir | 135–145 | adopt (token leak guard) |
| Outbound gate `assertAllowedChat()` | 195–200 | adopt |
| Graceful shutdown + orphan watchdog (ppid/stdin polling) | 635–664 | adapt for the daemon + SDK subprocess (R12) |
| Permission relay UX: inline `Allow/Deny/See more` keyboard, callback-data routing, allowlist re-check on callback | 399–430, 736–790 | adapt: wire to `canUseTool` instead of MCP notifications |
| MarkdownV2 vs plain-text `format` parameter (caller escapes) | 452–457, 516 | default to plain text; MarkdownV2 optional later |

Not reusable: the MCP server scaffolding (`@modelcontextprotocol/sdk`, `notifications/claude/channel`), Bun-specific entry, and the `/tmp/telegram-debug.log` debug instrumentation (replace with the R13 JSONL audit log).

---

## Technical Research Guidance

**Research needed: Yes.**

| # | Topic (→ `docs/research/<slug>.md`) | Focus areas | Depth |
|---|---|---|---|
| 1 | `claude-agent-sdk-streaming-sessions` | TS `query()` streaming-input lifecycle end-to-end: `SDKUserMessage` shape; `system/init` → `session_id` capture; `result` message anatomy (`result`, `is_error`, cost fields); behavior when the input generator stays open/idle for hours (keep-alive, timeouts); `resume` semantics with streaming prompts (does the resumed session accept further streamed turns?); subprocess death detection & re-spawn-with-resume pattern; `interrupt()`; `canUseTool` exact signature incl. `PermissionResult`/`updatedInput`; `options.env`/`cwd`/`pathToClaudeCodeExecutable`/`settingSources`; `maxTurns`/`maxBudgetUsd`; v0.3.x changelog hotspots & breaking-change history | High |

Not flagged for separate research (sufficient evidence already in hand): grammY usage (the 1065-line reference implementation is a complete worked example, and grammY 1.x is stable); Vertex/Foundry env configuration (official docs captured above; final verification is user-run on the target machine per A6/C6); Telegram Bot API limits (documented constants: 4096 chars, 20 MB bot download).

---

## Implementation Considerations

1. **Driver interface first.** Define `ClaudeDriver` (`start`, `send`, `interrupt`, `stop`, events: `reply`, `progress`, `permissionRequest`, `sessionId`, `error`) before any SDK code; implement `AgentSdkDriver` now, leave `HeadlessCliDriver` as a documented stub for the fallback.
2. **Serial message queue (Q4 default).** One in-flight turn; messages arriving mid-turn are queued FIFO and fed to the generator afterwards. A `/stop` command maps to `interrupt()`.
3. **Session persistence file** (e.g. `~/.tool-agents/claude-telegram-bridge/session.json`, mode 0600): `{ sessionId, cwd, updatedAt }`. On start: if present and cwd matches config → `resume`; `/new` Telegram command clears it (fresh conversation, AC2/AC6).
4. **Permission posture (A8):** default `permissionMode: 'acceptEdits'` + `canUseTool` relaying everything else to Telegram inline buttons with a timeout→deny. Offer `bypassPermissions` as an explicit opt-in config value. The design doc must state the trade-off.
5. **Dependency vetting (R4/C4/AC9):** vet `grammy@^1.43.0` and `@anthropic-ai/claude-agent-sdk@0.3.x` (pin **exact** for the SDK given pre-1.0 churn; caret for grammY) against the GitHub Advisory DB; run `npm audit`; log vetted-on dates in `Issues - Pending Items.md`. The SDK requires Node ≥18 — target Node LTS (≥20) per R14.
6. **Dev-machine testing caveat:** from 2026-06-15, SDK/`claude -p` usage on the Max subscription draws from a separate Agent SDK credit — budget test traffic accordingly; on the target machine (Vertex/Foundry) billing is per-token cloud billing and unaffected.
7. **Two-bot rule (A1):** the bridge must use its own bot token; the official plugin's PID-file + 409 backoff patterns protect against accidental double-polling of the *same* token, but they cannot fix two daemons sharing one token by design.
8. **`--bare`/`settingSources` decision for the design phase:** decide which host context the bridge session should load (CLAUDE.md, MCP servers, skills). The SDK default loads *no* filesystem settings unless `settingSources` is set — this is actually a portability advantage (deterministic behavior on the target machine) and should be the default, with an opt-in config to load the project's CLAUDE.md.
9. **Logging (R13):** JSONL audit events: `inbound`, `queued`, `turn_start`, `permission_request`, `permission_decision`, `reply_sent`, `interrupted`, `session_resumed`, `error`. Never log the bot token or full credentials (R11).
10. **Install guide (R14):** must include the Vertex (`CLAUDE_CODE_USE_VERTEX`, `ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`, ADC) and Foundry (`CLAUDE_CODE_USE_FOUNDRY`, `ANTHROPIC_FOUNDRY_*`) env-var checklists and a first-run verification step (`claude -p "ping" --output-format json` run manually on the target machine proves backend auth before the bridge is blamed).

---

## References

- Refined request: `/Users/giorgosmarinos/office-and-personal/claude-telegram-bridge/docs/reference/refined-request-claude-telegram-bridge.md`
- Official plugin source (reference implementation): `/Users/giorgosmarinos/.claude/plugins/cache/claude-plugins-official/telegram/0.0.5/server.ts`
- Constraint evidence: `/Users/giorgosmarinos/office-and-personal/listen-telegram.sh`; `/Users/giorgosmarinos/office-and-personal/docs/decisions/decision-006-telegram-channels-2-1-170.md`
- Claude Code headless mode ("Run Claude Code programmatically"): https://code.claude.com/docs/en/headless — `-p`, `--continue`/`--resume`, `--output-format json|stream-json`, `--bare`, session-ID capture, Agent SDK credit note (2026-06-15)
- Claude Code CLI reference: https://code.claude.com/docs/en/cli-reference — `--input-format stream-json`, `--replay-user-messages`, `--fork-session`, `--session-id`, `--permission-mode`, `--no-session-persistence`
- Claude Code on Google Vertex AI: https://code.claude.com/docs/en/google-vertex-ai — `CLAUDE_CODE_USE_VERTEX`, `ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`, model pinning, `gcpAuthRefresh`
- Claude Agent SDK docs (via Context7 `/nothflare/claude-agent-sdk-docs`): overview (auth methods incl. Vertex/Foundry; session resume), sessions guide (`resume` option), permissions guide (`canUseTool`, `permissionMode`, `setPermissionMode`, streaming-input generator example), TypeScript reference (`query()` signature, `PermissionMode`, `includePartialMessages`, `maxBudgetUsd`, `env` option)
- npm registry (2026-06-09): `@anthropic-ai/claude-agent-sdk@0.3.170` (Node ≥18), `grammy@1.43.0`

---

## Original Request

> (Translated from Greek) "I want you to build me a component similar to the Telegram plugin, that can be used by Claude installations that work with Vertex and Foundry models. It should allow me to control Claude through Telegram. I want you to create a separate folder where you will develop the component and, when it is ready, give me instructions on how to transfer it and install it on my computer."

Investigation question as dispatched: *What is the best architecture for a standalone Telegram↔Claude bridge daemon that works with Claude Code installations configured for Google Vertex AI or Microsoft Foundry backends (where the built-in `--channels` mechanism is unavailable)?*
