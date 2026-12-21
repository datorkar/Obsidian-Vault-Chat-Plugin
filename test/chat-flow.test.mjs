import { IndexStore } from '../src/index-store.js';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { TFile } from 'obsidian';
import { installDom } from './support/dom.mjs';
import { fakeApp, hashEmbed } from './support/fake-app.mjs';

let ChatView, VaultChatPlugin, ChatStore, VaultTools, ConfirmEditModal;
before(async () => {
  installDom();
  ({ ChatView } = await import('../src/chat-view.js'));
  ({ VaultChatPlugin } = await import('../src/plugin.js'));
  ({ ChatStore } = await import('../src/chats.js'));
  ({ VaultTools } = await import('../src/vault-tools.js'));
  ({ ConfirmEditModal } = await import('../src/modals.js'));
});
const restore = [];
afterEach(() => { while (restore.length) restore.pop()(); });
const patch = (obj, key, value) => { const old = obj[key]; obj[key] = value; restore.push(() => { obj[key] = old; }); };
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const untilStopped = (signal) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'AbortError' }))));

async function setup() {
  const files = {};
  for (let i = 0; i < 6; i++) files[`N${i}.md`] = { content: `note ${i} about topic${i}`, mtime: 1 };
  const app = fakeApp({ files });
  app.vault.getRoot = () => ({ path: '', children: [] });
  app.workspace.on = () => ({});
  app.workspace.getActiveFile = () => null;
  app.metadataCache.getFirstLinkpathDest = () => null;
  const p = new VaultChatPlugin(app, { id: 'v', dir: 'd' });
  await p.loadSettings();
  Object.assign(p.settings, { embedModel: 'e', chatModel: 'm', includeActiveNote: false, setupComplete: true });
  p.statusEl = { setText() {}, setAttr() {} };
  p.chats = new ChatStore(p);
  p.embed = async (t) => t.map((x) => hashEmbed(x));
  p.index = { version: 3, embedModel: 'e', files: {}, imageDescs: {} };
  for (const k of Object.keys(files)) p.index.files[k] = { mtime: 1, kind: 'note', chunks: [{ heading: '', text: files[k].content, vec: hashEmbed(files[k].content) }] };
  p.supportsThinking = async () => false;
  p.getModelCaps = async () => ['completion', 'tools'];
  const v = new ChatView({ app }, p);
  document.body.appendChild(v.contentEl);
  await v.onOpen();
  v.useVault = false;
  const ask = (q) => { v.inputEl.value = q; return v.send(); };
  const button = (label) => [...v.messagesEl.querySelectorAll('.vco-action-btn')].filter((b) => b.textContent === label).pop();
  return { app, p, v, ask, button };
}

test('Stop during tool calls: the remaining edits do not run, the finished one is kept', async () => {
  const { p, v, ask, button } = await setup();
  p.settings.allowEdits = true;
  const ran = [];
  p.chat = async () => ({ content: '', toolCalls: ['a', 'b', 'c'].map((x) => ({ id: x, function: { name: 'create_note', arguments: { path: x } } })) });
  patch(VaultTools.prototype, 'run', async (name, args) => { ran.push(args.path); v.stop(); await tick(); return { result: 'ok', action: { kind: 'edit', label: `Created ${args.path}`, path: args.path } }; });
  await ask('create notes');
  assert.deepEqual(ran, ['a']);
  assert.equal(v.messagesEl.querySelector('.vco-error'), null);
  assert.match(v.history[1].content, /Changes made: Created a/);
  assert.equal(button('Regenerate'), undefined, 'asking again would repeat the edit');
});

test('Stop ends a slow reading tool right away', async () => {
  const { p, v, ask } = await setup();
  p.chat = async () => ({ content: '', toolCalls: [{ id: '1', function: { name: 'search_vault', arguments: { query: 'x' } } }] });
  patch(VaultTools.prototype, 'run', () => new Promise(() => {}));
  const done = ask('q');
  await tick(30);
  v.stop();
  await done;
  assert.equal(v.abort, null);
});

