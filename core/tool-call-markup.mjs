/**
 * #2631 — a tool call written as text, taken out of a reply before it is posted.
 *
 * When a seat's lookups run out, its closing call has no tools. A model that still wants one sometimes writes the call
 * as text, and that text reached the room as a post while the call itself (a desk save, both times seen) never ran.
 *
 * Only a block that OPENS AT THE START OF A LINE counts, so a post that names a tool, or quotes the markup inside a
 * sentence, is left alone. A block with no closing tag runs to the end of the reply. Import-free on purpose.
 */
const BLOCKS = [
  { open: /<｜DSML｜\s*calls>/, close: /<\/｜DSML｜\s*calls>/ },   // the shape seen on 12-23 and 12-24
  { open: /<function_calls>/, close: /<\/function_calls>/ },
  { open: /<tool_call>/, close: /<\/tool_call>/ },
];
const NAME = /invoke name="([^"]+)"|"name"\s*:\s*"([^"]+)"/g;

/** @returns {{ text: string, calls: string[], removed: boolean }} the reply without tool-call blocks, and the tools they named */
export function stripToolCallMarkup(reply) {
  let text = String(reply ?? '');
  const calls = []; let removed = false;
  for (const { open, close } of BLOCKS) {
    for (;;) {
      const lineStart = new RegExp(`(^|\\n)[ \\t]*(?=${open.source})`).exec(text);
      if (!lineStart) break;
      const from = lineStart.index + lineStart[1].length;
      const rest = text.slice(from);
      const end = close.exec(rest);
      const to = end ? from + end.index + end[0].length : text.length;
      for (const m of text.slice(from, to).matchAll(NAME)) { const n = m[1] ?? m[2]; if (n && !calls.includes(n)) calls.push(n); }
      text = text.slice(0, from) + text.slice(to); removed = true;
    }
  }
  return { text: removed ? text.trim() : String(reply ?? ''), calls, removed };
}
