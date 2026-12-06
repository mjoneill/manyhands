/**
 * #2256 slice 2 — a shared YouTube video is read from its TRANSCRIPT. A plain fetch of a video page gets its title and a
 * footer ("About Press Copyright …"): the words of a video are in its captions, so this module fetches those.
 *
 * yt-dlp does the fetching, as a subprocess with NO shell, on a URL rebuilt from a validated 11-character video id, after
 * "--" so it can never be read as an option, and with --ignore-config so a user's config never changes what runs.
 *
 * It asks what caption tracks EXIST before it asks for one (the research procedure, 2026-09-05): a track that is declared
 * but comes back empty, or is refused with a 429, is a source being WITHHELD, and is said so. "No English captions" is said
 * only when no English track is declared at all.
 *
 * Pure except createYouTubeFetcher's default runner, which spawns yt-dlp. No dependencies beyond Node.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const VIDEO_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** The video id a shared link names, or null when it is not one video (a bare playlist, a channel, another host). */
export function youTubeVideoId(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  let id = null;
  if (u.hostname === 'youtu.be') id = u.pathname.split('/')[1] ?? null;
  else if (VIDEO_HOSTS.has(u.hostname)) {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else { const m = u.pathname.match(/^\/(shorts|live|embed)\/([^/]+)/); if (m) id = m[2]; }
  }
  return id && VIDEO_ID.test(id) ? id : null;
}

const CUE_TIME = /^(\d+):(\d\d):(\d\d)\.\d+\s+-->/;
const stamp = (secs) => {
  const h = Math.floor(secs / 3600); const m = Math.floor((secs % 3600) / 60); const s = secs % 60;
  const mm = String(m).padStart(2, '0'); const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

/**
 * WebVTT captions → transcript blocks, each "[mm:ss] words…" (or "[h:mm:ss]"). Timing tags are stripped; YouTube's
 * auto-captions repeat each line in the next cue, so a line equal to the last one kept is dropped. Consecutive lines are
 * joined into blocks of about `maxBlockChars`, each stamped with the moment its first line was spoken, so a claim's span
 * anchors to a place in the video.
 */
export function vttToTranscript(vtt, { maxBlockChars = 400 } = {}) {
  const spoken = [];   // [{ at, text }] in order, each line once
  let at = null; let last = null;
  for (const raw of String(vtt).split(/\r?\n/)) {
    const t = raw.match(CUE_TIME);
    if (t) { at = Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]); continue; }
    if (at === null) continue;   // the header: WEBVTT, Kind, Language
    // tags first, THEN entities: a decoded "<" is the speaker's text, not a tag. &amp; last, so "&amp;gt;" stays "&gt;".
    const text = raw.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (!text || text === last) continue;
    spoken.push({ at, text }); last = text;
  }
  const blocks = []; let cur = null;
  for (const s of spoken) {
    if (cur && cur.text.length + 1 + s.text.length > maxBlockChars) { blocks.push(cur); cur = null; }
    cur = cur ? { at: cur.at, text: `${cur.text} ${s.text}` } : { ...s };
  }
  if (cur) blocks.push(cur);
  return blocks.map((b) => `[${stamp(b.at)}] ${b.text}`);
}

/** Run yt-dlp with these args: no shell, a time limit, output bounded. Resolves { code, stdout, stderr }; never rejects. */
function defaultRun({ bin = 'yt-dlp', timeoutMs = 120_000 } = {}) {
  return (args) => new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') + (err && typeof err.code !== 'number' ? ` ${err.message}` : '') });
    });
  });
}

/** The English track to fetch: a human one first, then the original-language auto track, then auto "en". */
function pickTrack(info) {
  const human = Object.keys(info?.subtitles ?? {}).filter((k) => k === 'en' || k.startsWith('en-')).sort();
  if (human.length) return { lang: human.includes('en') ? 'en' : human[0], auto: false };
  const auto = info?.automatic_captions ?? {};
  if (auto['en-orig']) return { lang: 'en-orig', auto: true };
  if (auto.en) return { lang: 'en', auto: true };
  return null;
}

/**
 * A fetcher for video links: { text, encodingFormat } where text is the video's title, then its transcript blocks.
 * Throws with the reason when there is nothing to read, saying which of "refused", "withheld" or "none declared" it is.
 */
export function createYouTubeFetcher({ bin = 'yt-dlp', run = defaultRun({ bin }), tmpRoot = os.tmpdir() } = {}) {
  return async function fetchTranscript(url) {
    const id = youTubeVideoId(url);
    if (!id) throw new Error(`youtube: not a single-video link: ${url}`);
    const canon = `https://www.youtube.com/watch?v=${id}`;
    const base = ['--ignore-config', '--no-update', '--no-warnings'];

    const meta = await run([...base, '-J', '--skip-download', '--', canon]);
    let info;
    try { info = JSON.parse(meta.stdout); } catch { throw new Error(`youtube: could not read the video's details (yt-dlp exit ${meta.code}: ${meta.stderr.trim().slice(0, 200)})`); }
    const track = pickTrack(info);
    if (!track) throw new Error(`youtube: no English captions declared for ${canon}, so there is no transcript to read`);

    const dir = fs.mkdtempSync(path.join(tmpRoot, 'kx-yt-'));
    try {
      const got = await run([...base, '--skip-download', track.auto ? '--write-auto-subs' : '--write-subs', '--sub-langs', track.lang,
        '--sub-format', 'vtt', '-o', path.join(dir, '%(id)s.%(ext)s'), '--', canon]);
      if (/HTTP Error 429/.test(got.stderr)) {
        throw new Error(`youtube: captions refused (HTTP 429, too many requests) for ${canon}. An English track is declared, so this is a refusal, not an absence: post the link again later with "re-run"`);
      }
      const file = fs.readdirSync(dir).find((f) => f.endsWith('.vtt'));
      const vtt = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
      const blocks = vttToTranscript(vtt);
      if (!blocks.length) {
        throw new Error(`youtube: captions withheld for ${canon}: an English track (${track.lang}) is declared but its content came back empty`
          + `${got.code ? ` (yt-dlp exit ${got.code}: ${got.stderr.trim().slice(0, 160)})` : ''}. That is not an absence: post the link again later with "re-run"`);
      }
      const title = typeof info.title === 'string' && info.title.trim() ? info.title.trim() : canon;
      return { text: [title, ...blocks].join('\n'), encodingFormat: 'text/plain' };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

/** Route a link: a single video goes to `youtube`, everything else to `page`, unchanged. */
export function withYouTube(page, youtube) {
  return async (url) => (youTubeVideoId(url) ? youtube(url) : page(url));
}
