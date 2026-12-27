/**
 * #2724 — the page identity fix. A page that records who acted must start with
 * the name the person chose in THIS browser (manyhands.identity), or empty, and
 * must never invent a name for an unchosen identity.
 *
 * The browser rows live in page-identity-browser-2724.test.mjs (they need a
 * server and Chromium). These rows are the source guard that runs with no
 * browser at all: they pin every place the page records a person, so a fallback
 * name cannot come back quietly in a later edit.
 *
 * The locations:
 *   1. settings.html — the "Editing as" box itself (starts empty; JS restores)
 *   2. settings.html — the identity getter the models/agents saves read
 *   3. settings.html — the config, roster, tending and whisper saves, and export
 *   4. commons.html  — whoAmI(), the talk close/reopen identity
 *   5. commons.html  — the talk door's identity, the composer post, the clear
 *   6. commons.html  — the card ruling (core/conversation-view.mjs, opt-in)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { renderReactionRow } from '../core/reactions-view.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const settingsHtml = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
const commonsHtml = fs.readFileSync(path.join(ROOT, 'commons.html'), 'utf8');
const MESSAGE = "Say who's making this change first.";
const firstMatch = (html, re) => (html.match(re) || [])[0] || '';
// #2724 — the seat matcher is embedded in each page's script, so run the page's
// OWN copy: extract its source and build the function from it.
const seatMatcherOf = (html) => {
  const src = firstMatch(html, /const seatKeyForName = \(text, seats\) => \{[\s\S]*?\n\s*\};/);
  assert.ok(src, 'the page defines the seat matcher');
  return new Function(`${src}\nreturn seatKeyForName;`)();
};

test('#2724 the settings "Editing as" box starts empty, never pre-filled with a name', () => {
  const box = firstMatch(settingsHtml, /<input[^>]*id="settings-by"[^>]*>/);
  assert.ok(box, 'the identity box exists on settings.html');
  assert.doesNotMatch(box, /\bvalue\s*=/, 'no value attribute — the JS restores the stored name, or nothing');
});

test('#2724 settings.html reads the identity from the box and invents no name when it is empty', () => {
  const byLine = firstMatch(settingsHtml, /const by = \(\) =>[^\n]*/);
  assert.ok(byLine, 'settings.html has the identity getter the saves use');
  assert.match(byLine, /settingsBy/, 'it reads the box the person actually sees');
  // `|| ''` is allowed; `|| 'someone'` is the defect. A quoted word is a name.
  assert.doesNotMatch(byLine, /\|\|\s*['"][A-Za-z]/, 'no name fallback: ' + byLine);
});

