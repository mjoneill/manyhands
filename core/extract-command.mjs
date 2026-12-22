/**
 * #2374 — what a person TYPES to ask the extractor for a read, in one place. The intake reads a link only when a post
 * starts with EXTRACT_COMMAND (or a sharer reacts 📚), so every message that tells someone how to get a link read builds
 * its words here, from the same constant the intake matches: the advice cannot drift from what actually works.
 * No imports, so the fetchers (youtube, github, course, blocks) can use it without a cycle through the intake.
 */
export const EXTRACT_COMMAND = '/extract';
/** After a failure or a refusal: what to post for one fresh attempt. */
export const RERUN_HOW = `post \`${EXTRACT_COMMAND} re-run <the link>\``;
/** For a link that was never read (a skipped window): what to post to have it read. */
export const EXTRACT_HOW = `post \`${EXTRACT_COMMAND} <the link>\``;

/** #2374 slice 2 — the flags a command may carry, the teaching audience, and the one visual-items list. */
export const EXTRACT_FLAG_NAMES = Object.freeze(['--teach', '--visual', '--graph', '--open']);
export const DEFAULT_TEACHING_AUDIENCE = "the board's owner";
export const VISUAL_ITEMS = Object.freeze(['diagrams', 'timelines', 'concept maps']);
/** The list as one readable phrase; every user-facing mention of the visuals comes from VISUAL_ITEMS. */
export const VISUAL_ITEMS_TEXT = VISUAL_ITEMS.length < 2 ? String(VISUAL_ITEMS[0] ?? '')
  : `${VISUAL_ITEMS.slice(0, -1).join(', ')} and ${VISUAL_ITEMS.at(-1)}`;
/** The configured audience as a single safe line; blank or non-string falls back to the neutral default. */
export function teachingAudienceText(value = DEFAULT_TEACHING_AUDIENCE) {
  const trimmed = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return trimmed || DEFAULT_TEACHING_AUDIENCE;
}
/** One message, used for every refused command: unknown/conflicting flags and --open all point at the real forms. */
export function validForms(teachingAudience = DEFAULT_TEACHING_AUDIENCE) {
  const who = teachingAudienceText(teachingAudience);
  return [
    'Valid forms:',
    `- \`${EXTRACT_COMMAND} <url>\` or \`${EXTRACT_COMMAND} --teach <url>\` — extract and create a Planned research card asking for concept-first teaching for ${who} (default teach)`,
    `- \`${EXTRACT_COMMAND} --visual <url>\` or \`${EXTRACT_COMMAND} --teach --visual <url>\` — teach plus ${VISUAL_ITEMS_TEXT}`,
    `- \`${EXTRACT_COMMAND} --graph <url>\` — extract only, no card (graph only, as asked)`,
    `- \`${EXTRACT_COMMAND} re-run <url>\` — retry a failed or partial extraction; flags may go before or after the link`,
  ].join('\n');
}
export const VALID_FORMS = validForms();

const stripEnd = (tok) => String(tok).replace(/[.,;:!?]+$/, '');
const URL_RE = /https?:\/\/[^\s<>()[\]"']+/g;
const linksIn = (text) => {
  const out = [];
  for (const m of String(text ?? '').matchAll(URL_RE)) {
    const url = m[0].replace(/[.,;:!?]+$/, '');
    if (url.length > 'https://'.length && !out.includes(url)) out.push(url);
  }
  return out;
};
/** Em/en dash before a letter at the start of an option token means the double hyphen the flag really uses. Never
 * rewrites a URL or prose: only an option-shaped token starting at that dash is normalised for matching. */
const normalizeOptionToken = (tok) => {
  const c = stripEnd(tok);
  if (!/^(?:--?|[\u2013\u2014])(?=[A-Za-z])/.test(c)) return null;
  return c.replace(/^[\u2013\u2014](?=[A-Za-z])/, '--').toLowerCase();
};
const UNKNOWN_MAX = 40;
const safeUnknownOption = (tok) => {
  let raw = String(tok ?? '').replace(/^[\u2013\u2014](?=[A-Za-z])/, '--');
  const unsafe = raw.search(/[`＠@#<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  if (unsafe !== -1) raw = raw.slice(0, unsafe);
  let out = '';
  for (const ch of raw) {
    if (out.length + ch.length > UNKNOWN_MAX) break;
    out += ch;
  }
  return out;
};
/**
 * Parse the flags of an `/extract` post, wherever they sit (before the link, after it, on a re-run). Returns null for a
 * post that is not the command at all. The result is pure: nothing here touches the network or the board.
 * `command` is the NORMALISED parsed command only: `/extract`, optional `re-run`, supported options and the extracted
 * link(s), never trailing prose, mentions or unknown values. Unknown options shown in `reason` are cleaned and capped.
 *   { ok:true, mode:'teach'|'visual'|'graph', visuals, flags, rerun, command }
 *   { ok:false, kind:'open'|'unknown'|'conflict', reason, forms, command, ... }
 */
export function parseExtractCommand(body, { forms = VALID_FORMS, links = null } = {}) {
  const raw = String(body ?? '');
  if (!/^\s*\/extract(?=\s|$)/i.test(raw)) return null;
  const tokens = raw.trim().split(/\s+/).slice(1);
  const extracted = Array.isArray(links) ? links.filter((u) => typeof u === 'string' && u) : linksIn(raw);
  const linkSet = new Set(extracted);
  const flags = new Set(); const unknown = [];
  const commandTokens = [EXTRACT_COMMAND];
  const seenFlags = new Set(); const seenLinks = new Set();
  let rerun = false;
  for (const tok of tokens) {
    const flag = normalizeOptionToken(tok);
    if (flag) {
      if (EXTRACT_FLAG_NAMES.includes(flag)) {
        flags.add(flag);
        if (!seenFlags.has(flag)) { commandTokens.push(flag); seenFlags.add(flag); }
      } else {
        unknown.push(safeUnknownOption(tok));
      }
      continue;
    }
    if (/^(?:re-?run)$/i.test(stripEnd(tok))) {
      rerun = true;
      if (!commandTokens.includes('re-run')) commandTokens.push('re-run');
      continue;
    }
    for (const url of linksIn(tok)) {
      if (!linkSet.has(url) || seenLinks.has(url)) continue;
      commandTokens.push(url); seenLinks.add(url);
    }
  }
  const base = { flags: [...flags], unknown, rerun, forms, command: commandTokens.join(' ') };
  if (flags.has('--open')) {
    return { ok: false, kind: 'open', ...base, reason: '`--open` is not available yet; nothing was fetched or run.' };
  }
  if (unknown.length) {
    const shown = unknown[0];
    const more = unknown.length > 1 ? ' (and others)' : '';
    return { ok: false, kind: 'unknown', ...base, reason: `unknown flag${unknown.length === 1 ? '' : 's'}${shown ? `: \`${shown}\`` : ''}${more}; nothing was fetched or run.` };
  }
  const wantsTeach = flags.has('--teach'); const wantsVisual = flags.has('--visual'); const wantsGraph = flags.has('--graph');
  if (wantsGraph && (wantsTeach || wantsVisual)) {
    return { ok: false, kind: 'conflict', ...base, reason: '`--graph` cannot be combined with `--teach` or `--visual`; nothing was fetched or run.' };
  }
  const mode = wantsGraph ? 'graph' : wantsVisual ? 'visual' : 'teach';
  return { ok: true, ...base, mode, visuals: mode === 'visual' };
}
