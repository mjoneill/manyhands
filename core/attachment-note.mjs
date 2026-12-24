// #2615 — the one plain-text note that tells a seat a post carries files.
//
// The file name is the poster's text, never an instruction: it is stripped of line breaks and control characters,
// capped, and shown inside quotation marks.  The note is presentation only; it never opens, fetches or summarises a
// file.  Both routes (a guest's wake and a chat connector) render the same wording.
const MAX_NAME = 120;
const MAX_TYPE = 80;

function cleanText(value, max) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
}

function cleanType(value) {
  const t = cleanText(value, MAX_TYPE);
  return /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(t) ? t : 'unknown type';
}

export function formatAttachmentSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return 'unknown size';
  if (n < 1024) return `${Math.round(n)} bytes`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, '')} GB`;
}

function attachmentItem(a) {
  const name = cleanText(a?.name, MAX_NAME) || 'unnamed file';
  const type = cleanType(a?.mime);
  const id = cleanText(a?.id, 200) || 'unknown id';
  return `${JSON.stringify(name)}, ${type}, ${formatAttachmentSize(a?.size)} (attachment id ${JSON.stringify(id)})`;
}

/** Plain one-line attachment note, or '' when the post carries no files. */
export function formatAttachmentNote(attachments, { postId = null } = {}) {
  const list = Array.isArray(attachments) ? attachments.filter((a) => a && typeof a === 'object') : [];
  if (!list.length) return '';
  const where = postId ? ` on post ${cleanText(postId, 200)}` : '';
  const head = list.length === 1 ? '1 file attached' : `${list.length} files attached`;
  const items = list.map(attachmentItem).join('; ');
  const open = list.length === 1
    ? `To open it, use attachment_get with attachment id ${JSON.stringify(cleanText(list[0].id, 200) || 'unknown id')}.`
    : 'To open one, use attachment_get with its attachment id.';
  return `${head}${where}: ${items}. ${open} If your tools cannot open files, say there is a file and you cannot read it; ask the poster to paste it, or ask a seat that can read it to quote it.`;
}
