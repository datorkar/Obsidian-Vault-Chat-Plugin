import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './support/dom.mjs';
import { fakeApp } from './support/fake-app.mjs';

let ChatView, VaultChatPlugin, ChatHistoryModal;
before(async () => {
  installDom();
  ({ ChatView } = await import('../src/chat-view.js'));
  ({ VaultChatPlugin } = await import('../src/plugin.js'));
  ({ ChatHistoryModal } = await import('../src/modals.js'));
});

async function setup() {
  const app = fakeApp({ files: { 'Work/Acme.md': { content: 'Acme notes' }, 'Work/Plan.md': { content: 'Plan' }, 'Home.md': { content: 'Home' } } });
  const folder = (path, children) => ({ path, name: path.split('/').pop(), children });
  app.vault.getRoot = () => folder('', [folder('Work', [])]);
  app.metadataCache.fileToLinktext = (f) => f.basename;
  app.workspace.on = () => ({});
  const created = [];
  app.vault.create = async (path, data) => { created.push({ path, data }); return { path }; };
  app.vault.createFolder = async () => {};
  app.workspace.openLinkText = () => {};
  const plugin = new VaultChatPlugin(app, { id: 'vault-chat-ollama', dir: '.obsidian/plugins/vault-chat-ollama' });
  await plugin.loadSettings();
  plugin.chats = new (await import('../src/chats.js')).ChatStore(plugin);
  plugin.index = { version: 2, embedModel: '', files: {}, imageDescs: {} };
  plugin.isConfigured = () => true;
  plugin.supportsThinking = async () => false;
  const view = new ChatView({ app }, plugin);
  view.app = app;
  document.body.appendChild(view.contentEl);
  await view.onOpen();
  return { app, plugin, view, created };
}

test('chat panel opens with history, export and new-chat buttons', async () => {
  const { view } = await setup();
  const labels = [...view.contentEl.querySelectorAll('.vco-header-buttons button')].map((b) => b.getAttribute('aria-label'));
  assert.deepEqual(labels, ['Chat history', 'Save chat as note', 'New chat']);
  assert.ok(view.contentEl.querySelector('.vco-input'));
});

test('@ shows matching notes and folders; Enter inserts the mention', async () => {
  const { view } = await setup();
  const input = view.inputEl;
  input.value = 'compare @Ac';
  input.setSelectionRange(11, 11);
  input.dispatchEvent(new window.Event('input'));
  const rows = [...view.mentionEl.querySelectorAll('.vco-mention-label')].map((r) => r.textContent);
  assert.deepEqual(rows, ['Acme']);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.equal(input.value, 'compare @[[Acme]] ');
  assert.ok(view.mentionEl.classList.contains('vco-hidden'));
  input.value = '@Wo'; input.setSelectionRange(3, 3);
  input.dispatchEvent(new window.Event('input'));
  assert.ok([...view.mentionEl.querySelectorAll('.vco-mention-label')].map((r) => r.textContent).includes('Work'));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(view.mention, null);
});

test('a saved chat reopens with its messages, citations and sources', async () => {
  const { plugin, view } = await setup();
  await plugin.chats.save({
    id: 'c1', title: 'Pricing', created: 1, history: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }],
    transcript: [
      { role: 'user', text: 'What did we decide?' },
      { role: 'assistant', text: 'We raised prices [1].', sources: [{ path: 'Work/Acme.md', kind: 'note', via: 'context' }], cited: [1], actions: [{ kind: 'read', label: 'Searched vault' }] },
      { role: 'note', text: 'Undone: something' },
    ],
  });
  await view.loadChat('c1');
  assert.equal(view.chatId, 'c1');
  assert.equal(view.history.length, 2);
  const msgs = view.messagesEl;
  assert.equal(msgs.querySelector('.vco-user .vco-body').textContent, 'What did we decide?');
  assert.ok(msgs.querySelector('.vco-cite'), 'citation linked');
  assert.match(msgs.querySelector('.vco-sources summary').textContent, /Sources \(1\)/);
  assert.ok(msgs.querySelector('.vco-saved-note'));
  // continuing the chat records into the same saved chat
  await view.recordExchange({ role: 'user', text: 'next' }, { role: 'assistant', text: 'ok' });
  assert.equal((await plugin.chats.load('c1')).transcript.length, 5);
  view.reset();
  assert.equal(view.chatId, null);
});

test('save chat as note and the history modal', async () => {
  const { plugin, view, created } = await setup();
  await view.recordExchange({ role: 'user', text: 'Hello there' }, { role: 'assistant', text: 'Hi!' });
  await view.exportChat();
  assert.equal(created.length, 1);
  assert.equal(created[0].path, 'Vault Chat/Hello there.md');
  const modal = new ChatHistoryModal(plugin.app, plugin, view);
  await modal.onOpen();
  const rows = modal.contentEl.querySelectorAll('.vco-history-row');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].classList.contains('is-current'));
});
