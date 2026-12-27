// #2511 — the mark a guest's note carries when it names a card no tool returned on the wake that wrote it.
//
// #1240 refused such a note outright, to stop a guessed card number becoming every later wake's fact. Since guests
// keep an ongoing chat, that rule deleted true notes too (about one in three of one guest's notes, 12-26 to 12-27).
// The note is now kept, and this mark goes on the end of it. It stays visible every time the note is read, so a
// made-up number still comes back marked as unchecked.
//
// The mark is only text. A memory budget measures the note as written (`withoutNoteMark`), so being marked can't
// change whether a note fits or where it sits.

const cardList = (cards) => cards.map((n) => `#${n}`).join(', ');

/** The mark for these card numbers: ` (#2727 wasn't looked up when this was written)`. */
export function noteMark(cards) {
  const list = [...new Set(cards)].sort((a, b) => a - b);
  return ` (${cardList(list)} ${list.length === 1 ? "wasn't" : "weren't"} looked up when this was written)`;
}

const MARK_RE = /\s\(#\d{1,5}(?:, #\d{1,5})* (?:wasn't|weren't) looked up when this was written\)$/;

/** The trailing mark exactly as written (leading space included), or '' when there is none. */
export function markOf(body) {
  return String(body ?? '').match(MARK_RE)?.[0] ?? '';
}

/** The note as written: a trailing mark removed, anything else unchanged. */
export function withoutNoteMark(body) {
  return String(body ?? '').replace(MARK_RE, '');
}
