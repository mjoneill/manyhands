/**
 * #1854 slice 1 — a FILE the owner names goes through the same extraction job a shared link does (#1810).
 *
 * The file is converted ON THIS MACHINE (AGENTS rule: course and private files never go to online converters), the
 * converted text is kept on disk (pointer + hash, like a fetched page), and the job is the same checkpointed LangGraph
 * run, so publishing, the anchor check and the ledger are unchanged. The text goes to the cloud model like a fetched
 * page does (the owner's ruling for course material, decision 20ec81a8).
 *
 * Three things are new:
 *   - the job id comes from the ORIGINAL file's bytes, so a renamed copy is the same job and is never paid for twice;
 *     (#1866: plus its conversion and the version of what the model is told, so a changed prompt is a new job);
 *   - the Source's url is `urn:sha256:<original>`: it names the file that was asked about, not the converted text;
 *   - each published claim is cited by PAGE. pdftotext ends every page with a form feed, and blocks are lines, so a
 *     block's page is one more than the form feeds before its text. (Publishing the page into the graph is a later
 *     slice; today it is in the summary, computable from the kept text by anyone.)
 *
 * Slice 1 converts PDF only. Every other format is refused before any model call, naming what is supported.
 * #2296 slice 2: Markdown and plain text (.md, .txt) are read as UTF-8, with no converter, so an attached file a sharer asks
 * about goes through this same job.
 *
 * #1854 slice 3: a Word file (.docx) converts on this machine, no network. A .docx has no pages of its own (pagination belongs
 * to whatever renders it), so its text is kept free of form feeds: nothing downstream may count pages in it. One paragraph is
 * one line, so a block is a paragraph and no rejoin is needed.
 *
 * #1961: slice 3 used `textutil`, which cited a claim only as "block N". The .docx's own XML is read instead, so each heading
 * is kept as a "#" line, and a claim is cited by SECTION: its heading path and paragraph ("Evaluation › Method ¶2").
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { helperEnv } from './helper-env.mjs';
import { ingestSource } from './knowledge-extraction.mjs';
import { pageOfBlock, sectionOfBlock, addressOf } from './knowledge-blocks.mjs';
import { linkPublished, linkSummary } from './knowledge-linking-supply.mjs';
import { pdfImagePages, unreadOrNothing } from './knowledge-unread-images.mjs';

const ENTITY = 'https://scrumboard.local/entity/';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * #1854 slice 2: pdftotext breaks lines where the page did, mid-sentence, and a block is a LINE. A model quoting a whole
 * sentence then crosses a block and fails the anchor check (the first live run: 14 of 17 first-pass spans needed a
 * repair). Rejoin a wrapped line onto the next unless it ends a sentence, is much shorter than a typical line (a heading
 * or a paragraph's last line), or the next line is blank or starts a new page (a form feed). A trailing hyphen or dash
 * joins with no space. Page breaks are never crossed, so pageOfBlock is unchanged.
 */
