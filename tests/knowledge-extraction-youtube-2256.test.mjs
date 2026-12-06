/**
 * #2256 slice 2 — a shared YouTube video is read from its TRANSCRIPT, not its page. The page a plain fetch gets is the
 * title and a footer ("About Press Copyright …"), so every shared video became a run of junk claims (or, after slice 1,
 * a "too short to read" failure). The words of a video are in its captions.
 *
 * The captions come from yt-dlp, run as a subprocess with no shell, on a URL this module REBUILDS from a validated video
 * id, never the shared string. The research procedure's 2026-09-05 lesson is a row here: a caption track that is DECLARED
 * but comes back empty, or refused with a 429, is a source being WITHHELD, never "this video has no captions".
 *
 * The caption fixtures are synthetic, built in the exact shape of YouTube's English auto-captions as the room archived them
 * (rolling cues that repeat the previous line, word-timing tags inside): real captions carry real people's words.
 *
 * ROWS
 *   Y1  which links are videos: watch?v=, youtu.be/, /shorts/, /live/, m. and music. hosts, a playlist position (v= with
 *       list=); NOT a bare playlist, a channel, another host, or a malformed id
 *   Y2  captions become a transcript: no timing tags, every rolling repeat removed, every spoken line once and in order,
 *       grouped into timestamped blocks so a claim's span anchors to a moment in the video
 *   Y3  the fetcher: asks what tracks exist FIRST, then fetches one; prefers a human track, then the original-language
 *       auto track, then auto "en"; runs yt-dlp with --ignore-config and the rebuilt URL after "--"; returns the title and
 *       the transcript as text, long enough to be read
 *   Y4  a 429 on the captions is a REFUSAL, retryable by re-sharing, never "no captions"
 *   Y5  a track declared but empty is WITHHELD, never "no captions"
 *   Y6  no English track at all says exactly that
 *   Y7  routing: a video link goes to the transcript fetcher, every other link to the page fetcher, unchanged
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { youTubeVideoId, vttToTranscript, createYouTubeFetcher, withYouTube } from '../core/knowledge-extraction-youtube.mjs';

const ID = 'AbCdEfGhIj0';
const CANON = `https://www.youtube.com/watch?v=${ID}`;

/** A WebVTT file in YouTube's auto-caption shape: each line is spoken in a long cue that also repeats the line before it, then
 *  held for 10 ms in a cue of its own. Word-timing tags sit inside the line being spoken. */
function rollingVtt(lines, { start = 5.6, step = 2.5 } = {}) {
  const ts = (s) => { const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = (s % 60).toFixed(3).padStart(6, '0'); return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec}`; };
  const tagged = (line, at) => line.split(' ').map((w, k) => (k === 0 ? w : `<${ts(at + k * 0.2)}><c> ${w}</c>`)).join('');
  const out = ['WEBVTT', 'Kind: captions', 'Language: en', ''];
  let t = start;
  lines.forEach((line, i) => {
    out.push(`${ts(t)} --> ${ts(t + step - 0.01)} align:start position:0%`, i === 0 ? ' ' : lines[i - 1], tagged(line, t), '');
    out.push(`${ts(t + step - 0.01)} --> ${ts(t + step)} align:start position:0%`, line, ' ', '');
    t += step;
  });
  return out.join('\n');
}
const SPOKEN = Array.from({ length: 60 }, (_, i) => `this is spoken line ${i} about how a harness keeps state`);

/** A fake yt-dlp: answers -J with `info`, and on a caption request writes `vtt` where -o points (or fails as told). */
function fakeYtDlp({ info, vtt = rollingVtt(SPOKEN), captions = 'ok' } = {}) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args.includes('-J')) return { code: 0, stdout: JSON.stringify(info), stderr: '' };
    if (captions === '429') return { code: 1, stdout: '', stderr: "ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests" };
    const tmpl = args[args.indexOf('-o') + 1];
    const lang = args[args.indexOf('--sub-langs') + 1];
    const file = tmpl.replace('%(id)s', ID).replace('%(ext)s', `${lang}.vtt`);
    fs.writeFileSync(file, captions === 'empty' ? '' : vtt);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}
const INFO = (over = {}) => ({ id: ID, title: 'A talk about harnesses', duration: 600, subtitles: {}, automatic_captions: { en: [{ ext: 'vtt' }], 'en-orig': [{ ext: 'vtt' }], fr: [{ ext: 'vtt' }] }, ...over });

test('#2256 Y1 which links are videos, and which are not', () => {
  for (const u of [`https://www.youtube.com/watch?v=${ID}`, `https://youtube.com/watch?v=${ID}&t=42s`, `https://youtu.be/${ID}?si=xyz`,
    `https://m.youtube.com/watch?v=${ID}`, `https://music.youtube.com/watch?v=${ID}`, `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/live/${ID}`, `https://www.youtube.com/watch?v=${ID}&list=PLabc`]) assert.equal(youTubeVideoId(u), ID, u);
  for (const u of ['https://www.youtube.com/playlist?list=PLabc', 'https://www.youtube.com/@somechannel', 'https://example.test/watch?v=AbCdEfGhIj0',
    'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/watch?v=AbCdEfGhIj0;rm', 'https://youtube.com.evil.test/watch?v=AbCdEfGhIj0',
    'not a url', `http://www.youtube.com/watch?v=${ID}`]) assert.equal(youTubeVideoId(u), null, u);
});

