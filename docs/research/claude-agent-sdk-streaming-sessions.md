# Claude Agent SDK — Streaming-Input Sessions (TypeScript)

- **Research topic:** `claude-agent-sdk-streaming-sessions`
- **SDK version researched:** `@anthropic-ai/claude-agent-sdk` 0.3.170 (Node ≥ 18)
- **Date:** 2026-06-09
- **Depth:** High
- **Purpose:** Implementation reference for the `claude-telegram-bridge` daemon (Option B — Agent SDK with streaming input). Answers the eight focus-area questions raised in `docs/reference/investigation-claude-telegram-bridge.md`.

---

## Overview

`@anthropic-ai/claude-agent-sdk` is the official TypeScript package for embedding the Claude Code agent loop in a host process. It spawns the locally-installed Claude Code CLI binary as a subprocess, communicates via a stream-JSON protocol, and exposes a typed async-generator API. **Streaming-input mode** — where `query()` receives an `AsyncIterable<SDKUserMessage>` instead of a plain string — is the recommended way to hold a long-lived, interactive session. It is the natural fit for a daemon that relays Telegram messages into a persistent Claude conversation.

Key properties for the bridge daemon:
- CLI startup cost is paid **once per daemon lifetime**, not per message.
- The generator stays open between user turns; the host daemon yields new turns as Telegram messages arrive.
- `interrupt()` lets a Telegram `/stop` command cancel a running turn without ending the session.
- `canUseTool` suspends the agent awaiting a host decision (Telegram inline button) before each sensitive tool call.
- Session IDs are persisted to disk under `~/.claude/projects/`; `options.resume` re-attaches after a process restart.

---

## 1. Streaming-Input Lifecycle

### 1.1 `query()` signature

```typescript
function query({
  prompt,
  options
}: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}): Query;
```

`Query` extends `AsyncGenerator<SDKMessage, void>` and adds methods (`interrupt()`, `setPermissionMode()`, `streamInput()`, `close()`, etc.).

### 1.2 `SDKUserMessage` envelope

```typescript
type SDKUserMessage = {
  type: 'user';
  uuid?: UUID;             // optional; auto-generated if omitted
  session_id: string;      // present on replayed messages; may be omitted when yielding
  message: APIUserMessage; // { role: 'user', content: string | ContentBlock[] }
  parent_tool_use_id: string | null;
};
```

When yielding a new user turn from a generator, the minimal form is:

```typescript
yield {
  type: 'user' as const,
  message: {
    role: 'user' as const,
    content: 'Hello, Claude'   // or a ContentBlock[] for images/attachments
  },
  parent_tool_use_id: null
};
```

`session_id` and `uuid` may be omitted on outbound turns; the SDK fills them in.

**With image/file attachments:**
```typescript
yield {
  type: 'user' as const,
  message: {
    role: 'user' as const,
    content: [
      { type: 'text', text: 'Review this image' },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/jpeg',
          data: fs.readFileSync('/tmp/photo.jpg', 'base64')
        }
      }
    ]
  },
  parent_tool_use_id: null
};
```

### 1.3 Turn boundaries and completion detection

The message stream for a single user turn flows in this order when `includePartialMessages: true`:

```
system/init           (first turn only)
stream_event[message_start]
stream_event[content_block_start]
stream_event[content_block_delta] ... (token stream)
stream_event[content_block_stop]
stream_event[message_delta]
stream_event[message_stop]
assistant             (complete assembled message)
... tool executes (one or more tool use/result cycles) ...
result                (subtype: 'success' | 'error_*')
```

Without `includePartialMessages` (default), only `system/init`, `assistant`, and `result` messages are emitted.

**A turn is complete when a `result` message arrives.** In streaming-input mode, after each `result` the generator does NOT end — it stays alive waiting for the next `yield` from the input iterable. The generator ends only when the input iterable is exhausted (`return` or `throw`).

To detect completion per turn:

```typescript
for await (const msg of q) {
  if (msg.type === 'result') {
    if (msg.subtype === 'success') {
      await sendToTelegram(chatId, msg.result);
    } else {
      await sendToTelegram(chatId, `[Error: ${msg.subtype}] ${(msg as any).errors?.join('; ')}`);
    }
  }
}
```

### 1.4 Complete streaming-input skeleton for the bridge daemon

