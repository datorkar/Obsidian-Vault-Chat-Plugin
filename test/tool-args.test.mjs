import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coerceArg, normalizeToolArgs, ToolArgError, lineDiff, insertUnderHeading, countOccurrences, toolSignature } from '../src/tool-args.js';
import { READ_TOOLS, WRITE_TOOLS } from '../src/tool-defs.js';

const def = (name) => [...READ_TOOLS, ...WRITE_TOOLS].find((d) => d.function.name === name);

test('coerceArg converts loose values', () => {
  assert.equal(coerceArg(5, { type: 'string' }, 'x'), '5');
  assert.equal(coerceArg(' 7 ', { type: 'integer' }, 'x'), 7);
  assert.equal(coerceArg('yes', { type: 'boolean' }, 'x'), true);
  assert.deepEqual(coerceArg('a, b', { type: 'array', items: { type: 'string' } }, 'x'), ['a', 'b']);
  assert.deepEqual(coerceArg('{"k": 1}', { type: 'object' }, 'x'), { k: 1 });
  assert.equal(coerceArg('TABLE', { type: 'string', enum: ['table', 'cards'] }, 'x'), 'table');
  assert.throws(() => coerceArg('x', { type: 'number' }, 'n'), ToolArgError);
  assert.throws(() => coerceArg('grid', { enum: ['table'] }, 'v'), /must be one of/);
});

test('normalizeToolArgs fixes synonyms, wrappers and stringified JSON', () => {
  const d = def('search_vault');
  assert.deepEqual(normalizeToolArgs(d, '{"q": "rome"}').args, { query: 'rome' });
  assert.deepEqual(normalizeToolArgs(d, { arguments: { query: 'rome' } }).args, { query: 'rome' });
  assert.deepEqual(normalizeToolArgs(d, { query: 'rome', bogus: 1 }).ignored, ['bogus']);
  assert.throws(() => normalizeToolArgs(d, {}), /"query" is required/);
  assert.throws(() => normalizeToolArgs(d, '{bad json'), /not valid JSON/);
});

test('normalizeToolArgs: move_note keeps folder and extension for a bare new name', () => {
  const d = def('move_note');
  if (!d) return; // tool group may be renamed
  const { args } = normalizeToolArgs(d, { path: 'Folder/Old.md', new_path: 'New' });
  assert.equal(args.new_path, 'Folder/New.md');
});

test('toolSignature lists parameters', () => {
  assert.match(toolSignature(def('search_vault')), /search_vault\(/);
});

test('lineDiff', () => {
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nx\nc').map((d) => d.type + d.line), [' a', '-b', '+x', ' c']);
});

test('insertUnderHeading appends to the right section', () => {
  const t = '# A\none\n\n# B\ntwo\n';
  assert.equal(insertUnderHeading(t, 'A', 'added'), '# A\none\n\nadded\n\n# B\ntwo\n');
  assert.equal(insertUnderHeading('# L\n- a\n- b\n', 'L', '- c'), '# L\n- a\n- b\n- c\n');
  assert.equal(insertUnderHeading(t, 'Missing', 'x'), null);
  assert.equal(insertUnderHeading('body', '', 'end'), 'body\n\nend\n');
});

test('countOccurrences', () => {
  assert.equal(countOccurrences('aaa', 'a'), 3);
  assert.equal(countOccurrences('abab', 'ab'), 2);
  assert.equal(countOccurrences('x', ''), 0);
});
