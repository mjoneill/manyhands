/**
 * #2186 — a shared YouTube PLAYLIST is read as its videos. A plain page fetch of a playlist fails (its response headers
 * are ~18 KB, over Node's 16 KB parser limit: "Parse Error: Header overflow"), and the page holds no lecture anyway. So
 * yt-dlp lists the playlist's video ids (`--flat-playlist -J`, no page fetch), and each video is read through the
 * single-video transcript reader (#2256 slice 2), joined in slice 3's format: a title line, then each video under a
 * header naming its watch URL, a form feed before every video after the first, so a claim cites a video number; the added
 * lines come back as `synthetic`.
 *
 * ROWS
 *   Y1  youTubePlaylistId: a /playlist?list= link on a YouTube host → the id; a watch link that ALSO names a list is a
 *       single video (null here); youtu.be, another host, http, a bad id → null
 *   Y2  a 3-video playlist → one source: 3 headers in playlist order, each transcript verbatim, form feeds between
 *   Y3  a video with no transcript is listed as missing, with its reason, and the rest are read
 *   Y4  a 429 on any video refuses the whole share as "refused, re-run later", never as "no captions"
 *   Y5  the video and character caps stop at a video boundary, and the title says which
 *   Y6  yt-dlp is asked with a URL rebuilt from the validated id, after "--", config ignored; unusable output says so;
 *       entries whose id is not a video id are skipped
 *   Y7  CONTROL: only a playlist link goes to the playlist reader; a watch link (with or without a list) and other links
 *       go on as before
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { youTubePlaylistId, createYouTubePlaylistFetcher, withYouTubePlaylist } from '../core/knowledge-extraction-youtube.mjs';

const LIST = 'PLabcdefghij_KLMNOP-123';
const PL = `https://www.youtube.com/playlist?list=${LIST}`;
const VIDS = [['aaaaaaaaaaa', 'Lecture 1: Agents'], ['bbbbbbbbbbb', 'Lecture 2: Tools'], ['ccccccccccc', 'Lecture 3: Memory']];
const watch = (id) => `https://www.youtube.com/watch?v=${id}`;
const TRANSCRIPT = {
  aaaaaaaaaaa: ['[00:00] Welcome to the course on agents.', '[00:07] An agent is a model that acts.'],
  bbbbbbbbbbb: ['[00:00] Tools let a model act on the world.'],
  ccccccccccc: ['[00:00] Memory keeps what an agent learned.', '[01:02:03] That is all for today.'],
};
function fakes({ listing = { title: 'CS000 Agents', entries: VIDS.map(([id, title]) => ({ id, title })) }, fail = {} } = {}) {
  const calls = []; const read = [];
  const run = async (args) => { calls.push(args); return { code: 0, stdout: JSON.stringify(listing), stderr: '' }; };
  const readVideo = async (url) => {
    read.push(url); const id = new URL(url).searchParams.get('v');
    if (fail[id]) throw new Error(fail[id]);
    return { text: [VIDS.find((v) => v[0] === id)[1], ...TRANSCRIPT[id]].join('\n'), encodingFormat: 'text/plain' };
  };
  return { calls, read, run, readVideo };
}
const make = (f, opts = {}) => createYouTubePlaylistFetcher({ run: f.run, readVideo: f.readVideo, pauseMs: 0, ...opts });

test('#2186 Y1 youTubePlaylistId: a playlist link, and nothing else', () => {
  for (const u of [PL, `https://youtube.com/playlist?list=${LIST}`, `https://m.youtube.com/playlist?list=${LIST}&si=x`]) assert.equal(youTubePlaylistId(u), LIST, u);
  for (const u of [`https://www.youtube.com/watch?v=aaaaaaaaaaa&list=${LIST}`, `https://youtu.be/aaaaaaaaaaa?list=${LIST}`,
    `https://example.test/playlist?list=${LIST}`, `http://www.youtube.com/playlist?list=${LIST}`, 'https://www.youtube.com/playlist?list=bad id!',
    'https://www.youtube.com/playlist', 'nope']) assert.equal(youTubePlaylistId(u), null, u);
});

test('#2186 Y2 a playlist is read as its videos, in order, one video number each', async () => {
  const f = fakes();
  const got = await make(f)(PL);
  assert.deepEqual(f.read, VIDS.map(([id]) => watch(id)));
  const lines = got.text.split('\n');
  assert.equal(lines[0], 'CS000 Agents: 3 videos of the playlist');
  assert.equal(got.text.split('\f').length, 3);
  const headers = got.synthetic.slice(1).map((i) => lines[i].replace('\f', ''));
  assert.deepEqual(headers, VIDS.map(([id, t]) => `# ${t} (${watch(id)})`));
  for (const t of Object.values(TRANSCRIPT)) for (const l of t) assert.ok(lines.includes(l), `verbatim: ${l}`);
  assert.equal(got.synthetic[0], 0);
});

test('#2186 Y3 a video without a transcript is named as missing, and the rest are read', async () => {
  const f = fakes({ fail: { bbbbbbbbbbb: 'youtube: no English captions declared for https://www.youtube.com/watch?v=bbbbbbbbbbb, so there is no transcript to read' } });
  const got = await make(f)(PL);
  const title = got.text.split('\n')[0];
  assert.match(title, /^CS000 Agents: 2 videos of the playlist \(1 missing: bbbbbbbbbbb \(no English captions declared\)\)$/);
  assert.ok(!got.text.includes('Tools let a model act'));
  assert.ok(got.text.includes('Memory keeps what an agent learned.'));
});

test('#2186 Y4 a 429 refuses the share as a refusal, never as missing captions', async () => {
  const f = fakes({ fail: { bbbbbbbbbbb: 'youtube: captions refused (HTTP 429, too many requests) for https://www.youtube.com/watch?v=bbbbbbbbbbb.' } });
  await assert.rejects(make(f)(PL), (e) => { assert.match(e.message, /refused \(HTTP 429/); assert.match(e.message, /re-run/); assert.doesNotMatch(e.message, /missing/); return true; });
});

test('#2186 Y5 the video and character caps stop at a video boundary, and the title says which', async () => {
  const byCount = await make(fakes(), { maxVideos: 2 })(PL);
  assert.match(byCount.text.split('\n')[0], /: 2 videos of the playlist \(stopped at 2 of 3 videos: video cap 2\)$/);
  const byChars = await make(fakes(), { maxChars: 100 })(PL);
  assert.match(byChars.text.split('\n')[0], /: 1 video of the playlist \(stopped at 1 of 3 videos: character cap 100\)$/);
  assert.ok(byChars.text.includes('An agent is a model that acts.') && !byChars.text.includes('Tools let a model act'));
});

test('#2186 Y6 yt-dlp is asked safely, and unusable output is named', async () => {
  const f = fakes({ listing: { title: 'T', entries: [{ id: 'aaaaaaaaaaa', title: 'Lecture 1: Agents' }, { id: '--exec=rm', title: 'evil' }, { id: 'short' }] } });
  const got = await make(f)(`https://youtube.com/playlist?list=${LIST}&si=tracking`);
  assert.deepEqual(f.calls[0], ['--ignore-config', '--no-update', '--no-warnings', '--flat-playlist', '-J', '--', PL]);
  assert.deepEqual(f.read, [watch('aaaaaaaaaaa')], 'entries that are not video ids are never read');
  assert.match(got.text.split('\n')[0], /^T: 1 video of the playlist/);
  const bad = createYouTubePlaylistFetcher({ run: async () => ({ code: 1, stdout: 'not json', stderr: 'ERROR: boom' }), readVideo: async () => assert.fail('no read'), pauseMs: 0 });
  await assert.rejects(bad(PL), /could not list the playlist .*yt-dlp exit 1: ERROR: boom/);
  const empty = createYouTubePlaylistFetcher({ run: async () => ({ code: 0, stdout: JSON.stringify({ title: 'T', entries: [] }), stderr: '' }), readVideo: async () => assert.fail('no read'), pauseMs: 0 });
  await assert.rejects(empty(PL), /no videos/);
});

test('#2186 Y7 CONTROL: only a playlist link is expanded', async () => {
  const f = withYouTubePlaylist(async (u) => ({ text: `INNER ${u}` }), async () => ({ text: 'PLAYLIST' }));
  assert.equal((await f(PL)).text, 'PLAYLIST');
  for (const u of [watch('aaaaaaaaaaa'), `${watch('aaaaaaaaaaa')}&list=${LIST}`, 'https://example.test/a']) assert.equal((await f(u)).text, `INNER ${u}`);
});
