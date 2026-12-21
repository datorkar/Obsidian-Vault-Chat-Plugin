import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VaultChatPlugin } from '../src/plugin.js';
import { IndexStore, SHARD_CHUNKS, decodeShard, encodeShard, invNorm, planShards, quantizeVec } from '../src/index-store.js';
import { scoreVectors, topK } from '../src/search.js';
import { f32ToB64, normalizeVec } from '../src/indexing.js';
import { fakeApp, hashEmbed } from './support/fake-app.mjs';
import { saveLegacyIndex } from './support/legacy-index.mjs';

globalThis.window ??= /** @type {any} */ (globalThis);
const DIR = 'plug';

/** Deterministic pseudo-random numbers, so tests don't flake. */
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

const entry = (text, chunks = 1, mtime = 1) => ({ mtime, kind: 'note', chunks: Array.from({ length: chunks }, (_, i) => ({ heading: 'h', text: `${text} ${i}`, vec: quantizeVec(hashEmbed(`${text} ${i}`)) })) });
const makeIndex = (n, chunks = 10) => ({ embedModel: 'e', imageDescs: {}, files: Object.fromEntries(Array.from({ length: n }, (_, i) => [`N${i}.md`, entry(`note ${i}`, chunks)])) });
const shardsOf = (app) => [...app.store.keys()].filter((k) => /\/s\d+-\d+\.bin$/.test(k)).sort();
const load = (app) => new IndexStore(app.vault.adapter, DIR).load();
const plain = (files) => Object.fromEntries(Object.entries(files).map(([p, f]) => [p, f.chunks.map((c) => [c.heading, c.text, [...c.vec]])]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));

test('8-bit vectors rank like exact ones', () => {
  const rand = rng(1234);
  const vecs = Array.from({ length: 200 }, () => normalizeVec(Array.from({ length: 66 }, () => rand() - 0.5)));
  const packed = vecs.map(quantizeVec);
  const inv = Float32Array.from(packed, invNorm);
  const a = scoreVectors(vecs[3], vecs);
  const b = scoreVectors(vecs[3], packed, null, inv);
  a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < 0.01, `${x} vs ${b[i]}`));
  scoreVectors(vecs[3], packed).forEach((x, i) => assert.ok(Math.abs(x - b[i]) < 1e-6, 'lengths are worked out when not given'));
  assert.deepEqual(topK(a, 3), topK(b, 3));
  assert.equal(invNorm(quantizeVec(new Float32Array(8))), 0, 'an all-zero vector is no NaN');
});

test('a shard round-trips; damage is recognized', () => {
  const e = entry('größe 日本', 3);
  const buf = encodeShard([['__proto__', e], ['b/ü.md', entry('x', 0)]], { model: 'm', dims: 64, quant: 'int8', token: 5 });
  const { model, entries } = decodeShard(buf);
  assert.equal(model, 'm');
  assert.deepEqual(entries.map((x) => x[0]), ['__proto__', 'b/ü.md']);
  const f = decodeShard(encodeShard([['a', { mtime: 1, chunks: [{ heading: '', text: 't', vec: hashEmbed('one two') }] }]], { model: 'm', dims: 64, quant: 'f32', token: 5 }));
  assert.deepEqual([...f.entries[0][1].chunks[0].vec], [...hashEmbed('one two')]);
  assert.throws(() => decodeShard(buf.slice(0, buf.byteLength - 9)), /truncated/);
  assert.throws(() => decodeShard(new ArrayBuffer(64)), /unknown format/);
  assert.throws(() => encodeShard([['a', entry('x')]], { model: 'm', dims: 32, quant: 'int8', token: 1 }), /different sizes/);
});

