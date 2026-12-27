/**
 * #2729 slice 2 — THE NUMBERS A MODEL-CALL ROW CARRIES, classified in ONE place.
 *
 * Slice 1 showed the notes a wake tried to keep and could not, under its own turn
 * (core/seat-chat-view.mjs `notesOf`). Slice 2 counts those same notes as each record is
 * saved, so the count and the line a page prints are the same fact. A count with its own
 * copy of the rule drifts from the detail the first time the rule changes; so the
 * classification lives here once, and both the detail and the save-time count call it.
 *
 * The three numbers a row carries (see `countsOf`):
 *   notesNotKept    how many notes the wake could not keep (refused lines + failed saves)
 *   failedLookups   how many tool hops came back not-ok
 *   failedWake      1 when the wake itself failed (ok:false), else 0 — a flag, never a count of tries
 */

/**
 * The two shapes a note takes on a row:
 *   `memoryRefused`  a line the #1240 guard refused (rows written before #2511 began KEEPING AND MARKING such
 *                    lines): `{ line, reason }`. A refused line was NOT stored, so it is an unkept note;
 *   `memoryWritten`  one entry per REMEMBER line, and on the wire a failed save is the STRINGIFIED `{ error }`
 *                    object the runner pushed when the write threw. Any other entry is a KEPT id — including an
 *                    id that happens to read like a note with the unchecked mark; only an object carrying `error`
 *                    is a failure (the same rule core/model-call-row.mjs refusalsSince uses).
 * Missing text or reason is left null here; a page says "not recorded" rather than guessing.
 */
export function classifyNotes(row) {
  const unkept = [];
  for (const m of (Array.isArray(row?.memoryRefused) ? row.memoryRefused : [])) {
    if (!m || typeof m !== 'object') continue;
    unkept.push({ why: 'refused', text: (typeof m.line === 'string' && m.line) || null, reason: (typeof m.reason === 'string' && m.reason) || null });
  }
  const kept = [];
  for (const m of (Array.isArray(row?.memoryWritten) ? row.memoryWritten : [])) {
    const failure = saveFailure(m);
    if (failure) unkept.push({ why: 'save-failed', text: null, reason: failure });
    else kept.push(savedId(m));
  }
  return { unkept, kept };
}

/** The error a saved-memory entry carries, or null when the entry is a kept id. */
export function saveFailure(m) {
  if (typeof m === 'string') {
    try { const o = JSON.parse(m); return o && typeof o === 'object' && !Array.isArray(o) && o.error ? String(o.error) : null; } catch { return null; }
  }
  return m && typeof m === 'object' && !Array.isArray(m) && m.error ? String(m.error) : null;
}
const savedId = (m) => (typeof m === 'string' ? m : (m && typeof m === 'object' && m.id != null ? String(m.id) : 'not recorded'));

/** How many notes a row tried to keep and could not. Shares its rule with the detail above. */
export function countNotesNotKept(row) {
  return classifyNotes(row).unkept.length;
}

/** How many lookups came back not-ok. A hop is a failure only when it says so (`ok:false`). */
export function countFailedLookups(row) {
  return (Array.isArray(row?.toolHops) ? row.toolHops : []).filter((h) => h && h.ok === false).length;
}

/** 1 when the wake itself failed, else 0. `ok` is absent on a healthy row, so absent is a success. */
export function failedWake(row) {
  return row?.ok === false ? 1 : 0;
}

/** The three whole numbers a row carries, from one pass over the fields they are classified from. */
export function countsOf(row) {
  return { notesNotKept: countNotesNotKept(row), failedLookups: countFailedLookups(row), failedWake: failedWake(row) };
}