```typescript
import { query, type SDKUserMessage, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';

// A pushable queue — new Telegram messages are pushed here by the bot handler
class TurnQueue {
  private waiters: Array<(msg: SDKUserMessage) => void> = [];
  private pending: SDKUserMessage[] = [];
  private done = false;

  push(msg: SDKUserMessage): void {
    if (this.waiters.length > 0) {
      this.waiters.shift()!(msg);
    } else {
      this.pending.push(msg);
    }
  }

  close(): void { this.done = true; this.waiters.forEach(w => w({ type: 'user', message: { role: 'user', content: '__close__' }, parent_tool_use_id: null })); }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (!this.done) {
      if (this.pending.length > 0) {
        yield this.pending.shift()!;
        continue;
      }
      yield await new Promise<SDKUserMessage>(resolve => this.waiters.push(resolve));
    }
  }
}

const turns = new TurnQueue();

const q = query({
  prompt: turns,
  options: {
    cwd: config.workdir,
    resume: persistedSessionId,         // undefined on first run
    permissionMode: 'acceptEdits',
    canUseTool: telegramApprovalCallback,
    env: { ...process.env },            // Vertex/Foundry vars flow through
    allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'],
    includePartialMessages: false,      // set true for typing indicators
    maxTurns: 100,                      // safeguard; adjust per session
  },
});

// Consume the stream
(async () => {
  for await (const msg of q) {
    if (msg.type === 'system' && msg.subtype === 'init') {
      persistedSessionId = msg.session_id; // capture & save to disk
    }
    if (msg.type === 'result') {
      if (msg.subtype === 'success') {
        await relayReplyToTelegram(msg.result, msg.total_cost_usd);
      } else {
        await relayErrorToTelegram(msg.subtype, (msg as any).errors);
      }
    }
  }
})();

// Bot handler: called for each authorized inbound Telegram message
function onTelegramMessage(text: string): void {
  turns.push({
    type: 'user' as const,
    message: { role: 'user' as const, content: text },
    parent_tool_use_id: null
  });
}
```

### 1.5 `shouldQuery: false` — append without triggering a turn

Added in 0.2.110. Yields a user message that is recorded in the session transcript but does **not** trigger an assistant turn. Useful for injecting context (e.g., a Telegram attachment path) silently alongside the user's text.

```typescript
yield {
  type: 'user' as const,
  message: { role: 'user' as const, content: '[Attachment saved at /tmp/inbox/photo.jpg]' },
  parent_tool_use_id: null,
  shouldQuery: false  // append to transcript only; no assistant response
};
```

---

## 2. Session Resume

### 2.1 Capturing `session_id`

The `session_id` is available on **every** `SDKMessage` (every type has the field), but it is most reliably read from the `system/init` message which is the first message emitted:

```typescript
if (msg.type === 'system' && msg.subtype === 'init') {
  persistedSessionId = msg.session_id;
  await saveSessionId(persistedSessionId);  // write to disk atomically
}
```

It is also present on `SDKResultMessage`, so a fallback is:
```typescript
if (msg.type === 'result') {
  persistedSessionId = msg.session_id; // always safe to record/overwrite
}
```

### 2.2 `options.resume` semantics

```typescript
query({
  prompt: turns,
  options: { resume: 'session-uuid-from-previous-run' }
});
```

- The SDK loads the session JSONL transcript from `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` and re-materializes the context before the first model call.
- The session ID is **reused** (the new turns are appended to the same session file).
- In streaming-input mode, the resumed session accepts further streamed turns normally — the generator behavior is identical to a non-resumed session.

### 2.3 `options.continue` vs `options.resume`

| Option | Effect |
|--------|--------|
| `continue: true` | Resumes the **most recent** session in `cwd`. No explicit ID required. Suitable for single-session apps. |
| `resume: <id>` | Resumes a **specific** session by UUID. Required when multiple sessions exist (multi-user apps) or when a specific session must survive daemon restarts. **Use this for the bridge daemon.** |

### 2.4 `forkSession`

```typescript
query({ prompt: ..., options: { resume: existingId, forkSession: true } });
```

Creates a new session starting from the same history. Useful for "start fresh" without discarding the old conversation. The original session ID is unchanged; the fork gets a new UUID.

### 2.5 Resume after process restart

**This works.** The session JSONL is on disk. The daemon:
1. Reads `persistedSessionId` from `~/.tool-agents/claude-telegram-bridge/session.json`.
2. Opens a new `query()` with `resume: persistedSessionId`.
3. The init message returns the same `session_id`, confirming the resume.
4. Streamed turns continue from the resumed context.

**Critical caveat:** The session file is local to the machine. Cross-host resume requires moving `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` to the same path on the new host, **or** using `options.sessionStore` (alpha) to mirror to external storage. For the bridge daemon (single-machine deployment), local resume is sufficient.

### 2.6 `persistSession: false`

If the daemon explicitly sets `persistSession: false`, no session JSONL is written and `resume` will not work after restart. Do not set this option.

---

## 3. Long-Lived Session Behavior

### 3.1 Subprocess lifetime

In streaming-input mode, **the Claude Code CLI subprocess stays alive** for the duration of the `query()` call. Each call to `query()` with an `AsyncIterable` prompt spawns one subprocess that persists until the iterable is exhausted or the generator is returned/thrown. Between user turns (while the generator is awaiting the next `yield`), the subprocess is idle but running.

### 3.2 Idle timeout

There is no documented built-in idle timeout for the subprocess itself. The subprocess waits indefinitely for the next user turn while the input iterable is open. However, upstream API connections may time out; see the `API_TIMEOUT_MS` and `CLAUDE_STREAM_IDLE_TIMEOUT_MS` environment variables (Section 7).

### 3.3 Context growth and compaction

As turns accumulate, the context window fills. The SDK handles this automatically with **conversation compaction**. When compaction occurs, the SDK emits a `SDKCompactBoundaryMessage`:

```typescript
type SDKCompactBoundaryMessage = {
  type: 'system';
  subtype: 'compact_boundary';
  uuid: UUID;
  session_id: string;
  compact_metadata: {
    trigger: 'manual' | 'auto';
    pre_tokens: number;
  };
};
```

The `PreCompact` hook fires before compaction, allowing the daemon to archive the full transcript. Handle the boundary in the message loop:

