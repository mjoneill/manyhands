/**
 * #310 — a scheduled job's own key, for the day the board runs `SCRUM_AUTH=required`.
 *
 * Five launchd posters write to the board with no credential (#310's 12-04 list). Under `required` each would be refused
 * 401 and fall silent. This reads the key a job is given the way the guest runners and the extractor already get theirs:
 * SCRUM_SEAT_TOKEN_FILE names a 0600 file holding one bearer.
 *
 *   unset            → {}  (no header: today's behaviour, unchanged until the plist says otherwise)
 *   set and readable → { Authorization: 'Bearer …' }
 *   set but unreadable or empty → THROWS. A job configured with a key it cannot read must say so, not post anonymously
 *                                 and be refused later with nobody knowing why.
 *
 * The error names the variable, never the file's content.
 */
import fs from 'node:fs';

export function seatBearerHeaders(env = process.env) {
  const file = env.SCRUM_SEAT_TOKEN_FILE;
  if (!file) return {};
  let token;
  try { token = fs.readFileSync(file, 'utf8').trim(); } catch (e) { throw new Error(`SCRUM_SEAT_TOKEN_FILE is set but cannot be read (${e.code || 'error'})`); }
  if (!token) throw new Error('SCRUM_SEAT_TOKEN_FILE is set but the file is empty');
  if (/\s/.test(token)) throw new Error('SCRUM_SEAT_TOKEN_FILE holds more than one token (whitespace inside)');
  return { Authorization: `Bearer ${token}` };
}
