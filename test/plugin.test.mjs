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
  p.statusEl = { setText() {} };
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
