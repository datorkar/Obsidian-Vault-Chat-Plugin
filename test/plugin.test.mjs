import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VaultChatPlugin } from '../src/plugin.js';
import { fakeApp, hashEmbed } from './support/fake-app.mjs';
import { f32ToB64 } from '../src/indexing.js';

const FILES = {
  'Work/Acme.md': { content: 'Acme pricing discussion and contract renewal', tags: ['#client'], frontmatter: { status: 'active' }, mtime: 2000 },
  'Work/Globex.md': { content: 'Globex onboarding plan and kickoff meeting', tags: ['#client'], frontmatter: { status: 'done' }, mtime: 1000 },
  'Personal/Bread.md': { content: 'Sourdough bread recipe, long fermentation', mtime: 3000 },
  'Dev/Door.md': { content: 'BP_DoorActor uses bIsLocked to block the player', mtime: 3000 },
  'Dev/Notes.md': { content: 'General engine notes about doors and actors', mtime: 3000 },
};

async function makePlugin(app) {
  const p = new VaultChatPlugin(app, { id: 'vault-chat-ollama', dir: '.obsidian/plugins/vault-chat-ollama' });
  await p.loadSettings();
  p.settings.embedModel = 'test-embed';
  p.statusEl = { setText() {}, setAttr() {} };
  p.embed = async (texts) => texts.map((t) => hashEmbed(t));
  p.index = { version: 2, embedModel: 'test-embed', files: {}, imageDescs: {} };
  return p;
}

function fill(p) {
  for (const [path, f] of Object.entries(FILES)) {
    p.index.files[path] = { mtime: f.mtime, kind: 'note', chunks: [{ heading: '', text: f.content, vec: hashEmbed(f.content) }] };
  }
}

test('index saves to index.json + index.bin and loads back', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  fill(p);
  p.settings.indexQuantize = 'f32';
  await p.saveIndex();
  const json = JSON.parse(app.store.get(p.indexPath));
  assert.equal(json.version, 2);
  assert.equal(json.dims, 64);
  assert.ok(!('vec' in json.files['Work/Acme.md'].chunks[0]), 'no vectors in the JSON');
  const q = await makePlugin(app);
  await q.loadIndex();
  assert.deepEqual(Object.keys(q.index.files).sort(), Object.keys(FILES).sort());
  assert.deepEqual([...q.index.files['Dev/Door.md'].chunks[0].vec], [...p.index.files['Dev/Door.md'].chunks[0].vec]);
});

test('int8 index is about a quarter of the size and gives the same top result', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  fill(p);
  p.settings.indexQuantize = 'f32';
  await p.saveIndex();
  const f32Size = app.store.get(p.indexBinPath).byteLength;
  p.settings.indexQuantize = 'int8';
  await p.saveIndex();
  const int8Size = app.store.get(p.indexBinPath).byteLength;
  assert.ok(int8Size < f32Size * 0.4, `${int8Size} vs ${f32Size}`);
  const q = await makePlugin(app);
  await q.loadIndex();
  const [hit] = await q.search('sourdough fermentation', 1);
  assert.equal(hit.path, 'Personal/Bread.md');
});

test('a version 1 index (base64 vectors in JSON) is converted on load', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  const files = {};
  for (const [path, f] of Object.entries(FILES)) files[path] = { mtime: f.mtime, kind: 'note', chunks: [{ heading: '', text: f.content, vec: f32ToB64(hashEmbed(f.content)) }] };
  app.store.set(p.indexPath, JSON.stringify({ version: 1, embedModel: 'test-embed', files }));
  await p.loadIndex();
  assert.equal(Object.keys(p.index.files).length, 5);
  assert.equal(JSON.parse(app.store.get(p.indexPath)).version, 2);
  assert.ok(app.store.has(p.indexBinPath));
});

test('mismatched index.json and index.bin are rejected, not mixed', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  fill(p);
  await p.saveIndex();
  const bin = app.store.get(p.indexBinPath);
  await p.saveIndex(); // new token in both
  app.store.set(p.indexBinPath, bin); // old bin with new json
  const q = await makePlugin(app);
  await q.loadIndex();
  assert.equal(Object.keys(q.index.files).length, 0);
});

test('hybrid search finds exact identifiers, filters narrow results', async () => {
  const app = fakeApp({ files: FILES, links: {} });
  const p = await makePlugin(app);
  fill(p);
  const hits = await p.search('bIsLocked', 3, { relevance: 'balanced' });
  assert.equal(hits[0].path, 'Dev/Door.md');
  assert.ok(hits.meta && hits.meta.bestByPath.size === 5);
  const tagged = await p.search('plan pricing', 5, { filters: { tag: 'client' } });
  assert.deepEqual(tagged.map((h) => h.path).sort(), ['Work/Acme.md', 'Work/Globex.md']);
  const active = await p.search('plan pricing', 5, { filters: { property: { status: 'active' } } });
  assert.deepEqual(active.map((h) => h.path), ['Work/Acme.md']);
  const none = await p.search('anything', 5, { filters: { folder: 'Nowhere' } });
  assert.equal(none.length, 0);
});

