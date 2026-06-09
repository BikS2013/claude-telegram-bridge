/**
 * Telegram caps messages at 4096 characters. Split long texts, preferring
 * paragraph boundaries, then line boundaries, then spaces, then a hard cut.
 * (Pattern mirrors the official telegram plugin's chunker.)
 */

export const TELEGRAM_MAX_MESSAGE = 4096;

export function chunkText(text: string, max: number = TELEGRAM_MAX_MESSAGE): string[] {
  if (max <= 0) throw new RangeError(`chunkText: max must be > 0, got ${max}`);
  if (text.length === 0) return ['(empty response)'];
  if (text.length <= max) return [text];

  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = max;
    // Prefer the last paragraph break, then line break, then space —
    // but only if the cut keeps the chunk reasonably full (> max/2).
    const para = rest.lastIndexOf('\n\n', max);
    const line = rest.lastIndexOf('\n', max);
    const space = rest.lastIndexOf(' ', max);
    if (para > max / 2) cut = para;
    else if (line > max / 2) cut = line;
    else if (space > 0) cut = space;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]+/, '');
  }
  if (rest.length > 0) out.push(rest);
  return out;
}
