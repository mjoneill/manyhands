// #1607 — the feed's LIVE read asks for commit numbers BY NAME, in blocks, instead of reading every receipt.
//
// Measured 2026-12-24 11:20–11:31Z on the live store: the live scan (`opBatch`, every operation record, `?c > N`) was 148
// calls and 347 s of 974 s of graph time, about 2.3 s each. Commit numbers are whole numbers in order, and a poll knows
// both ends (its cursor and the head it just read), so it can list them: `VALUES ?c { N+1 … }` matched in place of the
// range test (post 1e83c91d: about 3 ms against 2.3 s, the same rows in five ranges). Checked on the live store
// before building: all 428,550 stored commit numbers are xsd:integer in canonical form, and the one value held twice is
// the dataset marker's copy of the head.
//
// The ORACLE for "the same answer as before" is today's query: the stub store answers both shapes from one model, and a
// poller far enough behind is served by the old query on purpose, so the two paths are compared on the same data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postFeed, scopeOf, LIVE_BLOCK, FAR_BEHIND } from '../core/post-discovery.mjs';

const NS = 'urn:ex:';
const XSD_INT = 'http://www.w3.org/2001/XMLSchema#integer';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const SCHEMA = 'https://schema.org/';
const RS = 'https://scrumboard.local/ns#';
const ENTITY = 'https://scrumboard.local/entity/';
const PERSON = 'https://scrumboard.local/person/';
const REDACTED_TYPE = 'https://scrumboard.local/ns#RedactedPost';
const INC = '0000aaaa-0000-4000-8000-000000001607';
const SCOPE = scopeOf({});


