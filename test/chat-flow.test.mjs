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

/* ------------------------------ 1.30 ------------------------------ */

const PLAN = '1. First question | search: one\n2. Second question | search: two';

/** Research with scripted model answers; starts as soon as the plan is shown. */
async function research(t, { model, pages = {}, vault = true, web = false }) {
  const { v, p } = t;
  p.settings.researchReportThinking = 'off';
  p.chat = async (msgs, onToken, signal) => {
    const text = msgs[0].content;
    if (signal.aborted) throw Object.assign(new Error('x'), { name: 'AbortError' });
    if (/sub-question/i.test(text) && !/Findings/.test(text) && !v.messagesEl.querySelector('.vco-plan-done')) return { content: PLAN };
    return { content: await model(text, signal) };
  };
  patch(VaultTools.prototype, 'searchWith', async (q) => ({ results: Object.keys(pages).filter((u) => u.includes(q)).map((url) => ({ url, title: url })), via: '' }));
  patch(VaultTools.prototype, 'fetchPage', async (url) => ({ u: url, title: url, text: await pages[url]() }));
  v.researchMode = true;
  v.inputEl.value = 'big question';
  const running = v.send();
  while (!v.messagesEl.querySelector('.vco-plan')) await tick(2);
  const [vaultCb, webCb] = v.messagesEl.querySelectorAll('.vco-plan input');
  vaultCb.checked = vault; webCb.checked = web;
  v.messagesEl.querySelector('.vco-plan .mod-cta').onclick();
  return running;
}
const isReport = (text) => text.startsWith('Write a research report');