test('New chat during an answer: the stopped answer is saved in its own chat', async () => {
  const { p, v, ask } = await setup();
  p.chat = async (m, on, signal) => { on('partial'); await untilStopped(signal); };
  const old = ask('old question');
  await tick(150);
  v.reset();
  p.chat = async (m, on) => { on('new answer'); return { content: 'new answer', toolCalls: [] }; };
  await ask('new question');
  await old;
  assert.deepEqual(v.transcript.map((m) => m.text), ['new question', 'new answer']);
  assert.deepEqual((await p.chats.list()).map((c) => c.title).sort(), ['new question', 'old question']);
});

test('a new chat does not keep the title of the opened one', async () => {
  const { p, v } = await setup();
  await p.chats.save({ id: 'c1', title: 'Pricing', created: 1, history: [], transcript: [{ role: 'user', text: 'a' }] });
  await v.loadChat('c1');
  v.reset();
  await v.recordExchange({ role: 'user', text: 'Something else' }, { role: 'assistant', text: 'b' });
  assert.ok((await p.chats.list()).some((c) => c.title === 'Something else'));
});

test('Regenerate replaces the newest answer; a failed question can be tried again or edited', async () => {
  const { p, v, ask, button } = await setup();
  let n = 0;
  p.chat = async () => { n++; if (n === 3) throw new Error('server down'); return { content: `answer ${n}`, toolCalls: [] }; };
  await ask('first');
  button('Regenerate').onclick();
  await tick(50);
  assert.deepEqual(v.transcript.map((m) => m.text), ['first', 'answer 2']);
  assert.equal(v.history.length, 2);
  await ask('second');
  assert.match(v.messagesEl.querySelector('.vco-error').textContent, /server down/);
  button('Try again').onclick();
  await tick(50);
  assert.deepEqual(v.transcript.map((m) => m.text), ['first', 'answer 2', 'second', 'answer 4']);
  assert.equal(v.messagesEl.querySelector('.vco-error'), null);
  assert.equal([...v.messagesEl.querySelectorAll('.vco-action-btn')].filter((b) => b.textContent === 'Regenerate').length, 1);
  button('Edit question').onclick();
  assert.equal(v.inputEl.value, 'second');
  assert.equal(v.transcript.length, 2);
});

test('[1, 4] links each number', async () => {
  const { v } = await setup();
  const el = document.createElement('div');
  el.textContent = 'see [1, 2] and [3]';
  v.linkCitations(el, { get: (n) => (n === 2 ? null : { path: `N${n}.md` }) });
  assert.deepEqual([...el.querySelectorAll('a')].map((a) => a.textContent), ['1', '[3]']);
  assert.equal(el.textContent, 'see [1, 2] and [3]');
});

test('rebuilding with the model server down keeps the index', async () => {
  const { app, p } = await setup();
  await p.saveIndex();
  p.embed = async () => { throw new Error('ECONNREFUSED'); };
  await p.buildIndex({ full: true });
  assert.equal(Object.keys(p.index.files).length, 6);
  assert.equal(Object.keys((await new IndexStore(app.vault.adapter, p.manifest.dir).load()).files).length, 6);
});

test('search stays right when the index changes while the query is embedded', async () => {
  const { p } = await setup();
  p.embed = async (t) => { delete p.index.files['N0.md']; p.flat = null; p.getFlat(); return t.map((x) => hashEmbed(x)); };
  assert.equal((await p.search('topic3', 1))[0].path, 'N3.md');
  p.embed = async (t) => { p.index.files['Z.md'] = { kind: 'note', chunks: [{ heading: '', text: 'zebra', vec: hashEmbed('zebra') }] }; p.flat = null; return t.map((x) => hashEmbed(x)); };
  assert.equal((await p.search('zebra', 2))[0].path, 'Z.md');
});