/** An in-memory store that answers the feed's three query shapes the way the graph does. */
function store({ epoch = '3', inc = INC } = {}) {
  const s = { inc, epoch, head: 1000, ops: [], nodes: new Map(), postSeq: 0, rangeScans: 0, namedReads: 0, named: [], failNext: 0, gate: null, counts: 0, textCommits: new Set() };
  const op = (kind, iri) => { s.head += 1; s.ops.push({ op: `${NS}op/${kind}/${s.head}`, commit: s.head, kind, iri }); return s.head; };
  s.other = (n = 1) => { for (let i = 0; i < n; i++) op('card', null); };   // a non-post write: moves the head only
  s.post = ({ author = 'a', body = `post ${s.postSeq + 1}`, mentions = [], attachedTo = null, attachments = [] } = {}) => {
    const id = `p-${s.postSeq + 1}`; const iri = `${ENTITY}${id}`;
    s.postSeq += 1;
    s.nodes.set(iri, { type: `${SCHEMA}Comment`, text: body, author, created: `2026-12-24T00:00:${String(s.postSeq % 60).padStart(2, '0')}Z`, postSeq: s.postSeq, mentions, attachedTo, attachments });
    op('post', iri);
    return id;
  };
  s.redact = (id) => { const iri = `${ENTITY}${id}`; const n = s.nodes.get(iri); s.nodes.set(iri, { type: REDACTED_TYPE, postSeq: n.postSeq, mentions: [] }); op('redact', iri); };
  s.query = async (q) => {
    if (q.includes('SELECT ?e ?s ?i WHERE')) return { ok: true, rows: [{ e: { value: s.epoch }, s: { value: String(s.head) }, i: { value: s.inc } }] };
    const boot = /\?c <= (\d+)/.exec(q);
    if (boot) {
      const base = Number(boot[1]);
      const psOf = (o) => Number(s.nodes.get(o.iri).postSeq);
      const rows = s.ops.filter((o) => (o.kind === 'post' || o.kind === 'redact') && o.commit <= base).sort((a, b) => psOf(a) - psOf(b)).map((o) => {
        const n = s.nodes.get(o.iri); const ps = { value: String(n.postSeq), datatype: XSD_INT };
        return o.kind === 'redact' ? { op: { value: o.op }, c: { value: String(o.commit) }, q: { value: o.iri }, qs: ps } : { op: { value: o.op }, c: { value: String(o.commit) }, p: { value: o.iri }, ps };
      });
      return { ok: true, rows };
    }
    const attQuery = /attachmentOf/.exec(q) && /VALUES \?p \{ ([^}]*) \}/.exec(q);
    if (attQuery) {
      const rows = [];
      for (const iri of attQuery[1].trim().split(/\s+/).map((x) => x.slice(1, -1))) {
        const n = s.nodes.get(iri); if (!n || !Array.isArray(n.attachments)) continue;
        n.attachments.forEach((a, i) => rows.push({ p: { value: iri }, ai: { value: String(i) }, aid: { value: a.id }, an: { value: a.name }, am: { value: a.mime }, asz: { value: String(a.size) } }));
      }
      return { ok: true, rows };
    }
    const counted = /COUNT\(DISTINCT \?c\)/.test(q) && /VALUES \?c \{ ([0-9 ]+) \}/.exec(q);
    if (counted) {   // how many of the named commit numbers have a record stored under exactly that number
      s.counts += 1;
      const set = new Set(counted[1].trim().split(' ').map(Number));
      const found = new Set(s.ops.filter((o) => set.has(o.commit) && !s.textCommits.has(o.commit)).map((o) => o.commit));
      if (set.has(s.head) && !q.includes(`<${NS}outcome>`)) found.add(s.head);   // the dataset marker carries the head's number too, and has no outcome
      const n = found.size;
      return { ok: true, rows: [{ n: { value: String(n), datatype: XSD_INT } }] };
    }
    const range = /\?c > (\d+)/.exec(q);
    const named = /VALUES \?c \{ ([0-9 ]+) \}/.exec(q);
    if ((range || named) && q.includes('ORDER BY ?c')) {
      if (range) s.rangeScans += 1; else { s.namedReads += 1; }
      if (s.gate) await s.gate;
      if (s.failNext > 0) { s.failNext -= 1; return { ok: false, reason: 'timeout' }; }
      const limit = Number(/LIMIT (\d+)/.exec(q)[1]);
      let keep;
      if (range) { const after = Number(range[1]); keep = (o) => o.commit > after; }
      else { const set = new Set(named[1].trim().split(' ').map(Number)); s.named.push([Math.min(...set), Math.max(...set), set.size]); keep = (o) => set.has(o.commit) && !s.textCommits.has(o.commit); }
      const rows = s.ops.filter((o) => (o.kind === 'post' || o.kind === 'redact') && keep(o)).slice(0, limit).map((o) => {
        const ps = { value: String(s.nodes.get(o.iri).postSeq), datatype: XSD_INT };
        return o.kind === 'redact' ? { op: { value: o.op }, c: { value: String(o.commit) }, q: { value: o.iri }, qs: ps } : { op: { value: o.op }, c: { value: String(o.commit) }, p: { value: o.iri }, ps };
      });
      return { ok: true, rows };
    }
    const values = /VALUES \?p \{ ([^}]*) \}/.exec(q);
    if (values) {
      const rows = [];
      for (const iri of values[1].trim().split(/\s+/).map((x) => x.slice(1, -1))) {
        const n = s.nodes.get(iri); if (!n) continue;
        const row = (k, v, datatype) => rows.push({ p: { value: iri }, k: { value: k }, v: { value: v, ...(datatype ? { datatype } : {}) } });
        row(RDF_TYPE, n.type); row(`${RS}postSeq`, String(n.postSeq), XSD_INT);
        if (n.type !== REDACTED_TYPE) {
          row(`${SCHEMA}text`, n.text); row(`${SCHEMA}author`, `${PERSON}${n.author}`); row(`${SCHEMA}dateCreated`, n.created);
          for (const m of n.mentions) row(`${RS}mentionsName`, m);
          if (n.attachedTo) row(`${SCHEMA}about`, `${ENTITY}${n.attachedTo}`);
        }
      }
      return { ok: true, rows };
    }
    throw new Error(`unexpected query: ${q.slice(0, 120)}`);
  };
  return s;
}
const at = (s, commit, scope = SCOPE) => `gc1.${s.inc}.${s.epoch}.${commit}.${scope}`;
const poll = (feed, s, commit, { limit = 200, filters = {} } = {}) => feed(s, { after: at(s, commit, scopeOf(filters)), limit, filters });