test('research: Stop halfway, then the report from what was found', async () => {
  const t = await setup();
  const { v, button } = t;
  let calls = 0; let reportPrompt = '';
  const model = async (text) => {
    if (isReport(text)) { reportPrompt = text; return 'The report [1].'; }
    if (++calls === 1) return 'topic1 is a fact [1]';
    v.stop(); throw Object.assign(new Error('x'), { name: 'AbortError' });
  };
  t.p.search = async () => Object.assign([{ path: 'N1.md', heading: '', kind: 'note', text: 'note 1', score: 1 }], { meta: {} });
  await research(t, { model });
  assert.match(v.messagesEl.textContent, /\(stopped\)/);
  assert.equal(v.messagesEl.querySelector('.vco-live'), null, 'nothing looks busy any more');
  assert.equal(v.history.length, 0);
  button('Write the report with what\'s found').onclick();
  while (v.abort) await tick(2);
  assert.match(reportPrompt, /### First question\ntopic1 is a fact \[1\]/);
  assert.match(reportPrompt, /### Second question\n\(Not researched\.\)/);
  assert.match(v.messagesEl.textContent, /The report/);
  assert.doesNotMatch(v.messagesEl.textContent, /\(stopped\)/);
  assert.equal(v.history.length, 2);
  assert.equal(button('Try again'), undefined);
  assert.ok(button('Save as note'));
});

test('research: one failed model call is retried or skipped, not the end', async () => {
  const t = await setup();
  t.p.search = async (q) => Object.assign([{ path: `${q}.md`, heading: '', kind: 'note', text: q, score: 1 }], { meta: {} });
  let failed = 0;
  await research(t, { model: async (text) => {
    if (isReport(text)) return 'Report';
    if (/First question/.test(text)) { failed++; throw new Error('model crashed'); }
    return 'a fact [2]';
  } });
  assert.equal(failed, 2, 'tried twice');
  assert.match(t.v.messagesEl.textContent, /model call failed \(model crashed\)/);
  assert.equal(t.v.history.length, 2, 'the report was written');
});

test('research: a failing report can be written again', async () => {
  const t = await setup();
  t.p.search = async (q) => Object.assign([{ path: `${q}.md`, heading: '', kind: 'note', text: q, score: 1 }], { meta: {} });
  let reports = 0;
  await research(t, { model: async (text) => { if (!isReport(text)) return 'a fact [1]'; if (++reports === 1) throw new Error('out of memory'); return 'Second try'; } });
  assert.match(t.v.messagesEl.querySelector('.vco-error').textContent, /out of memory/);
  t.button('Write the report with what\'s found').onclick();
  while (t.v.abort) await tick(2);
  assert.equal(t.v.messagesEl.querySelector('.vco-error'), null);
  assert.match(t.v.messagesEl.textContent, /Second try/);
});

test('research: the pages of a sub-question load at the same time; a broken one is replaced', async () => {
  const t = await setup();
  t.p.settings.researchWebPages = 2;
  let loading = 0; let most = 0; const read = [];
  const page = (text) => async () => { most = Math.max(most, ++loading); await tick(5); loading--; if (!text) throw new Error('HTTP 500'); return text; };
  await research(t, {
    vault: false, web: true,
    pages: { 'https://a.com/one': page(''), 'https://b.com/one': page('B'), 'https://c.com/one': page('C'), 'https://d.com/one': page('D') },
    model: async (text) => { if (isReport(text)) return 'Report'; read.push(/https:\/\/(\w)/.exec(text)[1]); return 'fact [1]'; },
  });
  assert.equal(most, 2);
  assert.deepEqual(read, ['b', 'c'], 'two pages read, in order; the fourth was never needed');
  assert.match(t.v.messagesEl.textContent, /Couldn't read a\.com: HTTP 500/);
});

test('the chat on screen is reopened from the saved layout', async () => {
  const t = await setup();
  t.p.chat = async () => ({ content: 'hello there' });
  let saves = 0; t.app.workspace.requestSaveLayout = () => { saves++; };
  await t.ask('hi');
  assert.ok(saves > 0);
  const state = t.v.getState();
  assert.ok(state.chatId);
  const again = async (st, before = () => {}) => {
    const v2 = new ChatView({ app: t.app }, t.p); document.body.appendChild(v2.contentEl);
    await v2.onOpen(); const done = v2.setState(st, {}); before(v2); await done; return v2;
  };
  const v2 = await again(state);
  assert.equal(v2.chatId, state.chatId);
  assert.match(v2.messagesEl.textContent, /hello there/);
  v2.reset();
  assert.equal(v2.getState().chatId, null);
  assert.equal((await again({ chatId: 'deleted' })).chatId, null, 'a deleted chat: just empty');
  const busy = await again(state, (v) => v.addMessage('user'));
  assert.equal(busy.chatId, null, 'a question asked meanwhile is not thrown away');
});

test('Esc stops an answer, but only closes the @ list when that is open', async () => {
  const t = await setup();
  const { v } = t;
  t.p.chat = async (_m, _t, signal) => untilStopped(signal);
  const esc = () => v.inputEl.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const answer = t.ask('hi');
  await tick();
  v.inputEl.value = '@N'; v.inputEl.setSelectionRange(2, 2);
  t.app.metadataCache.fileToLinktext = (f) => f.basename;
  v.updateMentions();
  assert.ok(v.mention);
  esc();
  assert.ok(!v.mention && v.abort, 'still answering');
  esc();
  assert.equal(v.abort, null);
  await answer;
});

test('the jump button shows while scrolled up', async () => {
  const { v } = await setup();
  const m = v.messagesEl;
  Object.defineProperty(m, 'scrollHeight', { value: 1000 }); Object.defineProperty(m, 'clientHeight', { value: 200 });
  const hidden = () => v.jumpBtn.classList.contains('vco-hidden');
  assert.ok(hidden());
  m.scrollTop = 100; m.dispatchEvent(new window.Event('scroll'));
  assert.ok(!hidden());
  v.scrollDown();
  assert.equal(m.scrollTop, 100, 'streaming does not pull you down');
  v.jumpBtn.onclick();
  assert.equal(m.scrollTop, 1000);
  assert.ok(hidden());
});

test('@ lists the last opened notes first, then the last changed', async () => {
  const { app, v } = await setup();
  app.metadataCache.fileToLinktext = (f) => f.basename;
  app.vault.getAbstractFileByPath('N4.md').stat.mtime = 50;
  app.workspace.getLastOpenFiles = () => ['N3.md', 'gone.md', 'N2.md'];
  assert.deepEqual(v.mentionItems().slice(0, 3).map((x) => x.label), ['N3', 'N2', 'N4']);
});

test('read_note continues where it was cut off', async () => {
  const { app, p } = await setup();
  p.settings.numCtx = 512; // 3,000 characters at a time
  const text = Array.from({ length: 700 }, (_, i) => `line ${i}`).join('\n');
  app.vault.read = async () => text;
  const vt = new VaultTools(p);
  let got = ''; let start; let parts = 0;
  do {
    const { result } = await vt.readNote({ path: 'N1.md', start });
    const m = /call read_note with start: (\d+)/.exec(result);
    got += result.replace(/^[\s\S]*?\n\n(\(From character \d+\)\n)?/, '').replace(/\n…\(cut off at[^\n]*$/, '');
    start = m ? Number(m[1]) : 0; parts++;
  } while (start);
  assert.equal(got, text);
  assert.equal(parts, 3);
  await assert.rejects(vt.readNote({ path: 'N1.md', start: 1e6 }), /has only/);
});

test('chat history search finds what was said, and shows where', async () => {
  const { p } = await setup();
  const chat = (id, title, ...texts) => p.chats.save({ id, title, transcript: texts.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text })) });
  await chat('a', 'Shaders', 'How do I bake it?', '<think>secret plan</think>Use a Render Target and bake once.');
  await chat('b', 'Other', 'hello', 'hi');
  const find = async (q) => (await p.chats.searchText(q, await p.chats.list())).map((x) => [x.chat.id, x.snippet]);
  assert.deepEqual((await find('')).map((x) => x[0]), ['b', 'a']);
  assert.deepEqual(await find('shad'), [['a', '']]);
  const [[id, snippet]] = await find('shaders render target');
  assert.equal(id, 'a'); assert.match(snippet, /Use a Render Target/);
  assert.deepEqual(await find('secret'), [], 'not the reasoning');
  await chat('b', 'Other', 'hello', 'render target too');
  assert.equal((await find('render target')).length, 2, 'a chat that went on is read again');
});

test('settings: sections stay open and the page stays put when it is redrawn', async () => {
  const { VaultChatSettingTab } = await import('../src/settings.js');
  const { p, app } = await setup();
  const tab = /** @type {any} */ (new VaultChatSettingTab(app, p));
  tab.containerEl = document.createElement('div');
  tab.renderAll = (el) => { for (const n of ['Models', 'Retrieval']) { el.createEl('h3', { text: n }); el.createDiv({ text: `${n} a` }); el.createDiv({ text: `${n} b` }); } };
  tab.display();
  const open = () => [...tab.containerEl.querySelectorAll('details')].map((d) => d.open);
  assert.deepEqual(open(), [true, false]);
  assert.equal(tab.containerEl.querySelectorAll('details')[1].querySelectorAll('.vco-section-body > div').length, 2);
  tab.containerEl.querySelectorAll('details')[1].open = true;
  await tick();
  tab.containerEl.scrollTop = 300;
  tab.display();
  assert.deepEqual(open(), [true, true]);
  assert.equal(tab.containerEl.scrollTop, 300);
  tab.hide(); tab.display();
  assert.equal(tab.containerEl.scrollTop, 0);
});

test('embedding requests keep the model loaded', async () => {
  const { OllamaProvider } = await import('../src/providers.js');
  const { p } = await setup();
  p.settings.keepAliveMinutes = 45;
  assert.deepEqual(OllamaProvider.prototype.keepAlive.call({ plugin: p }), { keep_alive: '45m' });
  p.settings.keepAliveMinutes = -1;
  assert.deepEqual(OllamaProvider.prototype.keepAlive.call({ plugin: p }), { keep_alive: -1 });
});
