/**
 * #2292 — is this failure an honest "I can't get this with my tools"? A claim about the SOURCE (it refuses us, it lives
 * in an app, it is a bot wall, its captions are withheld or absent) returns the reason in plain words. A claim about
 * TONIGHT (429, 5xx, DNS, a timeout, a failed run) returns null: those still count against H. Input: a bench row's `why`
 * (`failed: …`) or intake's fail reason (`fetch: …`, or the hollow reason unprefixed). One module, so the bench and the
 * sharer's reply cannot disagree about what "withheld" means.
 */
const WITHHELD = [
  [/\bfetch: 401\b/, 'the site asks for a sign-in, which my tools do not have (HTTP 401)'],
  [/\bfetch: 403\b/, 'the site refused my request (HTTP 403)'],
  [/\bfetch: 451\b/, 'the site refused my request for legal reasons (HTTP 451)'],
  [/\bwithheld: Kaggle loads this whitepaper in its app\b/, 'the page loads the document inside an app, and the page itself carries only its title'],
  [/^(?:failed: )?too short to read:/, 'the page has almost no readable text (usually a bot check, or a page that only renders in a browser)'],
  [/\byoutube: captions withheld\b/, 'the video declares captions, but they came back empty'],
  [/\byoutube: no English captions declared\b/, 'the video has no English captions, so there is no transcript to read'],
];
export function withheldReason(why) {
  if (typeof why !== 'string' || !why) return null;
  for (const [re, plain] of WITHHELD) if (re.test(why)) return plain;
  return null;
}