test('#2256 Y2 captions become a transcript: no tags, no rolling repeats, every line once and in order, in timestamped blocks', () => {
  const lines = vttToTranscript(rollingVtt(SPOKEN));
  const text = lines.join('\n');
  assert.doesNotMatch(text, /<\/?c>|<\d\d:\d\d/, 'no timing tags');
  for (const l of lines) assert.match(l, /^\[\d+:\d\d(:\d\d)?\] \S/, `each block starts with its moment: ${l.slice(0, 40)}`);
  const spoken = lines.map((l) => l.replace(/^\[[\d:]+\] /, '')).join(' ');
  assert.equal(spoken, SPOKEN.join(' '), 'every spoken line exactly once, in order');
  assert.ok(lines.length > 1 && lines.length < SPOKEN.length, `grouped into blocks (${lines.length} for ${SPOKEN.length} lines)`);
  assert.equal(lines[0].slice(0, 7), '[00:05]', 'the first block is stamped with the first line\'s start');
  for (const l of lines) assert.ok(l.length <= 400 + 60, `a block stays near the size bound: ${l.length}`);  // YouTube marks a change of speaker as "&gt;&gt;" in the caption text (seen in the room's archived captions)
  const entities = vttToTranscript(rollingVtt(['&gt;&gt; so what do you think', 'it is &lt;not&gt; that simple &amp; here is why']));
  assert.equal(entities.join(' ').replace(/\[[\d:]+\] /g, ''), '>> so what do you think it is <not> that simple & here is why', 'HTML entities are decoded, once');
});

test('#2256 Y3 the fetcher asks what tracks exist, fetches the best English one, and returns title + transcript as readable text', async () => {
  const { run, calls } = fakeYtDlp({ info: INFO() });
  const r = await createYouTubeFetcher({ run })(`https://youtu.be/${ID}?si=whatever`);
  assert.equal(calls.length, 2, 'two calls: the track list, then one track');
  assert.ok(calls[0].includes('-J'), 'the first call asks what exists');
  for (const a of calls) {
    assert.ok(a.includes('--ignore-config'), 'a user config never changes what runs');
    assert.equal(a[a.length - 1], CANON, 'the URL is rebuilt from the id, never the shared string');
    assert.equal(a[a.length - 2], '--', 'and comes after "--", so it can never be read as an option');
  }
  assert.equal(calls[1][calls[1].indexOf('--sub-langs') + 1], 'en-orig', 'with no human track, the original-language auto track');
  assert.ok(calls[1].includes('--write-auto-subs'));
  assert.match(r.text, /^A talk about harnesses\n\[00:05\] this is spoken line 0/);
  assert.equal(r.encodingFormat, 'text/plain');
  assert.ok(r.text.replace(/\s+/g, ' ').length >= 700, 'a real transcript clears the 700-character floor a page needs to be read (#2256 slice 1)');

  const human = fakeYtDlp({ info: INFO({ subtitles: { 'en-GB': [{ ext: 'vtt' }] } }) });
  await createYouTubeFetcher({ run: human.run })(CANON);
  assert.equal(human.calls[1][human.calls[1].indexOf('--sub-langs') + 1], 'en-GB', 'a human track wins');
  assert.ok(human.calls[1].includes('--write-subs') && !human.calls[1].includes('--write-auto-subs'));

  const plain = fakeYtDlp({ info: INFO({ automatic_captions: { en: [{ ext: 'vtt' }] } }) });
  await createYouTubeFetcher({ run: plain.run })(CANON);
  assert.equal(plain.calls[1][plain.calls[1].indexOf('--sub-langs') + 1], 'en');
});

test('#2256 Y4 a 429 on the captions is a refusal to retry later, never "no captions"', async () => {
  const { run } = fakeYtDlp({ info: INFO(), captions: '429' });
  await assert.rejects(createYouTubeFetcher({ run })(CANON), (e) => /refused/.test(e.message) && /429/.test(e.message) && /re-run/.test(e.message) && !/no English captions/.test(e.message));
});

test('#2256 Y5 a declared track that comes back empty is withheld, never "no captions"', async () => {
  const { run } = fakeYtDlp({ info: INFO(), captions: 'empty' });
  await assert.rejects(createYouTubeFetcher({ run })(CANON), (e) => /withheld/.test(e.message) && /declared/.test(e.message) && !/no English captions/.test(e.message));
});

test('#2256 Y6 a video with no English track says exactly that', async () => {
  const { run, calls } = fakeYtDlp({ info: INFO({ automatic_captions: { fr: [{ ext: 'vtt' }] } }) });
  await assert.rejects(createYouTubeFetcher({ run })(CANON), /no English captions/);
  assert.equal(calls.length, 1, 'nothing is fetched when nothing English is declared');
});

test('#2256 Y7 routing: a video link reads its transcript, every other link its page, unchanged', async () => {
  const seen = [];
  const page = async (u) => { seen.push(['page', u]); return { text: 'page', encodingFormat: 'text/html' }; };
  const yt = async (u) => { seen.push(['yt', u]); return { text: 'transcript', encodingFormat: 'text/plain' }; };
  const f = withYouTube(page, yt);
  assert.equal((await f(`https://youtu.be/${ID}`)).text, 'transcript');
  assert.equal((await f('https://example.test/a')).text, 'page');
  assert.equal((await f('https://www.youtube.com/playlist?list=PLabc')).text, 'page', 'a bare playlist is not a video (slice 3)');
  assert.deepEqual(seen.map((s) => s[0]), ['yt', 'page', 'page']);
});