export function rejoinWrapped(text) {
  const lines = String(text).split(/\r?\n/);
  const lens = lines.map((l) => l.trim().length).filter((n) => n > 0).sort((a, b) => a - b);
  const typical = lens.length ? lens[Math.floor(lens.length / 2)] : 0;
  const ends = (l) => /[.!?:;]["'”’)\]]?\s*$/.test(l);
  const out = [];
  for (const line of lines) {
    const prev = out.length ? out[out.length - 1] : null;
    const joinable = prev !== null && prev.trim() && line.trim() && !line.startsWith('\f')
      && !ends(prev) && prev.trim().length >= 0.6 * typical;
    if (!joinable) { out.push(line); continue; }
    out[out.length - 1] = /[-\u2010\u2013\u2014]$/.test(prev.trimEnd()) ? prev.trimEnd() + line.trimStart() : `${prev.trimEnd()} ${line.trimStart()}`;
  }
  return out.join('\n');
}

/** What a format's conversion IS, versioned: a change to it is a new job for the same bytes (the text the model sees changed). */
export const CONVERSION = Object.freeze({ '.pdf': 'pdftotext+rejoin@2', '.docx': 'docx-xml+headings@1', '.md': 'utf8@1', '.txt': 'utf8@1' });   // #1961: was textutil-txt@1
const LEGACY_CONVERSION = 'pdftotext@1';   // slice 1's raw lines: its jobs keep their original ids

/** #2256: a converter now reads bytes from the network, and a malformed or hostile file can make it spin: every run is bounded and killed. */
export const CONVERT_TIMEOUT_MS = 60_000;
const BOUNDED = Object.freeze({ timeout: CONVERT_TIMEOUT_MS, killSignal: 'SIGKILL' });

const CONVERTERS = Object.freeze({
  '.pdf': { from: 'application/pdf', converter: CONVERSION['.pdf'], paged: true, empty: ' (a scanned PDF needs OCR, which this machine does not have yet)',
    // #2648 — pdftotext gets only PATH, HOME and a temp folder; the extractor's model key is never passed on.
    run: (file, exec) => rejoinWrapped(exec('pdftotext', ['-enc', 'UTF-8', file, '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...BOUNDED, env: helperEnv() })) },
  '.docx': { from: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', converter: CONVERSION['.docx'], paged: false, empty: '',
    run: (file, exec) => docxText(readDocxParts(file, exec)) },
  // #2296 slice 2 — Markdown and plain text are already text: read as UTF-8 here, no converter and no program run. A NUL byte
  // means it is not text (a binary renamed .txt), and it is refused before anything is sent anywhere.
  '.md': { from: 'text/markdown', converter: CONVERSION['.md'], paged: false, empty: '', run: (file) => utf8Text(file) },
  '.txt': { from: 'text/plain', converter: CONVERSION['.txt'], paged: false, empty: '', run: (file) => utf8Text(file) },
});

function utf8Text(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (text.includes('\u0000')) throw new Error(`${path.basename(file)} is not text (it holds a NUL byte); nothing was sent anywhere`);
  return text.replace(/\f/g, ' ');   // not a paged format: no form feed may reach the page counter
}

/**
 * #1961 — a .docx is a zip; its text is word/document.xml and its heading styles are named in word/styles.xml. Both are read on
 * this machine with `unzip -p` (nothing is sent anywhere). textutil could not be used: its .docx reader drops heading styles.
 */
function readDocxParts(file, exec) {
  // #2648 — unzip only needs PATH, HOME and a temp folder; the extractor's model key is never passed on.
  const part = (name) => String(exec('unzip', ['-p', file, name], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...BOUNDED, env: helperEnv() }));
  let stylesXml = '';
  try { stylesXml = part('word/styles.xml'); } catch { /* a .docx may carry no styles part: then nothing is a heading */ }
  return { documentXml: part('word/document.xml'), stylesXml };
}

const XML_ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,
  (_, hex, dec, name) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : XML_ENTITY[name.toLowerCase()]));

/** Heading level by style id: a style NAMED "heading N" (Word's own, whatever its id), else one with an outline level. */
function headingStyles(stylesXml) {
  const levels = new Map();
  for (const m of String(stylesXml).matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const name = /<w:name w:val="([^"]*)"/.exec(m[2])?.[1] ?? '';
    const byName = /^heading (\d)$/i.exec(name.trim());
    const outline = /<w:outlineLvl w:val="(\d)"/.exec(m[2]);
    if (byName) levels.set(m[1], Number(byName[1]));
    else if (outline) levels.set(m[1], Number(outline[1]) + 1);
  }
  return levels;
}

/**
 * #1961 — a .docx's text, one paragraph per line (a block IS a paragraph, as before), with each heading written as "#" × its
 * level and a space. A body paragraph that starts with "#" gets a backslash, so it is never read back as a heading. A Word file
 * has no pages of its own, so no form feed is ever written.
 */
export function docxText({ documentXml, stylesXml = '' }) {
  const levels = headingStyles(stylesXml);
  const lines = [];
  for (const m of String(documentXml).matchAll(/<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)) {
    const inner = m[1] ?? '';
    const style = /<w:pStyle w:val="([^"]+)"/.exec(inner)?.[1];
    const ownOutline = /<w:pPr>[\s\S]*?<w:outlineLvl w:val="(\d)"[\s\S]*?<\/w:pPr>/.exec(inner);
    const level = (style && levels.get(style)) || (ownOutline ? Number(ownOutline[1]) + 1 : 0);
    let text = '';
    for (const t of inner.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>/g)) {
      text += t[1] != null ? decodeXml(t[1]) : t[0].startsWith('<w:tab') ? '\t' : ' ';
    }
    text = text.replace(/[\r\n\f\v]+/g, ' ');
    if (level >= 1 && level <= 9 && text.trim()) lines.push(`${'#'.repeat(level)} ${text.trim()}`);
    else lines.push(text.startsWith('#') ? `\\${text}` : text);
  }
  return lines.join('\n');   // no trailing newline: it would be one more (empty) block
}