test('#2724 commons.html: neither the talk identity nor the door invents a name', () => {
  const whoAmI = firstMatch(commonsHtml, /const whoAmI = \(\) =>[^\n]*/);
  assert.ok(whoAmI, 'commons.html has the talk identity getter');
  assert.match(whoAmI, /chosenIdentity\(\)/, 'it reads the chosen identity');
  assert.doesNotMatch(whoAmI, /\|\|\s*['"][A-Za-z]/, 'no name fallback: ' + whoAmI);

  const doorBy = firstMatch(commonsHtml, /const by = chosenIdentity\(\)[^\n]*/);
  assert.ok(doorBy, 'commons.html has the talk door identity');
  assert.match(doorBy, /chosenIdentity\(\)/);
  assert.doesNotMatch(doorBy, /\|\|\s*['"][A-Za-z]/, 'no name fallback: ' + doorBy);

  assert.doesNotMatch(commonsHtml, /\.trim\(\) \|\| ['"][A-Za-z]/, 'nothing on the page falls back to a name');
});

test('#2724 both pages share one identity key and show the exact refusal', () => {
  for (const [name, html] of [['settings.html', settingsHtml], ['commons.html', commonsHtml]]) {
    assert.match(html, /manyhands\.identity/, `${name} reads and writes the shared browser identity`);
    assert.ok(html.includes(MESSAGE), `${name} shows the refusal verbatim: ${MESSAGE}`);
  }
});

test('#2724 a save that records a person is refused before any request is sent', () => {
  // settings.html: send() returns the refusal without calling fetch.
  const sendFn = firstMatch(settingsHtml, /async function send\(method, path, body\) \{[\s\S]*?\n\}/);
  assert.ok(sendFn, 'settings.html has the shared save sender');
  assert.match(sendFn, /if \(!who\) return/, 'it refuses before the fetch when the identity is empty');
  assert.match(sendFn, /identityRequired: true/, 'and marks the refusal so the page shows the exact sentence');
});

test('#2724 every settings mutation refuses before its write when no name is chosen', () => {
  // #2724 follow-up — the config, roster, tending and whisper saves and the
  // export were left unguarded by the first cut. Each must refuse BEFORE its
  // fetch, with the exact sentence, and carry the chosen name when it proceeds.
  const refusals = [
    ['config', "const who = by();\n  if (!who) { msg(IDENTITY_REQUIRED, false); return; }"],
    ['roster', "const who = by();\n  if (!who) { rosterMsg(IDENTITY_REQUIRED, false); return; }"],
    ['tending', "const who = ManyhandsIdentity.typed();\n        if (!who) { msg.textContent = ManyhandsIdentity.REQUIRED; return; }"],
    ['whispers', "const who = ManyhandsIdentity.typed();\n        if (!who) throw new Error(ManyhandsIdentity.REQUIRED);"],
    ['export preview', "const who = by();\n      if (!who) { previewEl.textContent = IDENTITY_REQUIRED; previewEl.className = 'export-preview'; return; }"],
    ['export run', "const who = by();\n    if (!who) return setStatus(IDENTITY_REQUIRED, true);"],
  ];
  for (const [what, needle] of refusals) {
    assert.ok(settingsHtml.includes(needle), `${what} must refuse before its write when no name is chosen:\n${needle}`);
  }
  const carriers = [
    ['config', "JSON.stringify({ ...body, by: who })"],
    ['roster', "roles: { po: $('roster-po').value }, by: who }"],
    ['tending', "quietAfterMinutes: Number(input.value), by: who }"],
    ['whispers', "JSON.stringify({ ...(body || {}), by: who })"],
    ['export preview', "JSON.stringify({ by: who, spaces, raw:"],
    ['export run', "const body = { by: who, spaces,"],
  ];
  for (const [what, needle] of carriers) {
    assert.ok(settingsHtml.includes(needle), `${what} must ride the chosen name:\n${needle}`);
  }
  assert.doesNotMatch(settingsHtml, /by: 'settings'/, 'the fabricated `settings` actor is gone');
  assert.doesNotMatch(settingsHtml, /settings-ui/, 'the fabricated `settings-ui` export actor is gone');
});

test('#2724 the commons raised-hands clear refuses before its write when no name is chosen', () => {
  // #2724 follow-up — the clear (both the `blocked` label and the 🚧 raise)
  // was left unguarded. It must refuse before its fetch and name the chooser.
  assert.ok(commonsHtml.includes("const who = chosenIdentity();\n          if (!who) {"),
    'the clear must refuse before its write when no name is chosen');
  assert.ok(commonsHtml.includes("JSON.stringify({ labels: newLabels, by: who })"),
    'the label write must carry the chosen name');
  assert.ok(commonsHtml.includes("author: who, body: '✅ unblocked"),
    'the resolution must name the chosen person');
  assert.doesNotMatch(commonsHtml, /author: 'system'/, 'the fixed `system` author is gone');
});

test('#2724 the commons card ruling refuses before its write when no name is chosen', () => {
  // #2724 follow-up — a card thread's ruling form records a decider. On the
  // commons it starts on the chosen name and refuses when none is chosen; the
  // board's own sheet keeps the roster default (the option is opt-in).
  assert.ok(commonsHtml.includes('rulingBy: chosenIdentity'),
    'the commons passes the chosen identity into the ruling form');
  assert.ok(commonsHtml.includes('rulingRequired: IDENTITY_REQUIRED'),
    'and the refusal sentence for an empty decider');
  const viewModule = fs.readFileSync(path.join(ROOT, 'core', 'conversation-view.mjs'), 'utf8');
  assert.ok(viewModule.includes('if (!who.value) { status.textContent = rulingRequired'),
    'the ruling form refuses an empty decider before its write');
});

// ── #2724 turn 2 — a typed name that belongs to a seat becomes that seat's key ──
// The free-text box on settings.html, and the stored name the commons reads,
// both resolve a name to the seat it belongs to. The two pages carry the same
// small function (compared below), the no-match rule differs by page, and the
// reaction/ruling paths say the exact sentence instead of returning silently.
const viewSrc = () => fs.readFileSync(path.join(ROOT, 'core', 'conversation-view.mjs'), 'utf8');

test('#2724 settings.html turns a typed name into the seat key it belongs to', () => {
  // A typed "Ada" is stored as "ada". The box reads (and stores) through the
  // matcher, so the record carries the key even before the person leaves it.
  assert.match(settingsHtml, /const seatKeyForName = \(text, seats\) => \{/,
    'settings.html has the one small matching function');
  const typed = firstMatch(settingsHtml, /const typed = \(\) =>[^\n]*/);
  assert.ok(typed, 'settings.html has the box reader');
  assert.match(typed, /seatKeyForName\(/, 'the box reader resolves the key, not the display name: ' + typed);
  const remember = firstMatch(settingsHtml, /const remember = \(value\) =>[^\n]*/);
  assert.ok(remember, 'settings.html has the store writer');
  assert.match(remember, /seatKeyForName\(/, 'the store keeps the key: ' + remember);
  const stored = firstMatch(settingsHtml, /const stored = \(\) =>[^\n]*/);
  assert.ok(stored, 'settings.html has the stored reader');
  assert.match(stored, /seatKeyForName\(/, 'a stored display name also resolves to its seat: ' + stored);
});

test('#2724 commons.html resolves a stored name to its seat, or to nobody', () => {
  // A stored "Ada" selects "ada"; a name that matches no seat is nobody on this
  // page (settings keeps the text for a board with no seats yet).
  assert.match(commonsHtml, /import \{[^}]*\bIDENTITIES\b[^}]*\} from '\.\/core\/identity\.mjs'/,
    'the commons reads the seat map from the shared identity module');
  const chosen = firstMatch(commonsHtml, /const chosenIdentity = \(\) =>[^\n]*/);
  assert.ok(chosen, 'the commons has the identity resolver');
  assert.match(chosen, /seatKeyForName\(/, 'a stored display name resolves to the seat key: ' + chosen);
  assert.doesNotMatch(chosen, /\|\|\s*['"][A-Za-z]/, 'no name is invented for an unknown value: ' + chosen);
});

test('#2724 the two pages carry the same seat matcher, so they cannot disagree', () => {
  // The settings identity lives in a classic script and the commons one in a
  // module, so the function is duplicated rather than imported; this pins the
  // two copies identical. Whitespace is ignored (the two scripts indent
  // differently); any change to the logic fails here.
  const pick = (html) => (html.match(/const seatKeyForName = \(text, seats\) => \{[\s\S]*?\n\s*\};/) || [])[0] || '';
  const settingsCopy = pick(settingsHtml);
  const commonsCopy = pick(commonsHtml);
  assert.ok(settingsCopy, 'settings.html defines the matcher');
  assert.ok(commonsCopy, 'commons.html defines the matcher');
  assert.equal(settingsCopy.replace(/\s+/g, ''), commonsCopy.replace(/\s+/g, ''),
    'the two copies are byte-for-byte the same logic');
});

test('#2724 a reaction with nobody chosen says the sentence on the composer and sends nothing', () => {
  const view = viewSrc();
  const toggle = firstMatch(view, /async function toggleReaction\(id, emoji, on\) \{[\s\S]*?\n  \}/);
  assert.ok(toggle, 'the reaction toggle exists');
  assert.match(toggle, /if \(!by\) \{ attachNotice\(IDENTITY_REQUIRED\); return; \}/,
    'with no reactor it says the sentence, not silence');
  // The chip row is read-only without a reactor (no click handler), so the
  // click would vanish unless the view catches it and refuses out loud.
  assert.match(view, /feed\.addEventListener\('click', \(e\) => \{[\s\S]*?closest\('\.cv-reaction, \.cv-reaction-pick'\)[\s\S]*?attachNotice\(IDENTITY_REQUIRED\)/,
    'a read-only chip click is caught and refused with the sentence');
});

test('#2724 the sentence leaves as soon as a name is chosen and after a post', () => {
  const view = viewSrc();
  assert.match(view, /function clearIdentityNotice\(\) \{[\s\S]*?attachStatusEl\.textContent === IDENTITY_REQUIRED[\s\S]*?\}/,
    'only the identity sentence is cleared, never another notice');
  assert.match(view, /who\.addEventListener\('change', \(\) => \{ repaintReactions\(\); clearIdentityNotice\(\); \}\)/,
    'choosing a name clears it at once');
  assert.match(view, /if \(ok\) \{ clearIdentityNotice\(\);/, 'a successful post clears it');
});

// ── #2724 turn 3 — an exact key wins, the add button survives nobody chosen ──
// Four made-up seats cover all three cases: a key that is also another seat's
// display name, a display name only one seat has, and one two seats share.
const MATCH_SEATS = {
  ada: { name: 'Ada L' },
  bo: { name: 'Comet' },
  cy: { name: 'Ada' },
  pip: { name: 'Comet' },
};

test('#2724 an exact key wins, a lone display name resolves, and a shared one is nobody', () => {
  for (const [name, html] of [['commons.html', commonsHtml], ['settings.html', settingsHtml]]) {
    const seatKeyForName = seatMatcherOf(html);
    // "Ada" is cy's display name and also the key ada, ignoring case: the key wins.
    assert.equal(seatKeyForName('ada', MATCH_SEATS), 'ada', `${name}: the exact key wins over a display name`);
    assert.equal(seatKeyForName('Ada', MATCH_SEATS), 'ada', `${name}: the key match ignores case`);
    assert.equal(seatKeyForName('ADA', MATCH_SEATS), 'ada', `${name}: any case of the key wins`);
    assert.equal(seatKeyForName('cy', MATCH_SEATS), 'cy', `${name}: another key resolves to itself`);
    // "Ada L" is only ada's display name, and no key equals it.
    assert.equal(seatKeyForName('Ada L', MATCH_SEATS), 'ada', `${name}: a name only one seat has still resolves`);
    // "Comet" is shared by bo and pip, and is neither's key.
    assert.equal(seatKeyForName('Comet', MATCH_SEATS), null, `${name}: a name two seats share is no match`);
    assert.equal(seatKeyForName('nobody', MATCH_SEATS), null, `${name}: an unknown name is nobody`);
    assert.equal(seatKeyForName('  ', MATCH_SEATS), null, `${name}: empty text is nobody`);
  }
});

const docOf = () => new JSDOM('<!doctype html><body></body>').window.document;
const CHIPS = [{ emoji: '👍', by: ['bo'] }];

test('#2724 with nobody chosen the row offers the add button, which says the sentence instead of opening a picker', () => {
  const doc = docOf();
  let said = 0;
  let bubbled = 0;
  const row = renderReactionRow(doc, {
    postId: 'p1', chips: CHIPS, me: null, enabled: true, nameOf: (k) => k,
    onToggle: () => {}, onNobody: () => { said++; },
  });
  doc.body.appendChild(row);
  row.addEventListener('click', () => { bubbled++; });
  const add = row.querySelector('.cv-reaction-add');
  assert.ok(add, 'the add button is drawn with nobody chosen');
  assert.equal(add.textContent, '☺+', 'the same text as the real button');
  assert.equal(add.title, 'Add a reaction', 'the same title');
  assert.equal(add.getAttribute('aria-label'), 'Add a reaction', 'the same aria-label');
  assert.equal(row.querySelector('.cv-reaction-picker'), null, 'no picker is drawn');
  add.click();
  assert.equal(said, 1, 'the click calls onNobody');
  assert.equal(bubbled, 0, 'and stops propagation to the row');
});

test('#2724 renderReactionRow without onNobody and without me still draws no add button', () => {
  const doc = docOf();
  const row = renderReactionRow(doc, {
    postId: 'p1', chips: CHIPS, me: null, enabled: true, nameOf: (k) => k, onToggle: () => {},
  });
  assert.equal(row.querySelector('.cv-reaction-add'), null, 'without onNobody nothing changes');
});

test('#2724 the commons passes the no-reactor sentence into every reaction row', () => {
  assert.match(viewSrc(), /onNobody: \(\) => attachNotice\(IDENTITY_REQUIRED\)/,
    'the row says the sentence when nobody is chosen');
});
