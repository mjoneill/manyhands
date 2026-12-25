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
import { helperEnv } from './helper-env.mjs';
import { RERUN_HOW } from './extract-command.mjs';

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
export function defaultRun({ bin = 'yt-dlp', timeoutMs = 120_000 } = {}) {
  return (args) => new Promise((resolve) => {
    // #2648 — only what yt-dlp needs to run: PATH, HOME and a temp folder. The model key stays in the parent.
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: helperEnv() }, (err, stdout, stderr) => {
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
        throw new Error(`youtube: captions refused (HTTP 429, too many requests) for ${canon}. An English track is declared, so this is a refusal, not an absence: later, ${RERUN_HOW}`);
      }
      const file = fs.readdirSync(dir).find((f) => f.endsWith('.vtt'));
      const vtt = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
      const blocks = vttToTranscript(vtt);
      if (!blocks.length) {
        throw new Error(`youtube: captions withheld for ${canon}: an English track (${track.lang}) is declared but its content came back empty`
          + `${got.code ? ` (yt-dlp exit ${got.code}: ${got.stderr.trim().slice(0, 160)})` : ''}. That is not an absence: later, ${RERUN_HOW}`);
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

// ── #2186 — a PLAYLIST is read as its videos ─────────────────────────────────────────────────────────────────────────────
// A page fetch of a playlist fails (YouTube's response headers are ~18 KB, over Node's 16 KB parser limit) and holds no
// lecture anyway. yt-dlp lists the playlist's ids without fetching the page through Node; each video is read by the
// single-video reader above, and the videos are joined as the GitHub and course readers join pages: a title line, then each
// video under a header naming its watch URL, a form feed before every video after the first (so a claim cites a video
// NUMBER), the added lines reported as `synthetic` so no claim can anchor on them.

const PLAYLIST_ID = /^[A-Za-z0-9_-]{2,64}$/;

/** The playlist id a shared /playlist?list= link names, or null. A watch link that also names a list is one video. */
export function youTubePlaylistId(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || !VIDEO_HOSTS.has(u.hostname) || u.pathname.replace(/\/$/, '') !== '/playlist') return null;
  const id = u.searchParams.get('list');
  return id && PLAYLIST_ID.test(id) ? id : null;
}

/** Why a video had nothing to read, in a few words, from the single-video reader's error. */
const missingReason = (msg) => (/no English captions declared/.test(msg) ? 'no English captions declared'
  : /withheld/.test(msg) ? 'captions withheld' : /could not read the video's details/.test(msg) ? 'details unreadable'
    : String(msg).replace(/^youtube:\s*/, '').slice(0, 80));

/**
 * A fetcher for playlist links: { text, encodingFormat, synthetic }. `readVideo` is the single-video reader. Stops at a
 * video boundary at `maxVideos` or `maxChars` (transcript characters), and the title says which. A video with no
 * transcript is named as missing; a 429 on any video refuses the whole share (`/extract re-run` later), never "missing".
 */
export function createYouTubePlaylistFetcher({ bin = 'yt-dlp', run = defaultRun({ bin }), readVideo, maxVideos = 30, maxChars = 1_000_000, pauseMs = 1000 } = {}) {
  if (typeof readVideo !== 'function') throw new Error('createYouTubePlaylistFetcher needs readVideo, the single-video reader');
  return async function fetchPlaylist(url) {
    const list = youTubePlaylistId(url);
    if (!list) throw new Error(`youtube: not a playlist link: ${url}`);
    const canon = `https://www.youtube.com/playlist?list=${list}`;
    const got = await run(['--ignore-config', '--no-update', '--no-warnings', '--flat-playlist', '-J', '--', canon]);
    let info;
    try { info = JSON.parse(got.stdout); } catch { throw new Error(`youtube: could not list the playlist ${canon} (yt-dlp exit ${got.code}: ${got.stderr.trim().slice(0, 200)})`); }
    const ids = (Array.isArray(info?.entries) ? info.entries : []).map((e) => e?.id).filter((id) => typeof id === 'string' && VIDEO_ID.test(id));
    if (!ids.length) throw new Error(`youtube: the playlist ${canon} lists no videos that can be read`);
    const name = typeof info.title === 'string' && info.title.trim() ? info.title.trim() : canon;

    const videos = []; const missing = []; let chars = 0; let stop = null;
    const take = ids.slice(0, maxVideos);
    for (let k = 0; k < take.length; k++) {
      const watchUrl = `https://www.youtube.com/watch?v=${take[k]}`;
      if (k && pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
      let one;
      try { one = await readVideo(watchUrl); } catch (e) {
        const msg = String(e?.message ?? e);
        if (/HTTP 429|too many requests/i.test(msg)) {
          throw new Error(`youtube: the playlist ${canon} was refused part way, at video ${k + 1} of ${ids.length}: ${msg} This is a refusal, not an absence: later, ${RERUN_HOW}`);
        }
        missing.push(`${take[k]} (${missingReason(msg)})`); continue;
      }
      const [first, ...rest] = String(one.text).split('\n');
      const body = rest.join('\n');
      if (chars + body.length > maxChars) { stop = `stopped at ${videos.length} of ${ids.length} videos: character cap ${maxChars}`; break; }
      chars += body.length;
      videos.push({ header: `# ${first?.trim() || watchUrl} (${watchUrl})`, body });
    }
    if (!stop && ids.length > take.length) stop = `stopped at ${take.length} of ${ids.length} videos: video cap ${maxVideos}`;
    if (!videos.length) {
      throw new Error(`youtube: no video of the playlist ${canon} could be read${missing.length ? ` (missing: ${missing.join(', ')})` : ''}${stop ? ` (${stop})` : ''}`);
    }
    const notes = [];
    if (missing.length) notes.push(`${missing.length} missing: ${missing.join(', ')}`);
    if (stop) notes.push(stop);
    const title = `${name}: ${videos.length} video${videos.length === 1 ? '' : 's'} of the playlist${notes.length ? ` (${notes.join('; ')})` : ''}`;
    const lines = [title]; const synthetic = [0];
    videos.forEach((v, k) => { lines.push(''); synthetic.push(lines.length); lines.push(`${k ? '\f' : ''}${v.header}`, ''); lines.push(...v.body.split('\n')); });
    return { text: lines.join('\n'), encodingFormat: 'text/plain', synthetic };
  };
}

/** Route a link: a playlist goes to `playlist`, everything else to `page`, unchanged. */
export function withYouTubePlaylist(page, playlist) {
  return async (url) => (youTubePlaylistId(url) ? playlist(url) : page(url));
}