/** Convert a local file to text on this machine. Throws, naming the supported extensions, for anything else. */
export function convertFile(file, { exec = execFileSync } = {}) {
  const ext = path.extname(file).toLowerCase();
  const c = CONVERTERS[ext];
  if (!c) throw new Error(`no local converter for ${ext || 'a file without an extension'} yet (supported: ${Object.keys(CONVERTERS).join(', ')}); nothing was sent anywhere`);
  let text;
  try { text = c.run(file, exec); } catch (e) {
    // execFileSync reports a time limit as code ETIMEDOUT, or as the kill signal: either way, say the limit, not a crash
    if (e?.code === 'ETIMEDOUT' || e?.signal === BOUNDED.killSignal) throw new Error(`${path.basename(file)} could not be converted in ${CONVERT_TIMEOUT_MS / 1000} s (${c.converter} was stopped); nothing was sent anywhere`);
    throw e;
  }
  if (typeof text !== 'string' || !text.trim()) throw new Error(`${c.converter} produced no text from ${path.basename(file)}${c.empty}; nothing was sent anywhere`);
  return { text, from: c.from, converter: c.converter, paged: c.paged };
}

/** The real path of a command on PATH, or null. The sandbox names binaries by real path, so a Homebrew symlink is resolved. */
function resolveBin(cmd) {
  for (const dir of String(process.env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const p = path.join(dir, cmd);
    try { if (fs.statSync(p).isFile()) return fs.realpathSync(p); } catch { /* not here */ }
  }
  return null;
}
const sbQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * #2256 (review 7d4cf454): the macOS sandbox profile a linked PDF is converted in. A PDF from a link is untrusted bytes fed to
 * a native parser; if one exploits it, this is what the code can do. Deny everything, then allow only:
 *   - running the named binaries (by real path), and no other program;
 *   - reading the system and its libraries, but NOT the home folders, mounted volumes or the temp areas where other runs'
 *     files live, except `inputDir` itself (the parser's output goes to the model and the graph, so a readable secret
 *     could leave through it);
 *   - writing only to stdout, stderr and /dev/null. No network at all, loopback included.
 * Measured on this machine: pdftotext converts under it; cat of a home file, curl to 127.0.0.1 and touch in $HOME are denied.
 */
export function pdfSandboxProfile({ inputDir, binaries }) {
  if (!inputDir || !Array.isArray(binaries) || !binaries.length) throw new Error('pdfSandboxProfile needs inputDir and binaries');
  return [
    '(version 1)', '(deny default)',
    `(allow process-exec ${binaries.map((b) => `(literal ${sbQuote(b)})`).join(' ')})`,
    '(allow file-read-metadata)', '(allow sysctl-read)',
    '(allow file-read*)',
    '(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/private/var/folders") (subpath "/private/tmp"))',
    `(allow file-read* (subpath ${sbQuote(inputDir)}))`,
    '(allow file-write-data (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))',
  ].join('\n');
}

/**
 * #2256: the bytes of a PDF fetched from a shared link, converted here by the same path as a named file (pdftotext +
 * rejoin), so a remote PDF keeps its page breaks and is cited by page. pdftotext runs INSIDE pdfSandboxProfile, under
 * convertFile's time limit. With no sandbox available it FAILS CLOSED: a linked PDF is never parsed unsandboxed.
 * The bytes go to a temp file that is always removed.
 */
export function pdfBytesToText(bytes, opts = {}) {
  return inPdfSandbox(bytes, opts, (file, sandboxed) => convertFile(file, { exec: sandboxed }).text);
}

/**
 * #2486: a linked PDF's text AND the images it holds, which the text cannot carry (a screenshot has no text layer).
 * Both run in the same sandbox. `unreadImages` is present only when at least one image is there.
 * If the COUNT fails, the text still stands: a counter that exists to make the run honest must not make the read fail.
 * The failure is recorded as `{ count: null, uncounted: <reason> }`, never as zero: a silent zero is the exact
 * failure #2486 exists to stop (review 91e79f55).
 */
const reasonOf = (e) => String(e?.message || e || 'unknown error').split('\n')[0].slice(0, 200);

export function pdfBytesRead(bytes, opts = {}) {
  return inPdfSandbox(bytes, opts, (file, sandboxed) => {
    const text = convertFile(file, { exec: sandboxed }).text;
    let list;
    try { list = sandboxed('pdfimages', ['-list', file], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...BOUNDED }); }
    catch (e) { return { text, unreadImages: { count: null, uncounted: reasonOf(e) } }; }
    const unreadImages = unreadOrNothing(pdfImagePages(list));
    return unreadImages ? { text, unreadImages } : { text };
  });
}

