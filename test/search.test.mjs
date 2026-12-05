import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize, stem, Bm25Index, scoreVectors, topK, scoreStats, rrf, linkNeighbors, parseDateFilter,
  normalizeFilters, matchesFilters, fuseRankings, encodeVectors, decodeVectors,
} from '../src/search.js';
import { normalizeVec } from '../src/indexing.js';

test('tokenize keeps identifiers and adds their parts', () => {
  const t = tokenize('BP_DoorActor uses UE5.4 and getHTTPResponse()');
  for (const w of ['bp_dooractor', 'bp', 'door', 'actor', 'ue5.4', 'gethttpresponse', 'get', 'http', 'response']) assert.ok(t.includes(w), w);
  assert.deepEqual(tokenize('Café Résumé'), ['cafe', 'resume']);
  assert.deepEqual(tokenize('東京都'), ['東京', '京都']);
});

test('stem folds simple plurals and verb forms', () => {
  assert.equal(stem('meetings'), 'meeting');
  assert.equal(stem('stories'), 'story');
  assert.equal(stem('processed'), 'process');
  assert.equal(stem('boxes'), 'box');
  assert.equal(stem('status'), 'status');
  assert.equal(stem('analysis'), 'analysis');
});

test('Bm25Index ranks exact rare terms first', () => {
  const docs = [
    'The project kickoff meeting covered timelines and budget.',
    'Notes on the BP_DoorActor blueprint: bIsLocked controls access.',
    'Meeting notes: weekly sync, budget review, project timelines.',
    'A recipe for sourdough bread with a long fermentation.',
  ];
  const ix = new Bm25Index(docs);
  const s = ix.score('BP_DoorActor locked');
  assert.equal(topK(s, 1, { positiveOnly: true })[0], 1);
  const m = ix.score('meetings budget');
  assert.deepEqual(topK(m, 2, { positiveOnly: true }).sort(), [0, 2]);
  assert.equal(ix.score('nonexistentword').every((x) => x === 0), true);
  assert.ok(ix.queryWeight('sourdough') > ix.queryWeight('the'));
  const mask = new Uint8Array([1, 0, 1, 1]);
  assert.equal(ix.score('BP_DoorActor', mask)[1], 0, 'masked docs are not scored');
});

test('scoreVectors and topK', () => {
  const vecs = [normalizeVec([1, 0]), normalizeVec([0, 1]), normalizeVec([1, 1])];
  const s = scoreVectors(normalizeVec([1, 0.1]), vecs);
  assert.deepEqual(topK(s, 2), [0, 2]);
  const masked = scoreVectors(normalizeVec([1, 0]), vecs, new Uint8Array([0, 1, 1]));
  assert.equal(masked[0], -Infinity);
  assert.deepEqual(topK(masked, 5), [2, 1]);
  // topK matches a full sort on random data
  const rand = rng(99);
  const r = Float32Array.from({ length: 1000 }, () => rand());
  const full = [...r.keys()].sort((a, b) => r[b] - r[a]).slice(0, 20);
  assert.deepEqual(topK(r, 20), full);
  assert.deepEqual(topK(new Float32Array([0, 0, 1]), 5, { positiveOnly: true }), [2]);
});

test('scoreStats is robust to a few outliers', () => {
  const s = scoreStats(Float32Array.from([0.1, 0.11, 0.09, 0.1, 0.12, 0.9, -Infinity]));
  assert.ok(Math.abs(s.median - 0.1) < 0.011);
  assert.equal(s.n, 6);
  assert.ok(s.z(0.9) > 10);
});