```typescript
if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
  log.info({ event: 'context_compacted', preTokens: msg.compact_metadata.pre_tokens });
  // Optionally notify the Telegram chat that the context was summarized
}
```

### 3.4 `maxTurns`

`maxTurns` caps the number of agentic tool-use round trips **within a single user turn** (not across turns). When the limit is reached, the result message has `subtype: 'error_max_turns'`. In streaming-input mode, the generator does NOT end on `error_max_turns`; it emits the result and continues waiting for the next user turn.

```typescript
// Safe to just log and continue — the session is still alive
if (msg.type === 'result' && msg.subtype === 'error_max_turns') {
  await relayErrorToTelegram('Reached turn limit. Try a more specific request.');
}
```

### 3.5 Context-limit / budget errors

`error_max_budget_usd` is emitted when `maxBudgetUsd` is exceeded. `error_during_execution` is a catch-all for unexpected runtime errors. The bridge daemon should relay these as Telegram messages and optionally restart the session:

```typescript
const FATAL_SUBTYPES = new Set(['error_during_execution']);

if (msg.type === 'result' && FATAL_SUBTYPES.has(msg.subtype)) {
  // The subprocess may be in a bad state — close and re-open
  await q.close();
  await restartSession();
}
```

---

## 4. `canUseTool` Callback

### 4.1 Full type signatures

```typescript
// The callback type
type CanUseTool = (
  toolName: string,
  input: ToolInput,
  options: {
    signal: AbortSignal;
    suggestions?: PermissionUpdate[];
  }
) => Promise<PermissionResult>;

// The result type
type PermissionResult =
  | {
      behavior: 'allow';
      updatedInput: ToolInput;            // pass through input, possibly modified
      updatedPermissions?: PermissionUpdate[];  // optional: auto-approve matching future calls
    }
  | {
      behavior: 'deny';
      message: string;                    // Claude reads this and may adjust approach
      interrupt?: boolean;                // if true, also interrupts the current turn
    };
```

### 4.2 When `canUseTool` fires

The callback fires for **every tool call** that is not already covered by:
1. `allowedTools` (auto-approve list)
2. `disallowedTools` (blocked)
3. `permissionMode: 'bypassPermissions'` (all pass)
4. `permissionMode: 'dontAsk'` (unlisted tools are auto-denied, callback is NOT called)
5. A hook returning `permissionDecision: 'allow'` or `'deny'` (hooks run first)

It also fires for `AskUserQuestion` (Claude asking a clarifying question via its built-in tool).

### 4.3 Telegram inline-button approval flow

```typescript
import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';

const PERMISSION_TIMEOUT_MS = 30_000;

const telegramApprovalCallback: CanUseTool = async (toolName, input, { signal }) => {
  const description = formatToolDescription(toolName, input);  // human-readable summary
  const msgId = await sendTelegramInlineButtons(chatId, description, ['Allow', 'Deny']);

  return new Promise<PermissionResult>((resolve) => {
    const timer = setTimeout(() => {
      cleanupButtonListener(msgId);
      resolve({ behavior: 'deny', message: 'Approval timed out — denied by default.' });
    }, PERMISSION_TIMEOUT_MS);

    // AbortSignal fires when the query is cancelled
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      cleanupButtonListener(msgId);
      resolve({ behavior: 'deny', message: 'Query aborted.' });
    }, { once: true });

    onButtonCallback(msgId, (choice: 'Allow' | 'Deny') => {
      clearTimeout(timer);
      cleanupButtonListener(msgId);
      if (choice === 'Allow') {
        resolve({ behavior: 'allow', updatedInput: input });
      } else {
        resolve({ behavior: 'deny', message: 'Denied by user via Telegram.' });
      }
    });
  });
};
```

Key points:
- The callback can be **pending indefinitely** — the session remains paused until it returns. No timeout is imposed by the SDK itself.
- The `AbortSignal` in `options.signal` fires if the query is cancelled while waiting. Always respect it to avoid hanging.
- Pass `interrupt: true` in the deny response to also interrupt the current turn (equivalent to calling `q.interrupt()`).
- To auto-approve a class of tool calls in the future, echo back a `PermissionUpdate` from `suggestions`:
  ```typescript
  resolve({ behavior: 'allow', updatedInput: input, updatedPermissions: suggestions?.[0] ? [suggestions[0]] : [] });
  ```

### 4.4 Interaction with `permissionMode`

The SDK evaluates permissions in this priority order:
1. `disallowedTools` rules (deny always, even in `bypassPermissions`)
2. `allowedTools` rules (auto-allow)
3. Hooks (`PreToolUse` returning `permissionDecision`)
4. Permission mode: `bypassPermissions` → allow; `dontAsk` → deny; `acceptEdits` → allow file ops
5. `canUseTool` callback (everything not handled above in `default` / `acceptEdits` modes)

**Recommended posture for the bridge daemon:**
```typescript
options: {
  permissionMode: 'acceptEdits',      // auto-approve file reads/writes
  allowedTools: ['Read', 'Glob', 'Grep'],  // additional no-prompt tools
  canUseTool: telegramApprovalCallback,    // relay everything else to Telegram
}
```

This lets Claude read and edit files freely while prompting via Telegram for `Bash`, network, or other sensitive tools.

---