test('reranking with a chat model reorders, and failures keep the order', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  fill(p);
  p.settings.rerankModel = 'judge';
  p.settings.keywordSearch = false;
  p.supportsThinking = async () => false;
  const chatProv = { chat: async (_m, msgs) => {
    const n = (msgs[1].content.match(/\[(\d+)\] Personal\/Bread\.md/) || [])[1];
    return { content: `[${n}]` };
  } };
  p.resolveRef = () => ({ prov: chatProv, model: 'judge' });
  const hits = await p.search('notes', 3);
  assert.equal(hits[0].path, 'Personal/Bread.md');
  p.resolveRef = () => { throw new Error('gone'); };
  const fallback = await p.search('notes', 3);
  assert.equal(fallback.length, 3);
});

test('API keys go to secret storage when Obsidian has it, and can be moved there', async () => {
  const app = fakeApp();
  const secrets = new Map();
  const p = await makePlugin(app);
  const ep = { id: 'oai-1a2b', apiKey: 'plain-key' };
  p.settings.openaiEndpoints = [ep];
  assert.equal(p.endpointKey(ep), 'plain-key', 'old versions: key from data.json');
  await p.setEndpointKey(ep, 'k2');
  assert.equal(ep.apiKey, 'k2', 'no secret storage: stays in data.json');
  app.secretStorage = { getSecret: (id) => secrets.get(id) ?? null, setSecret: (id, v) => { if (!/^[a-z0-9-]+$/.test(id)) throw new Error('bad id'); secrets.set(id, v); } };
  assert.equal(await p.moveKeyToSecretStorage(ep), true);
  assert.equal(ep.apiKey, '');
  assert.equal(ep.secretId, 'vault-chat-oai-1a2b');
  assert.equal(secrets.get('vault-chat-oai-1a2b'), 'k2');
  assert.equal(p.endpointKey(ep), 'k2');
  await p.setEndpointKey(ep, 'k3');
  assert.equal(p.endpointKey(ep), 'k3');
  p.forgetEndpointKey(ep);
  assert.equal(p.endpointKey(ep), '');
  assert.equal(p.secretIdFor({ id: 'My Server!' }), 'vault-chat-my-server-');
});

test('plaintext API keys are moved to secret storage on load', async () => {
  const app = fakeApp();
  const secrets = new Map();
  const p = await makePlugin(app);
  const good = { id: 'a', apiKey: 'key-a' };
  const empty = { id: 'b', apiKey: '' };
  p.settings.openaiEndpoints = [good, empty];
  assert.equal(await p.migrateKeys(), 0, 'no secret storage: nothing moved');
  assert.equal(good.apiKey, 'key-a');
  app.secretStorage = { getSecret: (id) => secrets.get(id) ?? null, setSecret: (id, v) => secrets.set(id, v) };
  assert.equal(await p.migrateKeys(), 1);
  assert.equal(good.apiKey, '');
  assert.equal(p.endpointKey(good), 'key-a');
  assert.equal(empty.secretId, undefined);
  const lost = { id: 'c', apiKey: 'key-c' };
  p.settings.openaiEndpoints.push(lost);
  app.secretStorage = { getSecret: () => null, setSecret: () => {} };
  assert.equal(await p.migrateKeys(), 0, 'not read back: key stays in data.json');
  assert.equal(lost.apiKey, 'key-c');
});

globalThis.window ??= /** @type {any} */ (globalThis);

function configured(p) {
  Object.assign(p.settings, { setupComplete: true, chatModel: 'ollama::chat', embedModel: 'test-embed', autoIndex: true });
  p.setStatus = () => {};
}

test('saves run one at a time, so index.json and index.bin always match', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  fill(p);
  const writes = [];
  const { write, writeBinary } = app.vault.adapter;
  app.vault.adapter.write = async (path, d) => { writes.push('json'); await new Promise((r) => setTimeout(r, 5)); return write(path, d); };
  app.vault.adapter.writeBinary = async (path, d) => { writes.push('bin'); await new Promise((r) => setTimeout(r, 5)); return writeBinary(path, d); };
  await Promise.all([p.saveIndex(), p.saveIndex(), p.saveIndex()]);
  assert.deepEqual(writes, ['bin', 'json', 'bin', 'json', 'bin', 'json']);
  const q = await makePlugin(app);
  await q.loadIndex();
  assert.equal(Object.keys(q.index.files).length, Object.keys(FILES).length);
});

test('an up-to-date index is not rewritten; a removed file is', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  configured(p);
  fill(p);
  let saves = 0;
  p.saveIndex = async () => { saves++; };
  await p.buildIndex({ quiet: true });
  assert.equal(saves, 0);
  p.index.files['Gone.md'] = { mtime: 1, kind: 'note', chunks: [] };
  await p.buildIndex({ quiet: true });
  assert.equal(saves, 1);
});