/** Today's live read, on the same store: the old range query, unbounded above. Written from the code this replaces. */
async function oracle(s, commit, { limit = 200, filters = {} } = {}) {
  const ops = s.ops.filter((o) => (o.kind === 'post' || o.kind === 'redact') && o.commit > commit);
  const out = []; let stopped = false;
  for (const o of ops) {
    const n = s.nodes.get(o.iri); const red = n.type === REDACTED_TYPE;
    const id = o.iri.slice(ENTITY.length);
    const shape = red || o.kind === 'redact'
      ? { ...(o.kind === 'redact' ? { op: 'redact' } : {}), id, postSeq: n.postSeq, body: null, redacted: true, commitSeq: o.commit }
      : { id, body: n.text, author: n.author, createdAt: n.created, postSeq: n.postSeq, commitSeq: o.commit, mentions: n.mentions, ...(n.attachedTo ? { attachedTo: n.attachedTo } : {}), ...(n.attachments?.length ? { attachments: n.attachments } : {}) };
    const ok = o.kind === 'redact' || red
      || ((filters.mentions_me == null || n.mentions.some((m) => m.toLowerCase() === filters.mentions_me.toLowerCase()))
        && (filters.attachedTo == null || (n.attachedTo ?? 'null') === filters.attachedTo));
    if (!ok) continue;
    out.push(shape);
    if (out.length >= limit) { stopped = true; break; }
  }
  const delivered = out.length ? out.at(-1).commitSeq : commit;
  const next = limit > 0 && !stopped ? Math.max(delivered, s.head) : delivered;
  return { conversations: out, phase: 'live', nextAfterCommit: at(s, next, scopeOf(filters)) };
}

test('#1607 L1 a poll behind the head reads its commits by name and never runs the range scan', async () => {
  const s = store(); const c0 = s.head; s.post(); s.other(5); s.post(); s.other(2);
  const page = await poll(postFeed, s, c0);
  assert.equal(s.rangeScans, 0, 'no range scan');
  assert.equal(s.namedReads, 1);
  assert.deepEqual(s.named[0], [c0 + 1, s.head, s.head - c0], 'exactly the commits from the cursor to the head it read');
  assert.deepEqual(page, await oracle(s, c0));
});

test('#1607 L2 the same pages as today\'s query over random stores, cursors, filters and limits, redactions included', async () => {
  let seed = 1607; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  let redactions = 0;
  for (let round = 0; round < 25; round++) {
    const s = store(); const start = s.head; const ids = [];
    for (let step = 0; step < 40; step++) {
      const k = rnd(10);
      if (k < 4) ids.push(s.post({ author: ['a', 'b'][rnd(2)], mentions: rnd(3) ? [] : ['Indy'], attachedTo: rnd(3) ? null : `card-${rnd(2)}` }));
      else if (k < 8) s.other(1 + rnd(LIVE_BLOCK / 100));
      else if (ids.length && k === 8) { s.redact(ids[rnd(ids.length)]); redactions += 1; }
      const cursor = start + rnd(s.head - start + 1);
      const filters = [{}, { mentions_me: 'indy' }, { attachedTo: 'card-1' }][rnd(3)];
      const limit = [1, 2, 5, 200][rnd(4)];
      assert.deepEqual(await poll(postFeed, s, cursor, { limit, filters }), await oracle(s, cursor, { limit, filters }),
        `round ${round} step ${step}: cursor ${cursor}, head ${s.head}, limit ${limit}, filters ${JSON.stringify(filters)}`);
    }
  }
  assert.ok(redactions > 10, `the comparison covered redactions (${redactions})`);
});

test('#1607 L3 a gap longer than one block is read block by block, each block at most LIVE_BLOCK commits, with no commit missed or read twice', async () => {
  const s = store(); const c0 = s.head;
  for (let i = 0; i < 5; i++) { s.other(LIVE_BLOCK - 1); s.post(); }
  const page = await poll(postFeed, s, c0);
  assert.equal(s.rangeScans, 0);
  assert.ok(s.namedReads >= 5, `${s.namedReads} named reads`);
  for (const [lo, hi, n] of s.named) assert.ok(n <= LIVE_BLOCK && hi - lo + 1 === n, `block ${lo}..${hi} (${n})`);
  const covered = s.named.flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i));
  assert.equal(new Set(covered).size, covered.length, 'no commit read twice');
  assert.equal(Math.min(...covered), c0 + 1); assert.equal(Math.max(...covered), s.head);
  assert.deepEqual(page, await oracle(s, c0));
});