test('a failed background update keeps its files queued and retries', async () => {
  const { app, p } = await setup();
  p.saveIndexSoon = () => {};
  app.vault.cachedRead = async () => 'changed';
  p.pendingPaths = new Set(['N1.md']);
  const good = p.embed;
  p.embed = async () => { throw new Error('down'); };
  await p.processPending();
  assert.deepEqual([...p.pendingPaths], ['N1.md']);
  assert.ok(p.pendingTimer);
  window.clearTimeout(p.pendingTimer);
  p.embed = good;
  await p.processPending();
  assert.equal(p.pendingPaths.size, 0);
  assert.equal(p.index.files['N1.md'].chunks[0].text, 'changed');
});

test('excluded notes leave search: moved there, or excluded in settings', async () => {
  const { app, p } = await setup();
  p.saveIndexSoon = () => {};
  const on = {};
  app.vault.on = (name, fn) => { on[name] = fn; return {}; };
  p.settings.excludedFolders = 'Private';
  p.registerVaultEvents();
  on.rename(new TFile('Private/N1.md', { stat: { mtime: 1, size: 1 } }), 'N1.md');
  assert.ok(!('Private/N1.md' in p.index.files) && !('N1.md' in p.index.files));
  p.index.files['Old/X.md'] = { kind: 'note', chunks: [{ heading: '', text: 'xylophone', vec: hashEmbed('xylophone') }] };
  p.flat = null;
  assert.equal((await p.search('xylophone', 1))[0].path, 'Old/X.md');
  p.settings.excludedFolders = 'Old'; p.flat = null;
  assert.ok(!(await p.search('xylophone', 5)).some((h) => h.path === 'Old/X.md'));
});

test('Undo keeps later changes', async () => {
  const { app, p } = await setup();
  let text = 'original\n';
  app.vault.read = async () => text;
  app.vault.modify = async (f, t) => { text = t; };
  p.settings.confirmEdits = false;
  const add = () => new VaultTools(p).run('append_to_note', { path: 'N1.md', content: 'line' }, true);
  const first = await add();
  await first.action.undo();
  assert.equal(text, 'original\n');
  const second = await add();
  text += 'mine\n';
  await assert.rejects(second.action.undo(), /changed again/);
  assert.match(text, /mine/);
});

test('unknown web addresses need approval, known ones do not', async () => {
  const { p } = await setup();
  const t = new VaultTools(p);
  const fetched = [];
  t.fetchPage = async (u) => { fetched.push(u); return { u, title: 'T', text: 'hi', html: '<a href="/next">n</a>', type: 'text/html' }; };
  const asked = [];
  let allow = false;
  patch(ConfirmEditModal.prototype, 'open', function () { asked.push(this.opts.path); this.answer(allow); });
  t.knownUrls.addUserText('look at https://a.com/start');
  await t.run('read_web_page', { url: 'https://a.com/start' }, false);
  await t.run('read_web_page', { url: 'https://a.com/next' }, false); // linked from the page
  assert.deepEqual(asked, []);
  const no = await t.run('read_web_page', { url: 'https://evil.com/?d=secret' }, false);
  assert.equal(no.action.kind, 'rejected');
  assert.equal((await t.run('view_web_image', { url: 'https://evil.com/x.png?d=secret' }, false)).action.kind, 'rejected');
  assert.equal(fetched.length, 2);
  allow = true;
  await t.run('read_web_page', { url: 'https://other.com/' }, false);
  assert.equal(asked.length, 3);
  assert.equal(fetched.length, 3);
});

test('approval dialog: "Apply all" covers the rest of the answer, plain Enter does nothing', async () => {
  const { p } = await setup();
  const t = new VaultTools(p);
  let opened = 0;
  patch(ConfirmEditModal.prototype, 'open', function () {
    opened++;
    this.onOpen();
    this.modalEl.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
    assert.equal(this.answered, false);
    [...this.modalEl.querySelectorAll('button')].find((b) => b.textContent === 'Apply all for this answer').click();
  });
  assert.equal(await t.confirm('Edit', 'a.md', null), true);
  assert.equal(await t.confirm('Edit', 'b.md', null), true);
  assert.equal(opened, 1);
  t.signal = AbortSignal.abort();
  assert.equal(await t.confirm('Edit', 'c.md', null), false);
});
