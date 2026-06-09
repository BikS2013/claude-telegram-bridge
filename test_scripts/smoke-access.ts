/**
 * Smoke test: allowlist gating and denial audit record formatting.
 */

import assert from 'node:assert/strict';
import { isAllowed, denialRecord } from '../src/access.js';

const cfg = { allowedUserIds: [111, 222333444] as const };

assert.equal(isAllowed(111, cfg), true);
assert.equal(isAllowed(222333444, cfg), true);
assert.equal(isAllowed(999, cfg), false);
assert.equal(isAllowed(0, cfg), false);
assert.equal(isAllowed(-111, cfg), false);

const rec = denialRecord(999, 555, 'hello there');
assert.equal(rec.direction, 'denied');
assert.equal(rec.userId, 999);
assert.equal(rec.chatId, 555);
assert.equal(rec.text, 'hello there');
assert.ok(typeof rec.ts === 'string' && !Number.isNaN(Date.parse(rec.ts)));
assert.ok(rec.meta && typeof rec.meta['reason'] === 'string');

// Text may be absent (e.g., photo-only message).
const rec2 = denialRecord(999, 555, undefined);
assert.ok(!('text' in rec2));

console.log('smoke-access: PASS');