test('#1607 L4 a page that fills inside a block resumes from the last delivered commit, as today', async () => {
  const s = store(); const c0 = s.head;
  for (let i = 0; i < 7; i++) { s.post(); s.other(); }
  let cursor = c0; const seen = [];
  for (let i = 0; i < 10; i++) {
    const page = await poll(postFeed, s, cursor, { limit: 3 });
    assert.deepEqual(page, await oracle(s, cursor, { limit: 3 }));
    seen.push(...page.conversations.map((p) => p.id));
    const next = Number(page.nextAfterCommit.split('.')[3]);
    if (next === cursor) break; cursor = next;
  }
  assert.deepEqual(seen, ['p-1', 'p-2', 'p-3', 'p-4', 'p-5', 'p-6', 'p-7']);
});

test('#1607 L5 a poller further behind than FAR_BEHIND uses today\'s range query, unchanged', async () => {
  const s = store(); const c0 = s.head; s.post(); s.other(FAR_BEHIND + 10); s.post();
  const page = await poll(postFeed, s, c0);
  assert.equal(s.namedReads, 0, 'no named read');
  assert.ok(s.rangeScans >= 1);
  assert.deepEqual(page, await oracle(s, c0));
});

test('#1607 L6 a post committed after the head this poll read is not delivered by it, and comes on the next poll exactly once', async () => {
  const s = store(); const c0 = s.head; s.post(); s.other();
  let open; s.gate = new Promise((r) => { open = r; });
  const during = poll(postFeed, s, c0);
  await new Promise((r) => setTimeout(r, 10));
  const late = s.post({ body: 'AFTER-THE-MARKER' });
  open(); s.gate = null;
  const a = await during;
  assert.ok(!a.conversations.some((p) => p.id === late), 'not past the head this poll read');
  const b = await poll(postFeed, s, Number(a.nextAfterCommit.split('.')[3]));
  assert.equal(b.conversations.filter((p) => p.id === late).length, 1);
});

test('#1607 L7 a failed named read delivers nothing and moves no cursor', async () => {
  const s = store(); const c0 = s.head; s.post(); s.other();
  s.failNext = 1;
  await assert.rejects(poll(postFeed, s, c0), /GRAPH_DISCOVERY_UNAVAILABLE/);
  assert.deepEqual(await poll(postFeed, s, c0), await oracle(s, c0));
});

test('#1607 L8 CONTROL: the oracle and the stub agree with the shipped range query, so L2 compares real behaviour', async () => {
  const far = store(); const f0 = far.head; far.post(); far.other(FAR_BEHIND + 1); const fid = far.post({ mentions: ['Indy'] }); far.redact(fid);
  assert.deepEqual(await poll(postFeed, far, f0), await oracle(far, f0), 'the range query (the old path) matches the oracle');
  assert.deepEqual(await poll(postFeed, far, f0, { filters: { mentions_me: 'indy' }, limit: 1 }), await oracle(far, f0, { filters: { mentions_me: 'indy' }, limit: 1 }));
});

