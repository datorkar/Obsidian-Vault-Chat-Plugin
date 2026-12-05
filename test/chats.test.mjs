import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatStore, chatToMarkdown, chatTitle, slimSource, newChatId } from '../src/chats.js';
import { mentionAt, parseMentions, rankMentionItems, mentionText } from '../src/mentions.js';
import { fakeApp } from './support/fake-app.mjs';

const plugin = () => ({ app: fakeApp(), manifest: { dir: '.obsidian/plugins/vault-chat-ollama' } });

test('chatTitle and slimSource', () => {
  assert.equal(chatTitle('  What did @[[Acme]] decide\nabout pricing? '), 'What did Acme decide about pricing?');
  assert.ok(chatTitle('word '.repeat(40)).length <= 60);
  assert.equal(chatTitle(''), 'Untitled chat');
  assert.deepEqual(slimSource({ path: 'a.md', heading: '', text: 'long', score: 0.5, via: 'search' }), { path: 'a.md', via: 'search' });
  assert.match(newChatId(Date.parse('2026-02-03')), /^2026-02-03-[a-z0-9]+$/);
});

test('ChatStore saves, lists newest first, renames, prunes and removes', async () => {
  const store = new ChatStore(plugin());
  assert.deepEqual(await store.list(), []);
  await store.save({ id: 'a', title: 'First', created: 1, transcript: [{ role: 'user', text: 'q' }] });
  await new Promise((r) => setTimeout(r, 5));
  await store.save({ id: 'b', title: 'Second', created: 2, transcript: [] });
  assert.deepEqual((await store.list()).map((c) => c.id), ['b', 'a']);
  assert.equal((await store.list())[1].turns, 1);
  await store.rename('a', 'Renamed');
  assert.equal((await store.load('a')).title, 'Renamed');
  assert.equal((await store.list())[0].id, 'a');
  await store.save({ id: 'c', title: 'Third', transcript: [] }, 2);
  assert.deepEqual((await store.list()).map((c) => c.id).sort(), ['a', 'c']);
  await assert.rejects(store.load('b'));
  await store.remove('a');
  assert.deepEqual((await store.list()).map((c) => c.id), ['c']);
  assert.equal(store.path('../../evil'), '.obsidian/plugins/vault-chat-ollama/chats/evil.json');
});

test('chatToMarkdown writes questions, answers and cited sources', () => {
  const md = chatToMarkdown({
    title: 'Pricing', created: Date.parse('2026-01-02'), model: 'qwen3:8b',
    transcript: [
      { role: 'user', text: 'What did we decide?' },
      { role: 'assistant', text: '<think>hmm</think>We raised prices [1].', sources: [{ path: 'Work/Acme.md', heading: 'Decisions', kind: 'note' }, { url: 'https://x.com', title: 'X' }], cited: [1], actions: [{ kind: 'edit', label: 'Updated Acme.md' }] },
      { role: 'note', text: 'Undid: Updated Acme.md' },
    ],
  });
  assert.match(md, /^---\ntype: vault-chat\ncreated: 2026-01-02\nmodel: "qwen3:8b"\n---\n\n# Pricing\n/);
  assert.match(md, /## What did we decide\?\n\nWe raised prices \[1\]\./);
  assert.ok(!md.includes('hmm'));
  assert.match(md, /\*\*Sources\*\*\n1\. \[\[Work\/Acme#Decisions\]\]/);
  assert.ok(!md.includes('https://x.com'), 'uncited sources are left out');
  assert.match(md, /- ✏️ Updated Acme\.md/);
  assert.match(md, /\*Undid: Updated Acme\.md\*/);
});

test('mentionAt finds the @-word at the caret', () => {
  assert.deepEqual(mentionAt('ask @Acm', 8), { start: 4, query: 'Acm' });
  assert.deepEqual(mentionAt('@', 1), { start: 0, query: '' });
  assert.deepEqual(mentionAt('see @[[Big No', 13), { start: 4, query: 'Big No' });
  assert.equal(mentionAt('mail me@example.com', 19), null);
  assert.equal(mentionAt('done @x then', 12), null);
});

test('parseMentions finds notes and folders', () => {
  const r = parseMentions('Compare @[[Acme]] and @[[Globex|G]] in @Work/Clients/ please, @[[Acme#Pricing]]');
  assert.deepEqual(r.notes, ['Acme', 'Globex']);
  assert.deepEqual(r.folders, ['Work/Clients']);
  assert.deepEqual(parseMentions('mail me@example.com about @nothing'), { notes: [], folders: [] });
});

test('rankMentionItems and mentionText', () => {
  const items = [
    { label: 'Project plan', path: 'Work/Project plan.md', kind: 'note' },
    { label: 'Plans', path: 'Plans', kind: 'folder' },
    { label: 'Meeting', path: 'Work/Plan B/Meeting.md', kind: 'note' },
    { label: 'Other', path: 'Other.md', kind: 'note' },
  ];
  assert.deepEqual(rankMentionItems(items, 'plan').map((i) => i.label), ['Plans', 'Project plan', 'Meeting']);
  assert.equal(rankMentionItems(items, '').length, 4);
  assert.equal(mentionText(items[0]), '@[[Project plan]] ');
  assert.equal(mentionText(items[1]), '@Plans/ ');
});
