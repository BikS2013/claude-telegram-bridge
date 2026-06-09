/**
 * Smoke test: chunkText edge cases — empty, exactly max, long paragraphs,
 * no whitespace at all.
 */

import assert from 'node:assert/strict';
import { chunkText, TELEGRAM_MAX_MESSAGE } from '../src/chunk.js';

// Empty text → placeholder.
assert.deepEqual(chunkText(''), ['(empty response)']);

// Short text → single chunk, unchanged.
assert.deepEqual(chunkText('hello'), ['hello']);

// Exactly 4096 chars → single chunk.
const exact = 'x'.repeat(TELEGRAM_MAX_MESSAGE);
assert.deepEqual(chunkText(exact), [exact]);

// One char over → two chunks, both within limit.
const over = 'x'.repeat(TELEGRAM_MAX_MESSAGE + 1);
const overChunks = chunkText(over);
assert.equal(overChunks.length, 2);
for (const c of overChunks) assert.ok(c.length <= TELEGRAM_MAX_MESSAGE);

// Long paragraph-structured text → splits on paragraph boundaries,
// all chunks within the limit, no content (non-whitespace) lost.
const para = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}: ${'word '.repeat(40)}`).join('\n\n');
const paraChunks = chunkText(para);
assert.ok(paraChunks.length > 1, 'long text must split');
for (const c of paraChunks) {
  assert.ok(c.length <= TELEGRAM_MAX_MESSAGE, `chunk exceeds limit: ${c.length}`);
  assert.ok(c.length > 0, 'no empty chunks');
}
const squash = (s: string) => s.replace(/\s+/g, '');
assert.equal(squash(paraChunks.join('')), squash(para), 'no non-whitespace content lost');

// No whitespace at all → hard split at the limit.
const blob = 'a'.repeat(TELEGRAM_MAX_MESSAGE * 2 + 100);
const blobChunks = chunkText(blob);
assert.equal(blobChunks.length, 3);
assert.equal(blobChunks.join('').length, blob.length, 'hard split must not lose characters');
for (const c of blobChunks) assert.ok(c.length <= TELEGRAM_MAX_MESSAGE);

// Custom max.
const custom = chunkText('aaaa bbbb cccc', 9);
for (const c of custom) assert.ok(c.length <= 9);
assert.equal(squash(custom.join('')), 'aaaabbbbcccc');

console.log('smoke-chunk: PASS');