test('indexing can be stopped; what was done is kept', async () => {
  const many = {};
  for (let i = 0; i < 400; i++) many[`N${i}.md`] = { content: `note number ${i} about topic ${i % 7}`, mtime: 1 };
  const app = fakeApp({ files: many });
  const p = await makePlugin(app);
  configured(p);
  p.settings.quickFirst = false;
  p.settings.embedParallel = 1;
  let calls = 0;
  p.embed = async (texts) => { if (++calls === 3) p.stopIndexing(); return texts.map((t) => hashEmbed(t)); };
  await p.buildIndex({ quiet: true });
  const n = Object.keys(p.index.files).length;
  assert.ok(n > 0 && n < 400, `stopped part way (${n} of 400)`);
  assert.equal(p.indexing, false);
  assert.ok(app.store.has(p.indexPath), 'saved what was done');
  await p.buildIndex({ quiet: true });
  assert.equal(Object.keys(p.index.files).length, 400, 'the next run continues');
});

test('model server down at startup: no pop-up, a retry is scheduled', async () => {
  const { Notice } = await import('obsidian');
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  configured(p);
  p.embed = async () => { throw new Error('connect ECONNREFUSED'); };
  const before = Notice.shown.length;
  await p.buildIndex({ quiet: true });
  assert.equal(Notice.shown.length, before, 'no notice');
  assert.ok(p.retryTimer, 'retry scheduled');
  assert.equal(p.retryDelay, 1);
  window.clearTimeout(p.retryTimer);
  await p.buildIndex({ quiet: false });
  assert.equal(Notice.shown.length, before + 1, 'a manual run still says what failed');
});

test('an embedding request that hangs times out and is retried once', async () => {
  const app = fakeApp();
  const p = await makePlugin(app);
  let tries = 0;
  p.embedAllowed = () => true;
  p.resolveRef = () => ({ model: 'm', prov: { embed: (_m, texts) => (++tries === 1 ? new Promise(() => {}) : Promise.resolve(texts.map(() => [3, 4]))) } });
  const real = VaultChatPlugin.prototype.embed;
  const orig = globalThis.setTimeout;
  globalThis.setTimeout = /** @type {any} */ ((fn, ms, ...a) => orig(fn, ms >= 60000 ? 5 : ms, ...a));
  try {
    const vecs = await real.call(p, ['x']);
    assert.equal(tries, 2);
    assert.deepEqual(Array.from(vecs[0], (x) => Math.round(x * 10) / 10), [0.6, 0.8]);
  } finally { globalThis.setTimeout = orig; }
});

test('the same query is embedded once', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  fill(p);
  let n = 0;
  p.embed = async (texts) => { n++; return texts.map((t) => hashEmbed(t)); };
  await p.embedQuery('acme pricing');
  await p.embedQuery('acme pricing');
  assert.equal(n, 1);
});

test('reranking reports progress through onStatus', async () => {
  const app = fakeApp({ files: FILES });
  const p = await makePlugin(app);
  fill(p);
  p.settings.rerankModel = 'ollama::rr';
  p.rerank = async (_q, _c, ids) => ids;
  const seen = [];
  await p.search('acme', 3, { onStatus: (t) => seen.push(t) });
  assert.deepEqual(seen, ['Reranking the matches…']);
});

test('context window: old defaults move to 32k once, other values stay', async () => {
  for (const [saved, want] of [[8192, 32768], [16384, 32768], [12000, 12000], [undefined, 32768]]) {
    const p = new VaultChatPlugin(fakeApp(), { id: 'vault-chat-ollama', dir: '.obsidian/plugins/vault-chat-ollama' });
    p.loadData = async () => (saved === undefined ? null : { numCtx: saved });
    let stored = null;
    p.saveData = async (d) => { stored = d; };
    await p.loadSettings();
    assert.equal(p.settings.numCtx, want, `saved ${saved}`);
    assert.equal(stored.ctx32Migrated, true);
  }
});

test('Ollama cloud models count as remote', async () => {
  const { isOllamaCloudModel } = await import('../src/providers.js');
  assert.ok(isOllamaCloudModel('gpt-oss:120b-cloud'));
  assert.ok(isOllamaCloudModel('glm-4.6:cloud'));
  assert.ok(isOllamaCloudModel('some-model', { remote_host: 'https://ollama.com:443' }));
  assert.ok(!isOllamaCloudModel('qwen3:8b'));
  assert.ok(!isOllamaCloudModel('cloudy-model:7b'));

  const p = await makePlugin(fakeApp());
  p.settings.ollamaUrl = 'http://127.0.0.1:11434';
  assert.equal(p.isCloudRef('qwen3:8b'), false);
  assert.equal(p.isCloudRef('gpt-oss:120b-cloud'), true);
  assert.equal(p.isOllamaCloudRef('gpt-oss:120b-cloud'), true);
  assert.equal(p.modelLabel('gpt-oss:120b-cloud'), 'gpt-oss:120b-cloud 🌐');
  // Marked by Ollama itself (remote_host), whatever the name.
  p.availableModels = [{ ref: 'custom', cloud: true }];
  assert.equal(p.isCloudRef('custom'), true);
  p.settings.allowCloudEmbeddings = false;
  assert.equal(p.embedAllowed('custom'), false);
  assert.equal(p.embedAllowed('nomic-embed-text'), true);
});