test('an edit writes one shard, no change writes nothing', async () => {
  const app = fakeApp();
  const store = new IndexStore(app.vault.adapter, DIR);
  const ix = makeIndex(300);
  assert.equal(await store.save(ix, 'int8'), 300 * 10 / SHARD_CHUNKS);
  const before = shardsOf(app);
  assert.equal(await store.save(ix, 'int8'), 0);
  assert.deepEqual(shardsOf(app), before);
  ix.files['N7.md'] = entry('changed', 4, 2);
  assert.equal(await store.save(ix, 'int8'), 1);
  assert.equal(shardsOf(app).filter((x) => !before.includes(x)).length, 1);
  assert.equal(shardsOf(app).length, before.length, 'the replaced shard is deleted');
  delete ix.files['N8.md']; ix.files['New.md'] = entry('new'); ix.files['Moved.md'] = ix.files['N9.md']; delete ix.files['N9.md'];
  await store.save(ix, 'int8');
  assert.deepEqual(plain((await load(app)).files), plain(ix.files));
  // Loading and saving again rewrites nothing.
  const again = new IndexStore(app.vault.adapter, DIR);
  const loaded = await again.load();
  assert.equal(await again.save(loaded, 'int8'), 0);
});

test('shards stay bounded, and empty ones go away', () => {
  const shards = new Map();
  const apply = (files) => { for (const [id, entries] of planShards(shards, files)) { if (entries.size) shards.set(id, { entries }); else shards.delete(id); } };
  const files = makeIndex(200, 1).files;
  apply(files);
  assert.equal(shards.size, 1);
  for (const p of Object.keys(files)) files[p] = entry('quick pass, then contents', 20);
  apply(files);
  const sizes = [...shards.values()].map((s) => [...s.entries.values()].reduce((n, f) => n + f.chunks.length, 0));
  assert.ok(Math.max(...sizes) <= SHARD_CHUNKS * 2 + 20, String(sizes));
  assert.equal(sizes.reduce((a, b) => a + b), 4000);
  apply({});
  assert.equal(shards.size, 0);
});

test('a crash at any write or delete never loses more than the unsaved changes', async () => {
  const base = fakeApp();
  const ix = makeIndex(200);
  await new IndexStore(base.vault.adapter, DIR).save(ix, 'int8');
  for (let crashAt = 1; crashAt < 12; crashAt++) {
    const app = fakeApp();
    for (const [k, v] of base.store) app.store.set(k, v);
    const store = new IndexStore(app.vault.adapter, DIR);
    const cur = await store.load();
    cur.files = { ...cur.files };
    for (const p of ['N0.md', 'N60.md', 'N120.md', 'N190.md']) cur.files[p] = entry('edited', 10, 2);
    cur.imageDescs = { 'a.png': { text: 'x' } };
    let ops = 0;
    const ad = app.vault.adapter;
    for (const op of ['write', 'writeBinary', 'remove']) {
      const real = ad[op];
      ad[op] = async (p, d) => {
        if (++ops < crashAt) return real(p, d);
        if (ops === crashAt && op !== 'remove') await real(p, d.slice(0, 40)); // half written
        throw new Error('crash');
      };
    }
    await store.save(cur, 'int8').catch(() => {});
    const app2 = fakeApp(); for (const [k, v] of app.store) app2.store.set(k, v);
    const store2 = new IndexStore(app2.vault.adapter, DIR);
    const got = await store2.load();
    assert.equal(Object.keys(got.files).length, 200, `crash at ${crashAt}`);
    for (const [p, f] of Object.entries(got.files)) assert.ok(f.mtime === 1 || cur.files[p].mtime === 2, p);
    // And the next save leaves a clean folder.
    await store2.save(got, 'int8');
    assert.equal(shardsOf(app2).length, 4);
    assert.equal([...app2.store.keys()].filter((k) => k.includes('/head-')).length, 1);
  }
});

test('a damaged shard costs only its own notes', async () => {
  const app = fakeApp();
  await new IndexStore(app.vault.adapter, DIR).save(makeIndex(200), 'int8');
  const [s] = shardsOf(app);
  app.store.set(s, app.store.get(s).slice(0, 500));
  assert.equal(Object.keys((await load(app)).files).length, 150);
});

