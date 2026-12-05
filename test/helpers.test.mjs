import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SourceRegister, citedNumbers, wordsOf, likelyUsed, looksLikeEditRequest, claimsChange, matchBrace,
  parseTextToolCalls, hideToolMarkup, estimateTokens, validateBase, splitThinking, isImageExt,
} from '../src/helpers.js';

test('SourceRegister numbers each source once', () => {
  const r = new SourceRegister();
  assert.equal(r.add({ path: 'a.md', heading: 'H' }), 1);
  assert.equal(r.add({ path: 'b.md' }), 2);
  assert.equal(r.add({ path: 'a.md', heading: 'H', via: 'search' }), 1);
  assert.equal(r.add({ path: 'a.md', via: 'read' }), 3, 'a whole-note read is its own source');
  assert.equal(r.add({ url: 'https://x', via: 'web' }), 4);
  assert.equal(r.add({ url: 'https://x', via: 'webpage' }), 5);
  assert.equal(r.get(2).path, 'b.md');
  assert.equal(r.get(99), null);
});

test('citedNumbers handles lists and ranges', () => {
  assert.deepEqual(citedNumbers('See [1] and [2][3].').sort(), [1, 2, 3]);
  assert.deepEqual(citedNumbers('[1, 4]').sort(), [1, 4]);
  assert.deepEqual(citedNumbers('[2-4]').sort(), [2, 3, 4]);
  assert.deepEqual(citedNumbers('no cites [x]'), []);
});

test('wordsOf drops stopwords, short words and numbers', () => {
  assert.deepEqual([...wordsOf('The quick brown fox 2024 over these lazy dogs')].sort(), ['brown', 'dogs', 'lazy', 'quick']);
});

test('likelyUsed finds the excerpt an answer is based on', () => {
  const r = new SourceRegister();
  r.add({ path: 'a.md', text: 'Photosynthesis converts sunlight carbon dioxide water into glucose oxygen' });
  r.add({ path: 'b.md', text: 'Medieval castles had moats drawbridges towers' });
  assert.deepEqual(likelyUsed('Plants use sunlight, water and carbon dioxide to make glucose.', r), [1]);
  assert.deepEqual(likelyUsed('ok', r), []);
});

test('edit-request and change-claim heuristics', () => {
  assert.ok(looksLikeEditRequest('please add a task to my todo'));
  assert.ok(!looksLikeEditRequest('what is in my notes about Rome?'));
  assert.ok(claimsChange("I've added the section."));
  assert.ok(claimsChange('The note has been updated.'));
  assert.ok(!claimsChange('You could add a section.'));
});

test('matchBrace respects strings', () => {
  const s = '{"a": "}", "b": [1, {"c": 2}]} tail';
  assert.equal(matchBrace(s, 0), s.indexOf(' tail') - 1);
  assert.equal(matchBrace('{"open": 1', 0), -1);
});

test('parseTextToolCalls recognises the common formats', () => {
  const names = ['search_vault', 'read_note'];
  const cases = [
    '<tool_call>{"name": "search_vault", "arguments": {"query": "x"}}</tool_call>',
    '[TOOL_CALLS][{"name": "search_vault", "arguments": {"query": "x"}}]',
    '<|python_tag|>{"name": "search_vault", "parameters": {"query": "x"}}',
    '```json\n{"name": "search_vault", "arguments": "{\\"query\\": \\"x\\"}"}\n```',
    'search_vault({"query": "x"})',
    '{"function": {"name": "search_vault", "arguments": {"query": "x"}}, "id": "c1"}',
  ];
  for (const c of cases) {
    const { calls, text } = parseTextToolCalls(`Let me look. ${c}`, names);
    assert.equal(calls.length, 1, c);
    assert.equal(calls[0].function.name, 'search_vault');
    assert.deepEqual(calls[0].function.arguments, { query: 'x' });
    assert.equal(text, 'Let me look.', c);
  }
});

test('parseTextToolCalls ignores unknown tools, plain JSON and thinking', () => {
  assert.equal(parseTextToolCalls('{"name": "rm_rf", "arguments": {}}', ['read_note']).calls.length, 0);
  assert.equal(parseTextToolCalls('Data: {"a": 1}', ['read_note']).calls.length, 0);
  assert.equal(parseTextToolCalls('<think>{"name": "read_note", "arguments": {"path": "a"}}</think>Answer', ['read_note']).calls.length, 0);
  const two = parseTextToolCalls('{"name": "read_note", "arguments": {"path": "a"}} {"name": "read_note", "arguments": {"path": "b"}}', ['read_note']);
  assert.deepEqual(two.calls.map((c) => c.function.arguments.path), ['a', 'b']);
});

test('hideToolMarkup hides partial tool calls while streaming', () => {
  assert.equal(hideToolMarkup('Hi <tool_call>{"name": "x"'), 'Hi ');
  assert.equal(hideToolMarkup('Hi [TOOL_CALLS][{"na'), 'Hi ');
});

test('estimateTokens is roughly chars / 3.5', () => {
  const n = estimateTokens([{ content: 'x'.repeat(330) }], null);
  assert.equal(n, Math.ceil(350 / 3.5));
  assert.ok(estimateTokens([{ content: '', images: ['a'] }]) > 500);
});

test('validateBase catches common mistakes', () => {
  assert.doesNotThrow(() => validateBase({ filters: { and: ['file.hasTag("x")'] }, formulas: { f: '1' }, views: [{ type: 'table', name: 'T', order: ['formula.f'] }] }));
  assert.throws(() => validateBase({ view: [] }), /Unknown top-level key/);
  assert.throws(() => validateBase({ filters: { and: 'x' } }), /must be a list/);
  assert.throws(() => validateBase({ filters: { and: [], or: [] } }), /exactly one/);
  assert.throws(() => validateBase({ views: [{ name: 'x' }] }), /needs a type/);
  assert.throws(() => validateBase({ views: [{ type: 'table', name: 'x', order: ['formula.nope'] }] }), /no formula named "nope"/);
});

test('splitThinking separates reasoning, including an open block', () => {
  assert.deepEqual(splitThinking('<think>hmm</think>Answer'), { thinking: [{ text: 'hmm', done: true }], rest: 'Answer' });
  assert.deepEqual(splitThinking('<think>still going'), { thinking: [{ text: 'still going', done: false }], rest: '' });
});

test('isImageExt', () => {
  assert.ok(isImageExt('PNG'));
  assert.ok(!isImageExt('gif'));
});