## 5. Subprocess Supervision

### 5.1 What happens when the subprocess crashes

If the Claude Code CLI subprocess dies unexpectedly, the `query()` async generator throws or terminates. In practice:
- The for-await loop exits (the generator returns without a `result` message in the stream).
- Any `AbortController` signal fires.
- The error, if any, surfaces as a rejected promise or a thrown exception from the generator.

### 5.2 Detecting subprocess death

```typescript
try {
  for await (const msg of q) {
    // handle messages
  }
  // Generator completed normally (input iterable exhausted)
} catch (err) {
  // Subprocess crashed or another fatal error
  log.error({ event: 'session_error', err });
  await handleSessionCrash();
}
```

### 5.3 `AbortController` / cancellation

```typescript
const controller = new AbortController();

const q = query({
  prompt: turns,
  options: {
    abortController: controller,
    // ...
  }
});

// To cancel the entire query (kills subprocess):
controller.abort();
```

Note: `interrupt()` (Section 5.4) is preferred for cancelling the current **turn** while keeping the session alive. `AbortController.abort()` terminates the **entire session** and subprocess.

### 5.4 `interrupt()`

```typescript
// Only available in streaming-input mode
await q.interrupt();
```

`interrupt()` cancels the **current in-flight turn** (stops the model's current response and tool execution) without ending the session. After `interrupt()`:
- The current turn yields a `result` message with `subtype: 'error_during_execution'` or similar.
- The generator continues, waiting for the next user turn from the input iterable.
- Context from completed turns is preserved.

This is the correct handler for a Telegram `/stop` command.

### 5.5 Daemon restart-and-resume pattern

```typescript
// session.json persisted at ~/.tool-agents/claude-telegram-bridge/session.json
interface SessionFile {
  sessionId: string;
  cwd: string;
  updatedAt: string; // ISO timestamp
}

async function startBridgeSession(): Promise<void> {
  const savedSession = await loadSessionFile();  // null on first run
  const turns = new TurnQueue();

  const q = query({
    prompt: turns,
    options: {
      cwd: config.workdir,
      resume: savedSession?.sessionId,          // undefined on first run
      env: { ...process.env },
      permissionMode: config.permissionMode,
      canUseTool: telegramApprovalCallback,
      // ... other options
    }
  });

  try {
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        await saveSessionFile({ sessionId: msg.session_id, cwd: config.workdir });
      }
      if (msg.type === 'result') {
        await handleResult(msg);
      }
      // handle other message types
    }
  } catch (err) {
    log.error({ event: 'subprocess_crash', err });
    // Delay then restart with resume — the session ID is already saved
    await delay(RESTART_DELAY_MS);
    await startBridgeSession();  // recursive restart
  }
}
```

### 5.6 `pathToClaudeCodeExecutable`

By default, the SDK resolves the Claude Code binary from the bundled optional-dependency packages (`@anthropic-ai/claude-agent-sdk-darwin-arm64`, etc.). On most Node.js deployments this just works. Override if needed:

```typescript
options: {
  pathToClaudeCodeExecutable: '/opt/homebrew/bin/claude',  // explicit path
}
```

### 5.7 `env` option — passing Vertex/Foundry variables

**Critical:** As of 0.2.113 / 0.3.149, `options.env` **replaces** the subprocess environment rather than merging. Always spread `process.env`:

```typescript
options: {
  env: {
    ...process.env,          // inherit PATH, HOME, GOOGLE_APPLICATION_CREDENTIALS, etc.
    SOME_EXTRA: 'value',     // add or override specific vars
  }
}
```

Without `...process.env`, the subprocess may lack `PATH`, authentication credentials, etc.

For Vertex AI:
```typescript
env: {
  ...process.env,
  CLAUDE_CODE_USE_VERTEX: '1',
  ANTHROPIC_VERTEX_PROJECT_ID: config.vertexProjectId,
  CLOUD_ML_REGION: config.cloudRegion,
  // GOOGLE_APPLICATION_CREDENTIALS or ADC (gcloud auth application-default login) must be set
}
```

For Foundry:
```typescript
env: {
  ...process.env,
  CLAUDE_CODE_USE_FOUNDRY: '1',
  // Azure credential vars as required by Foundry documentation
}
```

---

## 6. Output Handling

### 6.1 All `SDKMessage` types

```typescript
type SDKMessage =
  | SDKSystemMessage          // type: 'system', subtype: 'init' | 'compact_boundary' | 'api_retry' | 'status' | ...
  | SDKAssistantMessage       // type: 'assistant', complete model response
  | SDKUserMessage            // type: 'user', replayed user turns
  | SDKUserMessageReplay      // type: 'user' (with UUID), replayed
  | SDKResultMessage          // type: 'result', turn complete
  | SDKPartialAssistantMessage // type: 'stream_event', only with includePartialMessages: true
  | SDKCompactBoundaryMessage; // type: 'system', subtype: 'compact_boundary'
```

### 6.2 Extracting final reply text per turn

The `SDKResultMessage` with `subtype: 'success'` carries the complete text result:

```typescript
if (msg.type === 'result' && msg.subtype === 'success') {
  const replyText: string = msg.result;  // complete response text
  const costUsd: number = msg.total_cost_usd;
  const numTurns: number = msg.num_turns;
  const durationMs: number = msg.duration_ms;
}
```

For progress indication (typing indicator) use partial messages:

```typescript
if (msg.type === 'stream_event') {
  const event = msg.event;
  if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
    // event.delta.text is a token chunk — accumulate for live editing a Telegram message
    partialBuffer += event.delta.text;
  }
}
```

### 6.3 Cost and usage fields on `SDKResultMessage` (success)

```typescript
type SDKResultSuccess = {
  type: 'result';
  subtype: 'success';
  uuid: UUID;
  session_id: string;
  duration_ms: number;          // wall time for this turn
  duration_api_ms: number;      // API-only time
  is_error: boolean;            // false for success
  num_turns: number;            // tool-use round trips in this turn
  result: string;               // final text
  total_cost_usd: number;       // client-side estimate for this turn
  usage: NonNullableUsage;      // { input_tokens, output_tokens, ... }
  modelUsage: {                 // per-model breakdown
    [modelName: string]: ModelUsage;
  };
  permission_denials: SDKPermissionDenial[];
  structured_output?: unknown;  // only if outputFormat was set
};
```

### 6.4 Error result subtypes and handling

```typescript
type ErrorSubtype =
  | 'error_max_turns'          // maxTurns exceeded — session remains open, can continue
  | 'error_during_execution'   // runtime error — subprocess may be unstable
  | 'error_max_budget_usd'     // maxBudgetUsd exceeded — session remains open
  | 'error_max_structured_output_retries'; // structured output parse failed

// Error result shape
type SDKResultError = {
  type: 'result';
  subtype: ErrorSubtype;
  uuid: UUID;
  session_id: string;
  duration_ms: number;
  duration_api_ms: number;
  is_error: boolean;      // true
  num_turns: number;
  total_cost_usd: number;
  usage: NonNullableUsage;
  modelUsage: { [modelName: string]: ModelUsage };
  permission_denials: SDKPermissionDenial[];
  errors: string[];       // human-readable error messages
};
```

### 6.5 Streaming partial messages for Telegram typing indicators

```typescript
const q = query({
  prompt: turns,
  options: {
    includePartialMessages: true,
    // ...
  }
});

let typingInterval: NodeJS.Timeout | undefined;
let partialBuffer = '';

for await (const msg of q) {
  if (msg.type === 'stream_event') {
    // Start typing indicator on first token
    if (!typingInterval) {
      typingInterval = setInterval(() => bot.sendChatAction(chatId, 'typing'), 5_000);
    }
    const event = msg.event;
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      partialBuffer += event.delta.text;
    }
  }
  if (msg.type === 'result') {
    clearInterval(typingInterval);
    typingInterval = undefined;
    partialBuffer = '';
    if (msg.subtype === 'success') await sendToTelegram(chatId, msg.result);
  }
}
```

---

## 7. Options That Matter for the Bridge Daemon

### 7.1 Full relevant options reference

| Option | Type | Default | Notes |
|--------|------|---------|-------|
| `cwd` | `string` | `process.cwd()` | Working directory for the Claude session. Set to `config.workdir` on the target machine. |
| `resume` | `string` | `undefined` | Session UUID to resume. Read from `session.json` at startup. |
| `continue` | `boolean` | `false` | Resume most-recent session. Use `resume` instead for explicit session control. |
| `forkSession` | `boolean` | `false` | Fork on resume. Used for `/new` Telegram command. |
| `env` | `Record<string, string\|undefined>` | `process.env` | **Replaces** subprocess env — always spread `...process.env`. Vertex/Foundry vars go here. |
| `permissionMode` | `PermissionMode` | `'default'` | Recommended: `'acceptEdits'` + `canUseTool`. |
| `canUseTool` | `CanUseTool` | `undefined` | Permission relay to Telegram. |
| `allowedTools` | `string[]` | `[]` | Pre-approved tools. Overrides the per-call callback for these. |
| `disallowedTools` | `string[]` | `[]` | Blocked tools. |
| `allowDangerouslySkipPermissions` | `boolean` | `false` | Required to enable `bypassPermissions` mode. |
| `maxTurns` | `number` | unlimited | Max tool-use round trips per user turn. Recommended: 50–100 for daemon. |
| `maxBudgetUsd` | `number` | `undefined` | Session-level cost cap. Consider setting per the target backend's billing. |
| `includePartialMessages` | `boolean` | `false` | Enable for typing indicators. |
| `systemPrompt` | `string \| preset` | minimal | Custom instructions. `{ type: 'preset', preset: 'claude_code' }` loads the full Claude Code prompt. |
| `settingSources` | `SettingSource[]` | all | Control which `~/.claude/` filesystem config is loaded. Pass `[]` for deterministic behavior on target machine. |
| `persistSession` | `boolean` | `true` | Must be `true` (default) for resume to work. Never set `false`. |
| `abortController` | `AbortController` | auto | Supply your own for cancellation. |
| `pathToClaudeCodeExecutable` | `string` | auto | Override if the bundled binary resolution fails on the target machine. |
| `hooks` | `HookCallbacks` | `{}` | `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart`, `SessionEnd`, `PreCompact`, etc. |
| `debug` | `boolean` | `false` | Enable verbose debug mode in the subprocess. |
| `debugFile` | `string` | `undefined` | Write subprocess debug logs to a file (enables `debug` implicitly). |
| `stderr` | `(data: string) => void` | `undefined` | Callback for subprocess stderr output. |
| `model` | `string` | CLI default | Model alias or full ID. See 7.2 for backend-specific formats. |

### 7.2 Model selection per backend

The SDK accepts either the short alias or the full provider-specific model ID. The `ANTHROPIC_MODEL` environment variable also sets the default for all backends.

**Anthropic API (development machine):**
```typescript
model: 'claude-sonnet-4-5'  // or full: 'claude-sonnet-4-5-20250929'
```

**Vertex AI:**
Model IDs use the regional endpoint format. The recommended approach is to set via env var rather than the `model` option:
```bash
ANTHROPIC_MODEL="claude-sonnet-4-5@20250929"  # Vertex uses @ separator
# or
ANTHROPIC_DEFAULT_MODEL="claude-sonnet-4-5@20250929"
```
The Vertex model ID format uses `@` between model name and version: `claude-sonnet-4-5@20250929`.

**Foundry (Azure):**
Model IDs depend on the deployment name in Azure AI Foundry. Set via env var:
```bash
ANTHROPIC_MODEL="your-azure-deployment-name"
```

### 7.3 `settingSources` — deterministic behavior on target machine

The default loads all filesystem settings (`user`, `project`, `local`, managed policy). For the bridge daemon, consider:

```typescript
settingSources: [],  // load NO filesystem settings — pure programmatic control
// or
settingSources: ['user'],  // load ~/.claude/settings.json only (user preferences)
```

Setting `[]` gives the most deterministic, portable behavior across machines and avoids accidentally loading the target machine's CLAUDE.md instructions as a system prompt. Offer this as an opt-in config value; the default (all sources loaded) may be preferable if the user wants their project's CLAUDE.md instructions applied.

### 7.4 API timeout and stall detection env vars

Pass these through `env` to control network timeouts:

```typescript
env: {
  ...process.env,
  API_TIMEOUT_MS: '120000',                     // per-request timeout (default 600000 ms)
  CLAUDE_CODE_MAX_RETRIES: '5',                 // max retries (default 10)
  CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS: '120000', // subagent stall watchdog
  CLAUDE_ENABLE_STREAM_WATCHDOG: '1',           // abort stalled response streams
  CLAUDE_STREAM_IDLE_TIMEOUT_MS: '60000',       // stream idle timeout (min 300000, clamped)
}
```

### 7.5 `startup()` — pre-warm the subprocess

For improved first-message latency on daemon start:

```typescript
import { startup } from '@anthropic-ai/claude-agent-sdk';

// At daemon startup, before the first message arrives:
const warm = await startup({
  options: { cwd: config.workdir, env: { ...process.env }, /* ... */ },
  initializeTimeoutMs: 60_000
});

// When the first Telegram message arrives:
for await (const msg of warm.query(turns)) { /* ... */ }
```

`startup()` is part of the public API since 0.2.111.

---

## 8. Version Stability

### 8.1 Current version

`@anthropic-ai/claude-agent-sdk@0.3.170` (released 2026-06-09, per npm registry and investigation document). Requires Node.js 18+.

### 8.2 Pinning recommendation

**Pin the exact version** (no `^` or `~`) in `package.json`. The package is pre-1.0 and Anthropic ships breaking changes in minor versions. The changelog shows 3+ breaking changes in the 0.2.x → 0.3.x transition:

```json
{
  "dependencies": {
    "@anthropic-ai/claude-agent-sdk": "0.3.170"
  }
}
```

Update manually and test after each upgrade.

### 8.3 Recent breaking changes (0.2.x → 0.3.x)

| Version | Change | Impact |
|---------|--------|--------|
| **0.3.142** | Removed `unstable_v2_createSession` / `unstable_v2_resumeSession` / `unstable_v2_prompt`. Use `query()`. | High — any v2 API usage must migrate to `query()` with `AsyncIterable` prompt |
| **0.3.142** | MCP servers now connect in background by default; sessions start immediately | Medium — servers may report `status: 'pending'` in `init` |
| **0.3.142** | Switched from `TodoWrite` to Task tools (`TaskCreate`/`TaskUpdate`/`TaskGet`/`TaskList`) | Low — tool consumers only |
| **0.2.113** | `options.env` replaces `process.env` instead of overlaying | **Critical** — broke Vertex/Foundry credential pass-through for all callers that didn't spread `process.env` |
| **0.3.149** | Reverted 0.2.111 overlay behavior; env once again **replaces** | Critical — always spread `...process.env` |

### 8.4 Where the changelog lives

- TypeScript SDK: https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md
- Bugs/issues: https://github.com/anthropics/claude-agent-sdk-typescript/issues

### 8.5 SDK version tracks Claude Code version

Each SDK release is labeled "Updated to parity with Claude Code v2.1.NNN". The SDK and the CLI binary are tightly coupled — always run the version of the CLI that matches the installed SDK.

### 8.6 Peer dependencies

Since 0.3.143, `@anthropic-ai/sdk` and `@modelcontextprotocol/sdk` are `peerDependencies`. They are bundled in the SDK package, so runtime behavior is unaffected. For TypeScript type resolution, npm/pnpm auto-install them; yarn classic users should add them explicitly.

---

## Complete Working Example: Bridge Session Driver

The following is a minimal but complete TypeScript driver that covers all the patterns above:

```typescript
import {
  query,
  type SDKUserMessage,
  type SDKMessage,
  type CanUseTool,
  type PermissionResult,
} from '@anthropic-ai/claude-agent-sdk';
import fs from 'fs/promises';
import path from 'path';

const SESSION_FILE = path.join(process.env.HOME!, '.tool-agents/claude-telegram-bridge/session.json');
const RESTART_DELAY_MS = 5_000;

interface SessionData { sessionId: string; cwd: string; updatedAt: string; }

async function loadSession(): Promise<SessionData | null> {
  try {
    return JSON.parse(await fs.readFile(SESSION_FILE, 'utf8'));
  } catch { return null; }
}

async function saveSession(sessionId: string, cwd: string): Promise<void> {
  await fs.mkdir(path.dirname(SESSION_FILE), { recursive: true, mode: 0o700 });
  await fs.writeFile(SESSION_FILE, JSON.stringify({ sessionId, cwd, updatedAt: new Date().toISOString() }), { mode: 0o600 });
}

// Simple async queue for multi-producer (bot) → single consumer (SDK) messages
class MessageQueue {
  private queue: SDKUserMessage[] = [];
  private resolver: ((msg: SDKUserMessage) => void) | null = null;
  private closed = false;

  push(msg: SDKUserMessage): void {
    if (this.resolver) { this.resolver(msg); this.resolver = null; }
    else this.queue.push(msg);
  }

  close(): void { this.closed = true; if (this.resolver) this.resolver({ type: 'user', message: { role: 'user', content: '' }, parent_tool_use_id: null }); }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      if (this.queue.length) { yield this.queue.shift()!; continue; }
      if (this.closed) return;
      yield await new Promise<SDKUserMessage>(r => { this.resolver = r; });
    }
  }
}

// Export the queue so the bot layer can push Telegram messages into it
export const messageQueue = new MessageQueue();

// Permission relay — customize with your Telegram bot client
const makeCanUseTool = (sendApprovalRequest: (toolName: string, input: unknown) => Promise<boolean>): CanUseTool => {
  return async (toolName, input, { signal }): Promise<PermissionResult> => {
    const approved = await Promise.race([
      sendApprovalRequest(toolName, input),
      new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }))
    ]);
    if (approved) return { behavior: 'allow', updatedInput: input };
    return { behavior: 'deny', message: 'Denied by user via Telegram.' };
  };
};

export async function runBridgeSession(config: {
  workdir: string;
  permissionMode: 'acceptEdits' | 'bypassPermissions' | 'default';
  sendReply: (text: string) => Promise<void>;
  sendApproval: (toolName: string, input: unknown) => Promise<boolean>;
  onSessionId?: (id: string) => void;
}): Promise<void> {
  const saved = await loadSession();
  const validResume = saved?.cwd === config.workdir ? saved.sessionId : undefined;

  const q = query({
    prompt: messageQueue,
    options: {
      cwd: config.workdir,
      resume: validResume,
      permissionMode: config.permissionMode,
      canUseTool: makeCanUseTool(config.sendApproval),
      allowedTools: ['Read', 'Glob', 'Grep'],
      env: { ...process.env },
      maxTurns: 100,
      persistSession: true,
      settingSources: [],          // deterministic: load no filesystem settings
    }
  });

  try {
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        await saveSession(msg.session_id, config.workdir);
        config.onSessionId?.(msg.session_id);
      }
      if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
        // Context was compacted — optionally notify the user
      }
      if (msg.type === 'result') {
        if (msg.subtype === 'success') {
          await config.sendReply(msg.result);
        } else {
          await config.sendReply(`[Claude error: ${msg.subtype}]`);
          if (msg.subtype === 'error_during_execution') throw new Error('Fatal subprocess error');
        }
      }
    }
  } catch (err) {
    // Subprocess crashed — restart after delay (session is already persisted)
    await new Promise(r => setTimeout(r, RESTART_DELAY_MS));
    await runBridgeSession(config);  // recursive restart with resume
  }
}

// Interrupt from Telegram /stop command
export async function interruptCurrentTurn(q: ReturnType<typeof query>): Promise<void> {
  await q.interrupt();
}
```

---

## Assumptions & Scope

| Assumption | Confidence | Impact if Wrong |
|------------|------------|-----------------|
| `options.env` replaces rather than merges with `process.env` (per 0.2.113/0.3.149 changelog) | HIGH | Vertex/Foundry credentials would not reach the subprocess — always spread `...process.env` to be safe regardless |
| Session JSONL file path is `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` | HIGH (documented) | Resume across machines would require a different file path |
| Streaming-input mode keeps the subprocess alive indefinitely between turns | HIGH (documented) | Idle timeout handling would be required |
| `canUseTool` callback can stay pending indefinitely (no SDK-imposed timeout) | HIGH | Daemon would need its own timeout to avoid blocking turns forever |
| `error_max_turns` result does NOT end the streaming-input session | MEDIUM (inferred from docs; behavior for streaming vs single-message not explicitly stated for this case) | Would need to re-open `query()` on `error_max_turns` instead of just relaying the error to Telegram |
| Vertex/Foundry model IDs use `@` separator and must be set via env var | MEDIUM (based on general docs, not SDK-specific confirmation) | Model selection on Vertex/Foundry may fail silently if wrong format |
| `startup()` works with streaming-input mode (i.e., `warm.query(asyncIterable)` is valid) | MEDIUM (documented for string prompts; streaming-input variant inferred) | `startup()` may not accept an `AsyncIterable` prompt — use plain `query()` in that case |

### Uncertainties & Gaps

- **Exact idle behavior between turns:** No documentation explicitly states what happens to the subprocess after many hours of idle. A long idle period might trigger OS-level process suspension or OOM on low-memory systems. Recommend adding a heartbeat or health-check if planning >8 hour sessions.
- **Streaming-input + resume: first turn behavior:** The documentation confirms `resume` works with `query()`. It does not explicitly confirm that an `AsyncIterable` prompt + `resume` correctly replays the session before the first new turn arrives. The Context7 examples use string prompts with `resume`. Practical testing is required.
- **`error_max_turns` in streaming-input mode:** Whether the generator stays open or closes after this error subtype in streaming-input mode is not explicitly documented. The investigation doc asserts it stays open; this should be verified during testing.
- **`startup()` + `AsyncIterable`:** The `startup()` docs show `warm.query("string")`. Whether `warm.query(asyncIterable)` is supported is undocumented. If not supported, avoid `startup()` and use plain `query()` directly.
- **Compaction and session resume:** After context compaction, the session JSONL contains a compacted summary. Resuming such a session should work, but the pre-compaction transcript is no longer fully recoverable from the JSONL. This is expected behavior but worth noting for audit-trail purposes.

### Clarifying Questions for Follow-up

1. Does `error_max_turns` result in a streaming-input `query()` cause the generator to close, or does it continue waiting for the next user turn?
2. Does `warm.query(asyncIterable)` work with the `startup()` pre-warm API?
3. Is there a documented keep-alive mechanism or idle timeout for streaming-input sessions running for 12–24 hours?
4. What is the exact Vertex/Foundry model ID format expected by the `model` option (vs. env var approach)?
5. Are there known issues with streaming-input + `resume` specifically (as opposed to string prompt + `resume`)?

---

## References

| # | Source | URL | Information Gathered |
|---|--------|-----|---------------------|
| 1 | Official TypeScript SDK reference | https://code.claude.com/docs/en/agent-sdk/typescript | Complete `Options` type, `Query` interface, all message types, `canUseTool`/`PermissionResult` types, `env` note, `startup()` API |
| 2 | Sessions guide | https://code.claude.com/docs/en/agent-sdk/sessions | `resume`/`continue`/`forkSession` semantics, session file location, cross-host resume, `listSessions()`/`getSessionMessages()` |
| 3 | Streaming vs single-mode guide | https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode | Streaming input mode as recommended default, use cases |
| 4 | Streaming output guide | https://code.claude.com/docs/en/agent-sdk/streaming-output | `includePartialMessages` flow, `stream_event` types, message order |
| 5 | Permissions guide | https://code.claude.com/docs/en/agent-sdk/permissions | Permission modes, `allowedTools`/`disallowedTools`, evaluation order |
| 6 | User input / `canUseTool` guide | https://code.claude.com/docs/en/agent-sdk/user-input | `CanUseTool` signature, `PermissionResult`, approval/deny response patterns, `AskUserQuestion` handling |
| 7 | Hooks guide | https://code.claude.com/docs/en/agent-sdk/hooks | Available hooks, `PreToolUse`/`PostToolUse`/`PreCompact`/`SessionStart`/`SessionEnd` |
| 8 | Headless (CLI) docs | https://code.claude.com/docs/en/headless | `--resume`, session ID capture, `api_retry` event, `system/init` event fields |
| 9 | SDK overview | https://code.claude.com/docs/en/agent-sdk/overview | Auth methods (Vertex/Foundry), changelog links, SDK vs CLI comparison |
| 10 | TypeScript SDK CHANGELOG | https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md | Breaking changes 0.2.x→0.3.x, `env` replace-not-merge note (0.2.113/0.3.149), `startup()` public API (0.2.111) |
| 11 | Context7 `/nothflare/claude-agent-sdk-docs` | (Context7 internal) | `SDKMessage` union type definitions, `SDKResultMessage` variants, `SDKSystemMessage`, `SDKCompactBoundaryMessage`, streaming-input generator examples, session management code samples |
| 12 | Investigation document | `docs/reference/investigation-claude-telegram-bridge.md` | Architecture context, confirmed facts about SDK behavior, focus areas |
| 13 | Quickstart | https://code.claude.com/docs/en/agent-sdk/quickstart | Permission mode table, `allowedTools` semantics |

### Recommended for Deep Reading

- **TypeScript SDK reference** (source 1): The single most complete reference — the full `Options` table has ~40 fields; reading it in full reveals options like `sessionStore`, `enableFileCheckpointing`, and `agentProgressSummaries` that may be relevant for production hardening.
- **CHANGELOG.md** (source 10): Essential reading before any version upgrade; the 0.2.113 `env` breaking change and the 0.3.142 v2-API removal affected many users silently.
- **User input guide** (source 6): Full `canUseTool` approval flow with all response variants including `updatedPermissions` (remember-for-next-time) — the Telegram inline-button implementation should cover all these paths.