test('rrf fuses rankings', () => {
  const f = rrf([[1, 2, 3], [3, 1]]);
  const order = [...f.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  assert.deepEqual(order, [1, 3, 2]);
  const w = rrf([[1], [2]], { weights: [1, 0] });
  assert.ok(w.get(1) > w.get(2));
});

test('linkNeighbors follows links both ways', () => {
  const links = { 'a.md': { 'b.md': 1 }, 'c.md': { 'a.md': 2 }, 'd.md': { 'e.md': 1 } };
  assert.deepEqual([...linkNeighbors(['a.md'], links)].sort(), ['b.md', 'c.md']);
  assert.deepEqual([...linkNeighbors(['zzz'], links)], []);
});

test('date filters', () => {
  const now = Date.parse('2026-06-15T12:00:00Z');
  assert.equal(parseDateFilter('7d', now), now - 7 * 86400000);
  assert.equal(parseDateFilter('2 weeks ago', now), now - 14 * 86400000);
  assert.equal(parseDateFilter('2026-01-01', now), Date.parse('2026-01-01'));
  assert.equal(parseDateFilter('garbage', now), null);
  assert.equal(parseDateFilter('', now), null);
});

test('normalizeFilters and matchesFilters', () => {
  assert.equal(normalizeFilters({}), null);
  assert.equal(normalizeFilters(null), null);
  const now = Date.parse('2026-06-15');
  const f = normalizeFilters({ folder: '/Projects/', tag: '#client', after: '30d', property: { status: 'active' } }, now);
  const base = { path: 'Projects/Acme.md', kind: 'note', mtime: now - 86400000, tags: ['client/acme'], frontmatter: { status: 'Active' } };
  assert.ok(matchesFilters(base, f), 'nested tag, case-insensitive property');
  assert.ok(!matchesFilters({ ...base, path: 'Archive/Acme.md' }, f));
  assert.ok(!matchesFilters({ ...base, tags: ['other'] }, f));
  assert.ok(!matchesFilters({ ...base, mtime: now - 60 * 86400000 }, f));
  assert.ok(!matchesFilters({ ...base, frontmatter: { status: 'done' } }, f));
  const p = normalizeFilters({ property: { due: '*' }, kind: 'note' });
  assert.ok(matchesFilters({ path: 'x.md', kind: 'note', frontmatter: { due: '2026-01-01' } }, p));
  assert.ok(!matchesFilters({ path: 'x.md', kind: 'note', frontmatter: {} }, p));
  assert.ok(!matchesFilters({ path: 'x.pdf', kind: 'pdf', frontmatter: { due: 1 } }, p));
  const d = normalizeFilters({ after: '2026-01-01', dateProperty: 'date' });
  assert.ok(matchesFilters({ path: 'j.md', mtime: 0, frontmatter: { date: '2026-03-01' } }, d));
  assert.ok(!matchesFilters({ path: 'j.md', mtime: Date.now(), frontmatter: {} }, d));
  const link = normalizeFilters({ property: { project: 'Apollo' } });
  assert.ok(matchesFilters({ path: 'a.md', frontmatter: { project: '[[Apollo]]' } }, link), 'links in properties match their name');
});

test('fuseRankings: keyword hits join vector hits', () => {
  // 40 chunks: chunk 5 is the semantic best, chunk 30 the only exact keyword match.
  const vec = Float32Array.from({ length: 40 }, (_, i) => (i === 5 ? 0.8 : i === 6 ? 0.75 : 0.3 + (i % 3) * 0.01));
  const kw = new Float32Array(40); kw[30] = 7.5;
  const { ids } = fuseRankings({ vec, kw, relevance: 'balanced', limit: 5 });
  assert.ok(ids.includes(5) && ids.includes(30), JSON.stringify(ids));
  const vOnly = fuseRankings({ vec, kw, relevance: 'balanced', limit: 5, kwWeight: 0 }).ids;
  assert.ok(!vOnly.includes(30));
});

test('fuseRankings: link boost lifts linked files', () => {
  const vec = Float32Array.from([0.9, 0.5, 0.5, 0.5]);
  const paths = ['a.md', 'b.md', 'c.md', 'd.md'];
  const plain = fuseRankings({ vec, kw: null, limit: 4 }).ids;
  const boosted = fuseRankings({ vec, kw: null, limit: 4, pathOf: (i) => paths[i], linkGraph: { 'a.md': { 'd.md': 1 } }, linkBoost: 1 }).ids;
  assert.ok(boosted.indexOf(3) < plain.indexOf(3), `${plain} → ${boosted}`);
});

/** Deterministic pseudo-random numbers, so tests don't flake. */
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

test('vector storage round trip (f32 exact, int8 close)', () => {
  const rand = rng(1234);
  const vecs = Array.from({ length: 50 }, () => normalizeVec(Array.from({ length: 64 }, () => rand() - 0.5)));
  const f = decodeVectors(encodeVectors(vecs, 64, 'f32', 42));
  assert.equal(f.token, 42);
  assert.equal(f.quant, 'f32');
  assert.deepEqual([...f.rows[7]], [...vecs[7]]);
  const q = decodeVectors(encodeVectors(vecs, 64, 'int8', 7));
  assert.equal(q.rows.length, 50);
  for (let r = 0; r < 50; r++) {
    let d = 0; for (let i = 0; i < 64; i++) d += q.rows[r][i] * vecs[r][i];
    assert.ok(d > 0.999, `row ${r} cosine ${d}`);
  }
  // ranking is essentially preserved (near-ties may swap)
  const query = vecs[3];
  const exact = topK(scoreVectors(query, vecs), 5);
  const quant = topK(scoreVectors(query, q.rows), 5);
  assert.equal(quant[0], exact[0]);
  assert.ok(quant.filter((i) => exact.includes(i)).length >= 4);
  assert.throws(() => decodeVectors(new ArrayBuffer(4)), /truncated/);
  assert.throws(() => decodeVectors(new ArrayBuffer(64)), /unknown format/);
});

test('parseInlineFilters pulls filters out of a message', async () => {
  const { parseInlineFilters } = await import('../src/search.js');
  const r = parseInlineFilters('pricing decisions folder:"Work/Clients" tag:#acme after:30d kind:pdfs');
  assert.equal(r.query, 'pricing decisions');
  assert.deepEqual(r.filters, { folder: 'Work/Clients', tag: ['#acme'], after: '30d', kind: 'pdf' });
  assert.deepEqual(parseInlineFilters('just a question'), { query: 'just a question', filters: null });
  // Things that only look like filters stay in the text.
  assert.equal(parseInlineFilters('meet after:lunch at 3').query, 'meet after:lunch at 3');
  assert.equal(parseInlineFilters('url https://x.com/a:b').filters, null);
});

test('Bm25Index: incremental updates score like a fresh build', async () => {
  const rand = rng(7);
  const words = 'red green blue cyan magenta yellow black white gray orange purple brown'.split(' ');
  const text = () => Array.from({ length: 30 }, () => words[Math.floor(rand() * words.length)]).join(' ');
  let docs = Array.from({ length: 3000 }, (_, i) => ({ id: i, text: text() }));
  const ix = new Bm25Index();
  await ix.sync(docs, (d) => d.text, { yieldFn: () => Promise.resolve(), slice: 500 });
  // Remove 1500 documents (forces a compaction), change 10, add 5.
  docs = docs.filter((d) => d.id % 2 === 0);
  for (let i = 0; i < 10; i++) docs[i * 7] = { id: `c${i}`, text: text() };
  for (let i = 0; i < 5; i++) docs.push({ id: `n${i}`, text: 'ultraviolet ' + text() });
  await ix.sync(docs, (d) => d.text);
  assert.equal(ix.dead < 1000, true, 'compacted');
  const fresh = new Bm25Index(docs.map((d) => d.text));
  for (const q of ['red blue', 'ultraviolet', 'magenta black gray', 'nothing']) {
    const a = ix.score(q); const b = fresh.score(q);
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-4, `${q} @${i}: ${a[i]} vs ${b[i]}`);
  }
  assert.equal(ix.n, docs.length);
});

test('Bm25Index.sync stops early when stale', async () => {
  const docs = Array.from({ length: 50 }, (_, i) => ({ id: i, text: 'word ' + i }));
  const ix = new Bm25Index();
  let calls = 0;
  const ok = await ix.sync(docs, (d) => d.text, { yieldFn: async () => { calls++; }, slice: 10, isStale: () => calls >= 2 });
  assert.equal(ok, false);
  assert.ok(ix.n >= 20 && ix.n < 50);
  assert.equal(await ix.sync(docs, (d) => d.text), true, 'a later sync finishes from there');
  assert.equal(ix.n, 50);
});