function inPdfSandbox(bytes, { exec = execFileSync, tmpRoot = os.tmpdir(), sandboxBin = '/usr/bin/sandbox-exec' } = {}, work) {
  if (!fs.existsSync(sandboxBin)) throw new Error(`a PDF from a link is not converted without a sandbox (${sandboxBin} is not here); nothing was sent anywhere`);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'kx-pdf-')));
  try {
    const file = path.join(dir, 'source.pdf');
    fs.writeFileSync(file, bytes);
    const sandboxed = (cmd, args, o) => {
      const bin = resolveBin(cmd) ?? cmd;
      // #2648 — both PDF tools (pdftotext and pdfimages) get only PATH, HOME and a temp folder in their environment.
      return exec(sandboxBin, ['-p', pdfSandboxProfile({ inputDir: dir, binaries: [bin] }), bin, ...args], { ...o, env: helperEnv() });
    };
    return work(file, sandboxed);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// #1894 — pageOfBlock is stated once, in core/knowledge-blocks.mjs (no imports), and re-exported here for its earlier callers
export { pageOfBlock };

/** The job id for a file: from its BYTES, never its path. */
export function fileJobId(file, conversion = CONVERSION[path.extname(file).toLowerCase()] ?? LEGACY_CONVERSION) {
  const base = `job-file-${sha256(fs.readFileSync(file))}`;
  return conversion === LEGACY_CONVERSION ? base : `${base}.${conversion.replace(/[^A-Za-z0-9]+/g, '-')}`;
}

/**
 * Run one named file through the extractor. `askedIn` is the post that asked for it (the Source's wasDerivedFrom).
 * A file whose job already has an outcome is not run again: the summary says so and nothing is paid.
 */
// nothing ticks a file: a failed run resumes from its checkpoint only when the same bytes are run again
const RETRY_HOW = 'run the same file again to resume';

// #2296 slice 2 review: an attached file is asked for by someone who cannot run a script, so the caller may say how THEY try
// again (`retryHow`), cap the converted text (`maxTextBytes`: a 3 MB page is the link limit, and a PDF must not get around it),
// name a re-run of a FAILED job (`jobSuffix` ".rN", as a link's re-run is named), and give the DISPLAY label for the
// reports (`labelName`: a cleaned attachment name, #2296 slice 3) — the label is never a path, a job id or a model input.
export async function extractFile({ file, extractor, sourcesDir, modelKey, prompt, askedIn, exec, report = null, link = null, now = () => new Date().toISOString(),
  retryHow = RETRY_HOW, maxTextBytes = null, jobSuffix = '', labelName = null }) {
  for (const [k, v] of Object.entries({ file, extractor, sourcesDir, modelKey, askedIn })) if (!v) throw new Error(`extractFile needs ${k}`);
  if (typeof prompt !== 'string') throw new Error('extractFile needs the prompt text');
  const converted = convertFile(file, exec ? { exec } : {});   // refuses an unsupported format BEFORE any state read or model call
  if (Number.isFinite(maxTextBytes) && Buffer.byteLength(converted.text) > maxTextBytes) {
    throw new Error(`${path.basename(file)} is too long to read: its text is ${Math.ceil(Buffer.byteLength(converted.text) / 1e6)} MB, and the limit is ${maxTextBytes / 1e6} MB; nothing was sent anywhere`);
  }
  const original = sha256(fs.readFileSync(file));
  // #1866: the job is the file's bytes, its conversion AND what the model is told. A changed prompt or registry is a new
  // extraction (and a new paid run); the same one is the same job and is never paid for twice.
  if (typeof extractor.promptVersion !== 'function') throw new Error('extractFile needs an extractor with promptVersion(prompt): the job id names the prompt it ran');
  const jobId = `${fileJobId(file)}.p${String(extractor.promptVersion(prompt)).replace(/[^A-Za-z0-9]+/g, '').slice(0, 12)}${/^(\.r\d+)?$/.test(jobSuffix) ? jobSuffix : ''}`;
  const known = await extractor.state({ jobId });
  if (known.outcome) return { file: path.basename(file), jobId, runId: known.runId, skipped: `known: ${known.outcome}` };
  // #1862's announcer: a start, then a finish or a failure. A report never fails the run: its errors are only counted.
  let reportErrors = 0;
  const tell = async (e) => {
    if (typeof report !== 'function') return;
    try { const r = await report(e); if (r && r.ok === false) reportErrors += 1; } catch { reportErrors += 1; }
  };
  // #2296 slice 3 — the reports name the file by its own cleaned name when the caller gave one (`labelName`), else by
  // the file's path basename as before. Still appends the original bytes' hash; the name never becomes a path or a key.
  const label = `${typeof labelName === 'string' && labelName ? labelName : path.basename(file)} (urn:sha256:${original})`;
  const finish = async (r, blocks) => {
    // a paged format's claims name their page; a .docx has none of its own, so its claims carry only their block
    // #1961: a .docx claim names its SECTION (heading path and paragraph) when the kept text has headings
    const published = converted.paged ? r.published.map((p) => ({ ...p, page: pageOfBlock(blocks, p.block) }))
      : r.published.map((p) => { const section = addressOf(sectionOfBlock(blocks, p.block)); return section ? { ...p, section } : { ...p }; });
    // #1852: a file's run is linked to our cards as a link's run is, before its finish report. Linking never fails the run.
    const links = await linkPublished(link, r);
    await tell({ kind: 'finish', url: label, result: { ...r, published }, ...(links ? { links } : {}) });
    return { file: path.basename(file), jobId, runId: r.runId, outcome: r.outcome, converter: converted.converter, from: converted.from,
      original: `sha256:${original}`, published, rejected: r.rejected.length, ...(links ? { links: linkSummary(links) } : {}), ...(typeof report === 'function' ? { reportErrors } : {}) };
  };
  // A job that DIED mid-run has a checkpoint with a next node. The id comes from the bytes, so nothing else would ever
  // pick it up: resume it from the checkpoint (the model is not asked again).
  if (Array.isArray(known.next) && known.next.length) {
    await tell({ kind: 'start', url: label, modelKey, jobId, resumed: true });
    let r;
    try { r = await extractor.resume({ jobId }); } catch (e) { await tell({ kind: 'fail', url: label, reason: `resume: ${e?.message ?? e}`, retry: true, retryHow }); throw e; }
    return finish(r, ingestSource({ text: converted.text }).blocks);
  }

  fs.mkdirSync(sourcesDir, { recursive: true });
  const kept = path.join(sourcesDir, `${sha256(converted.text)}.txt`);
  if (!fs.existsSync(kept)) fs.writeFileSync(kept, converted.text);
  const source = ingestSource({ text: converted.text, url: `urn:sha256:${original}`, contentUrl: `file://${path.resolve(kept)}`,
    encodingFormat: 'text/plain', retrievedAt: now(), wasDerivedFrom: `${ENTITY}${askedIn}` });
  await tell({ kind: 'start', url: label, modelKey, jobId });
  let r;
  try { r = await extractor.run({ source, modelKey, prompt, jobId }); } catch (e) {
    // the checkpoint survives a death mid-run: running the same file again resumes it (above)
    await tell({ kind: 'fail', url: label, reason: `run: ${e?.message ?? e}`, retry: true, retryHow });
    throw e;
  }
  return { ...(await finish(r, source.blocks)), contentUrl: source.contentUrl };
}