test('another embedding model replaces every shard', async () => {
  const app = fakeApp();
  const store = new IndexStore(app.vault.adapter, DIR);
  await store.save(makeIndex(100), 'int8');
  await store.save({ embedModel: 'other', files: { 'A.md': { mtime: 1, chunks: [{ heading: '', text: 'a', vec: new Int8Array(8).fill(3) }] } } }, 'int8');
  const got = await load(app);
  assert.equal(got.embedModel, 'other');
  assert.deepEqual(Object.keys(got.files), ['A.md']);
  assert.equal(shardsOf(app).length, 1);
});

async function plugin(app) {
  const p = new VaultChatPlugin(app, { id: 'v', dir: DIR });
  await p.loadSettings();
  p.settings.embedModel = 'e';
  p.statusEl = { setText() {}, setAttr() {} };
  p.embed = async (texts) => texts.map((t) => hashEmbed(t));
  p.index = { version: 3, embedModel: 'e', files: {}, imageDescs: {} };
  return p;
}

for (const version of [1, 2]) {
  test(`an index of version ${version} is converted, and only then deleted`, async () => {
    const ix = makeIndex(120);
    ix.imageDescs = { 'a.png': { mtime: 1, text: 'a cat' } };
    const app = fakeApp();
    if (version === 2) saveLegacyIndex(app, DIR, ix);
    else app.store.set(`${DIR}/index.json`, JSON.stringify({ version: 1, embedModel: 'e', imageDescs: ix.imageDescs, files: Object.fromEntries(Object.entries(ix.files).map(([p, f]) => [p, { mtime: 1, chunks: f.chunks.map((c) => ({ heading: c.heading, text: c.text, vec: f32ToB64(normalizeVec(c.vec)) })) }])) }));
    // First try: the disk is full halfway.
    const real = app.vault.adapter.writeBinary;
    let n = 0;
    app.vault.adapter.writeBinary = async (p, d) => { if (++n > 1) throw new Error('ENOSPC'); return real(p, d); };
    const a = await plugin(app);
    await a.loadIndex();
    assert.equal(Object.keys(a.index.files).length, 120, 'usable anyway');
    assert.ok(app.store.has(`${DIR}/index.json`), 'the old index is kept');
    app.vault.adapter.writeBinary = real;
    const b = await plugin(app);
    b.embed = async () => { throw new Error('nothing is embedded again'); };
    await b.loadIndex();
    assert.deepEqual(plain(b.index.files), plain(ix.files));
    assert.ok(!app.store.has(`${DIR}/index.json`) && !app.store.has(`${DIR}/index.bin`));
    const got = await load(app);
    assert.equal(Object.keys(got.files).length, 120);
    assert.deepEqual(got.imageDescs, ix.imageDescs);
  });
}

test('a mismatched index.json and index.bin are rejected, not mixed', async () => {
  const app = fakeApp();
  saveLegacyIndex(app, DIR, makeIndex(5), 'int8', 1);
  const bin = app.store.get(`${DIR}/index.bin`);
  saveLegacyIndex(app, DIR, makeIndex(5), 'int8', 2);
  app.store.set(`${DIR}/index.bin`, bin);
  const p = await plugin(app);
  await p.loadIndex();
  assert.equal(Object.keys(p.index.files).length, 0);
});

test('saves run one at a time', async () => {
  const app = fakeApp();
  const p = await plugin(app);
  Object.assign(p.index, makeIndex(100));
  let running = 0; let most = 0;
  const real = app.vault.adapter.writeBinary;
  app.vault.adapter.writeBinary = async (path, d) => { most = Math.max(most, ++running); await new Promise((r) => setTimeout(r, 3)); running--; return real(path, d); };
  await Promise.all([1, 2, 3].map((i) => { p.index.files[`N${i}.md`] = entry('v' + i, 1, 2); return p.saveIndex(); }));
  assert.equal(most, 1);
  assert.deepEqual(plain((await load(app)).files), plain(p.index.files));
});
