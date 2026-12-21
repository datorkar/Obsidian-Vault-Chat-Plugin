// Retrieval benchmark: indexes bench/vault the way the plugin does, then asks bench/questions.json
// with different search settings and reports how often the expected notes come back.
//
//   npm run bench                         # real embeddings from Ollama (nomic-embed-text)
//   npm run bench -- --model bge-m3       # another embedding model
//   npm run bench -- --fake               # no Ollama: hashed bag-of-words "embeddings" (smoke test)
//   npm run bench -- --exact              # 32-bit vectors instead of 8-bit ones
//   OLLAMA_URL=http://host:11434 npm run bench
//
// Metrics (per configuration):
//   R@5   share of expected notes found in the top 5 (relevance off)
//   MRR   1 / rank of the first expected note, averaged (relevance off)
//   hit   questions where the filtered results include an expected note (relevance balanced / strict)
//   prec  share of filtered results that are expected notes
//   n     average number of notes returned after filtering
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { VaultChatPlugin } from '../src/plugin.js';
import { chunkMarkdown, embedPrefixes, embedTextFor, propertiesChunk } from '../src/indexing.js';
import { fakeApp, hashEmbed } from '../test/support/fake-app.mjs';

const args = process.argv.slice(2);
const fake = args.includes('--fake');
const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'nomic-embed-text';
const ollama = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const root = new URL('./vault/', import.meta.url).pathname;
const questions = JSON.parse(readFileSync(new URL('./questions.json', import.meta.url), 'utf8'));

/** Just enough YAML for the sample notes: `key: value`, `key: [a, b]`, quoted strings. */
function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean);
    else v = v.replace(/^["']|["']$/g, '');
    out[kv[1]] = v;
  }
  return out;
}

function walk(dir) {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
}