test('#1607 L9 a commit number stored in another form (here, as text) is a SHORT COUNT: the poll falls back to today\'s query, delivers the post, and says so in the log', async () => {
  const s = store(); const c0 = s.head; s.post(); s.other(); const id = s.post({ body: 'STORED-AS-TEXT' }); s.textCommits.add(s.head); s.other();
  const logged = []; const was = console.error; console.error = (...a) => logged.push(a.join(' '));
  let page;
  try { page = await poll(postFeed, s, c0); } finally { console.error = was; }
  assert.ok(page.conversations.some((p) => p.id === id), 'the post is not lost');
  assert.deepEqual(page, await oracle(s, c0));
  assert.ok(s.rangeScans >= 1, 'today\'s query read it');
  assert.ok(logged.some((l) => /#1607/.test(l) && /record/.test(l)), `the shortfall is logged: ${JSON.stringify(logged)}`);
});

test('#1607 L10 the count is taken over EVERY record in the block, not only posts: a block of ordinary card work is not a shortfall', async () => {
  const s = store(); const c0 = s.head; s.other(300); s.post(); s.other(300);
  const logged = []; const was = console.error; console.error = (...a) => logged.push(a.join(' '));
  try { assert.deepEqual(await poll(postFeed, s, c0), await oracle(s, c0)); } finally { console.error = was; }
  assert.equal(s.rangeScans, 0, 'no fallback');
  assert.ok(s.counts >= 1, 'the block was counted');
  assert.equal(logged.filter((l) => /#1607/.test(l)).length, 0);
});

test('#1607 L11 a block holding more than one batch of posts is read to its end, also when a filter skips most of them', async () => {
  const s = store(); const c0 = s.head;
  for (let i = 0; i < 450; i++) s.post({ attachedTo: i >= 445 ? 'card-1' : null });
  s.other();
  const filters = { attachedTo: 'card-1' };
  const page = await poll(postFeed, s, c0, { filters });
  assert.equal(page.conversations.length, 5, 'the five matching posts at the end of the block');
  assert.deepEqual(page, await oracle(s, c0, { filters }));
  let cursor = c0; const seen = [];
  for (let i = 0; i < 5; i++) {
    const p = await poll(postFeed, s, cursor);
    assert.deepEqual(p, await oracle(s, cursor));
    seen.push(...p.conversations.map((x) => x.id));
    const next = Number(p.nextAfterCommit.split('.')[3]); if (next === cursor) break; cursor = next;
  }
  assert.equal(new Set(seen).size, 450, 'every post once');
  assert.equal(s.rangeScans, 0);
});

test('#1607 L12 the head itself stored in another form is a SHORT COUNT too: the marker\'s copy of the head does not stand in for the missing record', async () => {
  const s = store(); const c0 = s.head; s.other(3); const id = s.post({ body: 'HEAD-AS-TEXT' }); s.textCommits.add(s.head);
  const page = await poll(postFeed, s, c0);
  assert.ok(page.conversations.some((p) => p.id === id), 'the post at the head is not lost');
  assert.deepEqual(page, await oracle(s, c0));
});

test('#2615 the commit feed carries a post\'s attachments and a redacted tombstone carries none', async () => {
  const s = store({ inc: '0000aaaa-0000-4000-8000-000000002615' }); const c0 = s.head;
  const files = [
    { id: 'att-1.md', name: 'notes.md', mime: 'text/markdown', size: 21186 },
    { id: 'att-2.pdf', name: 'second.pdf', mime: 'application/pdf', size: 2048 },
    { id: 'att-3.png', name: 'third.png', mime: 'image/png', size: 900 },
  ];
  const withFile = s.post({ body: '/extract', attachments: files, mentions: ['reader', 'writer'] });
  const plain = s.post({ body: 'no file' });
  const page = await poll(postFeed, s, c0);
  const got = page.conversations.find((p) => p.id === withFile);
  assert.deepEqual(got.attachments, files, 'live row: all files in order');
  assert.deepEqual(got.mentions, ['reader', 'writer'], 'mentions are not duplicated by files');
  assert.deepEqual(page, await oracle(s, c0));
  assert.equal(page.conversations.find((p) => p.id === plain).attachments, undefined, 'a post without a file has no attachments field');
  const boot = await postFeed(s, { after: 'start', limit: 50, filters: {} });
  const bootGot = boot.conversations.find((p) => p.id === withFile);
  assert.deepEqual(bootGot.attachments, files, 'bootstrap row: all files in order');
  assert.deepEqual(bootGot.mentions, ['reader', 'writer'], 'bootstrap mentions are not duplicated');
  s.redact(withFile);
  const after = await poll(postFeed, s, c0);
  const gone = after.conversations.filter((p) => p.id === withFile).at(-1);
  assert.equal(gone.redacted, true);
  assert.equal(gone.body, null);
  assert.equal(gone.attachments, undefined, 'redacted tombstone never carries a file name');
  assert.doesNotMatch(JSON.stringify(gone), /notes\.md/);
});
