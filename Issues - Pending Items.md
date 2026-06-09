# Issues - Pending Items

## Pending

1. **Interactive permission relay (future work).** In `default`/`plan`
   permission modes the bridge denies every non-read-only tool with
   "denied by bridge policy" — there is no Telegram inline-button approval
   flow yet. The Agent SDK's `canUseTool` supports pending approvals
   indefinitely (see `docs/research/claude-agent-sdk-streaming-sessions.md`
   §4.3), so a v2 can relay each tool request to the chat as Allow/Deny
   buttons. Until then, use `acceptEdits` or `bypassPermissions` for
   hands-off operation.

2. **At-most-once turn delivery on subprocess crash.** If the Claude CLI
   subprocess crashes while a turn is in flight, the bridge fails the turn
   with a "please resend your last message" notice instead of redelivering
   the message after the session restarts. Deliberate v1 simplification to
   avoid duplicate executions of side-effectful prompts. Revisit if crash
   frequency proves annoying in practice.

3. **MarkdownV2 formatting (future work).** Outbound messages are sent as
   plain text (no `parse_mode`) to avoid Telegram MarkdownV2 escaping
   pitfalls. Code blocks and bold/italic from Claude render as raw markdown
   characters. A future enhancement can escape + format properly.

4. **Outbound file attachments from Claude (future work).** v1 delivers text
   only. A convention for Claude to designate a file for sending (e.g. a
   `[send file: <path>]` marker parsed from the reply) is not implemented yet
   (refined request R8 is feasibility-gated; recorded here per the design).

5. **Research uncertainties to verify on first real runs** (from
   `docs/research/claude-agent-sdk-streaming-sessions.md`): behavior of
   `error_max_turns` in streaming-input mode (assumed: session stays open);
   streaming-input + `resume` first-turn replay; multi-hour idle behavior of
   the subprocess.

## Completed

*(nothing yet)*

## Dependency vetting log

- **2026-06-09** — vetted via `npm view <pkg> version` + `npm audit` after install:
  - `@anthropic-ai/claude-agent-sdk` **0.3.170** (EXACT pin — pre-1.0 package
    ships breaking changes in minors; see research doc §8.2)
  - `grammy` **^1.43.0** (latest stable at vetting time)
  - `dotenv` **^17.4.2** (latest stable at vetting time)
  - dev: `typescript` ^5.9.3 (stable 5.x line; TS 6.0 released too recently
    to adopt), `@types/node` ^25.9.2
  - `npm audit` result at delivery: see README/report — requirement is ZERO
    advisories HIGH or above.