const files = {};
for (const abs of walk(root).filter((p) => p.endsWith('.md'))) {
  const path = relative(root, abs).replace(/\\/g, '/');
  const content = readFileSync(abs, 'utf8');
  files[path] = { content, frontmatter: frontmatter(content), mtime: statSync(abs).mtimeMs };
}
// Links: [[Name]] → the file with that base name.
const byName = new Map(Object.keys(files).map((p) => [p.split('/').pop().replace(/\.md$/, ''), p]));
const links = {};
for (const [path, f] of Object.entries(files)) {
  for (const m of f.content.matchAll(/\[\[([^\]|#]+)/g)) {
    const t = byName.get(m[1].trim());
    if (t) (links[path] = links[path] || {})[t] = 1;
  }
}

async function embed(texts) {
  if (fake) return texts.map((t) => hashEmbed(t, 256));
  const res = await fetch(`${ollama}/api/embed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, input: texts }) });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()} (is "${model}" pulled? try --fake)`);
  const { embeddings } = await res.json();
  return embeddings.map((v) => { const n = Math.hypot(...v) || 1; return Float32Array.from(v, (x) => x / n); });
}

const app = fakeApp({ files: Object.fromEntries(Object.entries(files).map(([p, f]) => [p, { content: f.content, mtime: f.mtime, frontmatter: f.frontmatter, tags: (Array.isArray(f.frontmatter.tags) ? f.frontmatter.tags : []).map((t) => '#' + t) }])), links });
const plugin = new VaultChatPlugin(app, { id: 'vault-chat-ollama', dir: '.bench' });
await plugin.loadSettings();
if (args.includes('--exact')) plugin.settings.indexQuantize = 'f32';
plugin.settings.embedModel = fake ? 'fake' : model;
plugin.statusEl = { setText() {} };
plugin.embed = embed;
plugin.index = { version: 3, embedModel: plugin.settings.embedModel, files: {}, imageDescs: {} };

// Index like VaultChatPlugin.indexFiles: properties chunk + Markdown chunks, embedded with the file title.
const { doc } = embedPrefixes(plugin.settings.embedModel);
const t0 = Date.now();
for (const [path, f] of Object.entries(files)) {
  const chunks = chunkMarkdown(f.content, plugin.settings.chunkSize, plugin.settings.chunkOverlap);
  const props = propertiesChunk(f.content);
  if (props) chunks.unshift(props);
  const vecs = await embed(chunks.map((c) => embedTextFor(doc, 'note', path.split('/').pop().replace(/\.md$/, ''), c)));
  plugin.index.files[path] = { mtime: f.mtime, kind: 'note', chunks: chunks.map((c, i) => ({ heading: c.heading, text: c.text, vec: plugin.packVec(vecs[i]) })) };
}
const nChunks = Object.values(plugin.index.files).reduce((n, f) => n + f.chunks.length, 0);
console.log(`${Object.keys(files).length} notes, ${nChunks} chunks, ${questions.length} questions · embeddings: ${fake ? 'fake (hashed words)' : `${model} @ ${ollama}`} · indexed in ${Date.now() - t0} ms\n`);

const configs = [
  ['semantic only', { keywordSearch: false, linkBoost: 0 }],
  ['hybrid', { keywordSearch: true, keywordWeight: 1, linkBoost: 0 }],
  ['hybrid + links', { keywordSearch: true, keywordWeight: 1, linkBoost: 0.5 }],
  ['hybrid, kw ×0.5', { keywordSearch: true, keywordWeight: 0.5, linkBoost: 0 }],
  ['hybrid, kw ×2', { keywordSearch: true, keywordWeight: 2, linkBoost: 0 }],
];

const notesOf = (hits) => [...new Set(hits.map((h) => h.path))];
const pad = (s, n) => String(s).padEnd(n);
const fmt = (x) => x.toFixed(2);
console.log(`${pad('config', 18)}${pad('R@5', 7)}${pad('MRR', 7)}${pad('hit/bal', 9)}${pad('prec/bal', 10)}${pad('n/bal', 7)}${pad('hit/str', 9)}${pad('prec/str', 10)}${pad('n/str', 6)}`);
const misses = {};
for (const [name, cfg] of configs) {
  Object.assign(plugin.settings, cfg);
  let r5 = 0; let mrr = 0; const rel = { balanced: { hit: 0, prec: 0, n: 0 }, strict: { hit: 0, prec: 0, n: 0 } };
  misses[name] = [];
  for (const q of questions) {
    const top = notesOf(await plugin.search(q.q, 20, { relevance: 'off', filters: q.filters }));
    r5 += q.expect.filter((e) => top.slice(0, 5).includes(e)).length / q.expect.length;
    const first = top.findIndex((p) => q.expect.includes(p));
    mrr += first >= 0 ? 1 / (first + 1) : 0;
    if (first !== 0) misses[name].push(`${q.q} → ${top[0] || '(nothing)'}`);
    for (const level of ['balanced', 'strict']) {
      const got = notesOf(await plugin.search(q.q, 8, { relevance: level, perNote: 3, filters: q.filters }));
      const good = got.filter((p) => q.expect.includes(p)).length;
      rel[level].hit += good > 0 ? 1 : 0;
      rel[level].prec += got.length ? good / got.length : 0;
      rel[level].n += got.length;
    }
  }
  const N = questions.length;
  console.log(`${pad(name, 18)}${pad(fmt(r5 / N), 7)}${pad(fmt(mrr / N), 7)}${pad(fmt(rel.balanced.hit / N), 9)}${pad(fmt(rel.balanced.prec / N), 10)}${pad((rel.balanced.n / N).toFixed(1), 7)}${pad(fmt(rel.strict.hit / N), 9)}${pad(fmt(rel.strict.prec / N), 10)}${pad((rel.strict.n / N).toFixed(1), 6)}`);
}
if (args.includes('--misses')) {
  for (const [name, list] of Object.entries(misses)) {
    console.log(`\n${name}: first result not an expected note (${list.length})`);
    for (const m of list) console.log('  ' + m);
  }
}
