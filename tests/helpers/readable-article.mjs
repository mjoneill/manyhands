/**
 * #2256 slice 1 — a test article long enough to be READ. The extractor fails a fetched text shorter than HOLLOW_MIN_CHARS
 * as hollow (page chrome), so a fixture that stands for a real article carries filler lines AFTER its own: every block
 * index and span a row relies on stays where it was, and the floor stays live in the row instead of switched off.
 */
import { HOLLOW_MIN_CHARS } from '../../core/knowledge-blocks.mjs';

export function readable(lines) {
  const out = [...lines];
  for (let i = 0; out.join('\n').replace(/\s+/g, ' ').trim().length < HOLLOW_MIN_CHARS; i += 1) {
    out.push(`Filler line ${i} keeps this test article long enough to be read rather than called hollow.`);
  }
  return out.join('\n');
}
