import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './support/dom.mjs';
import { latestQueue, splitBlocks, needsWholeRender, BlockRenderer } from '../src/stream-render.js';
import { settingsToSave } from '../src/helpers.js';

before(() => installDom());

const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));

test('latestQueue: one job at a time, always the newest value', async () => {
  let running = 0; let maxRunning = 0;
  const done = [];
  const q = latestQueue(async (v) => {
    running++; maxRunning = Math.max(maxRunning, running);
    await tick(10);
    done.push(v);
    running--;
  });
  q.request(1);
  await tick(2);
  q.request(2); q.request(3); q.request(4); // replaced before they could start
  await q.flush(5);
  assert.equal(maxRunning, 1, 'never overlapping');
  assert.deepEqual(done, [1, 5], 'outdated values are skipped');
  assert.equal(q.busy, false);
});

test('latestQueue: minGap spaces renders out, flush skips the gap', async () => {
  const starts = [];
  const q = latestQueue(() => { starts.push(Date.now()); }, { minGap: 40 });
  q.request('a');
  await tick(1);
  q.request('b');
  await q.idle();
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 35, `gap ${starts[1] - starts[0]} ms`);
  const t = Date.now();
  await q.flush('c');
  assert.ok(Date.now() - t < 30, 'final render right away');
});

test('splitBlocks: blank lines split, code fences and math blocks do not', () => {
  const md = 'Para one\nstill one\n\n```js\na\n\nb\n```\n\n$$\nx\n\ny\n$$\n\nLast';
  const { blocks, done } = splitBlocks(md);
  assert.deepEqual(blocks, ['Para one\nstill one', '```js\na\n\nb\n```', '$$\nx\n\ny\n$$', 'Last']);
  assert.equal(done, false);
  assert.deepEqual(splitBlocks('```\nopen fence\n\nstill code').blocks, ['```\nopen fence\n\nstill code']);
  assert.equal(splitBlocks('a\n\n').done, true);
});

test('needsWholeRender: footnotes, reference links, loose lists', () => {
  assert.ok(needsWholeRender('Text[^1]\n\n[^1]: note'));
  assert.ok(needsWholeRender('See [x][1]\n\n[1]: https://a.b'));
  assert.ok(needsWholeRender('- a\n\n- b'));
  assert.ok(!needsWholeRender('Plain **text**\n\n- a\n- b\n\nMore [link](x)'));
});

test('BlockRenderer: finished blocks render once, only the changed tail again', async () => {
  const el = document.createElement('div');
  const rendered = []; const disposed = [];
  const r = new BlockRenderer(el, async (src, box) => { rendered.push(src); box.textContent = src; return () => disposed.push(src); });
  await r.update('Hello');
  await r.update('Hello world');
  await r.update('Hello world\n\nSecond');
  await r.update('Hello world\n\nSecond block');
  assert.deepEqual(rendered, ['Hello', 'Hello world', 'Second', 'Second block']);
  assert.deepEqual([...el.children].map((c) => c.textContent), ['Hello world', 'Second block']);
  assert.deepEqual(disposed, ['Hello', 'Second'], 'replaced blocks are released');
  // An earlier block changed (e.g. tool markup hidden): it and everything after it are redone.
  rendered.length = 0;
  await r.update('Hi\n\nSecond block');
  assert.deepEqual(rendered, ['Hi', 'Second block']);
  assert.deepEqual([...el.children].map((c) => c.textContent), ['Hi', 'Second block']);
  // Same text: nothing rendered.
  rendered.length = 0;
  await r.update('Hi\n\nSecond block', { final: true });
  assert.deepEqual(rendered, []);
});

test('BlockRenderer: the final render of a footnoted answer is whole', async () => {
  const el = document.createElement('div');
  const rendered = [];
  const r = new BlockRenderer(el, async (src, box) => { rendered.push(src); box.textContent = src; });
  const md = 'Claim[^1]\n\n[^1]: Source';
  await r.update(md);
  await r.update(md, { final: true });
  assert.equal(el.children.length, 1);
  assert.equal(rendered.at(-1), md);
});

test('settingsToSave keeps only values that differ from the defaults', () => {
  const defaults = { a: 1, b: { x: true }, c: [], d: 'z' };
  assert.deepEqual(settingsToSave({ a: 1, b: { x: true }, c: [1], d: 'y', flag: true, u: undefined }, defaults), { c: [1], d: 'y', flag: true });
});
