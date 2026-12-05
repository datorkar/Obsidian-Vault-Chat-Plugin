import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canvasCardLabel, canvasParentGroup, canvasToText, canvasGroupMembers, placeCanvasNode, boxesOverlap,
  revertCanvasChange, shortCanvasIds, findCanvasNode, textCardSize, canvasId, CARD_SIZE,
} from '../src/canvas.js';

const node = (id, type, x, y, w, h, extra = {}) => Object.assign({ id, type, x, y, width: w, height: h }, extra);

test('canvasCardLabel per card type', () => {
  assert.equal(canvasCardLabel({ type: 'text', text: '# Title\nmore' }), 'Title');
  assert.equal(canvasCardLabel({ type: 'file', file: 'Folder/Note.md' }), '[[Folder/Note]]');
  assert.equal(canvasCardLabel({ type: 'link', url: 'https://x' }), 'https://x');
  assert.equal(canvasCardLabel({ type: 'group' }), '(unnamed group)');
});

test('canvasParentGroup picks the smallest containing group', () => {
  const outer = node('o', 'group', 0, 0, 1000, 1000);
  const inner = node('i', 'group', 100, 100, 300, 300);
  const card = node('c', 'text', 150, 150, 100, 50);
  assert.equal(canvasParentGroup(card, [outer, inner]), inner);
  assert.equal(canvasParentGroup(node('x', 'text', 2000, 0, 10, 10), [outer, inner]), null);
  assert.deepEqual(canvasGroupMembers(outer, [outer, inner, card]), [inner, card]);
});

test('canvasToText renders groups, cards and connections', () => {
  const data = {
    nodes: [
      node('g1', 'group', 0, 0, 500, 500, { label: 'Ideas' }),
      node('a1', 'text', 10, 10, 100, 50, { text: '## Big idea\ndetail' }),
      node('b1', 'file', 900, 0, 100, 50, { file: 'Notes/Plan.md' }),
    ],
    edges: [{ id: 'e', fromNode: 'a1', toNode: 'b1', label: 'leads to' }],
  };
  const t = canvasToText(JSON.stringify(data), { ids: true });
  assert.match(t, /## Group: Ideas \[g1\]/);
  assert.match(t, /Text card \[a1\]:\n {2}\*\*Big idea\*\*/);
  assert.match(t, /## Cards outside groups\n\n- Note card \[b1\]: \[\[Notes\/Plan\]\]/);
  assert.match(t, /Big idea → \[\[Notes\/Plan\]\] \(leads to\)/);
  assert.equal(canvasToText('not json'), null);
  assert.equal(canvasToText('{}'), '');
});

test('placeCanvasNode finds a free spot next to a card', () => {
  const a = node('a', 'text', 0, 0, 200, 100);
  const blocker = node('b', 'text', 320, 0, 200, 100);
  const data = { nodes: [a, blocker] };
  const n = node('n', 'text', 0, 0, 200, 100);
  data.nodes.push(n);
  placeCanvasNode(data, n, { near: a, side: 'right' });
  assert.ok(!boxesOverlap(n, a) && !boxesOverlap(n, blocker), `overlaps at ${n.x},${n.y}`);
});

test('placeCanvasNode inside a group grows the group', () => {
  const g = node('g', 'group', 0, 0, 200, 200);
  const n = node('n', 'text', 0, 0, 400, 100);
  const data = { nodes: [g, n] };
  placeCanvasNode(data, n, { group: g });
  assert.ok(n.x >= g.x && n.y >= g.y && n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height);
});

test('revertCanvasChange undoes adds, edits and removals but keeps later user edits', () => {
  const before = { nodes: [node('a', 'text', 0, 0, 10, 10, { text: 'A' }), node('r', 'text', 50, 0, 10, 10, { text: 'R' })], edges: [] };
  const after = { nodes: [node('a', 'text', 0, 0, 10, 10, { text: 'A2' }), node('n', 'text', 99, 0, 10, 10, { text: 'N' })], edges: [] };
  const cur = JSON.parse(JSON.stringify(after));
  cur.nodes[1].x = 500; // the new card was moved by group fitting: still counts as untouched
  const n = revertCanvasChange(cur, before, after);
  assert.equal(n, 3);
  assert.deepEqual(cur.nodes.map((x) => [x.id, x.text]).sort(), [['a', 'A'], ['r', 'R']]);
  // A card the user edited since is left alone.
  const cur2 = JSON.parse(JSON.stringify(after)); cur2.nodes[0].text = 'user edit';
  revertCanvasChange(cur2, before, after);
  assert.equal(cur2.nodes.find((x) => x.id === 'a').text, 'user edit');
});

test('shortCanvasIds and findCanvasNode', () => {
  const nodes = [
    { id: 'abcdef1234', type: 'text', text: 'Hello world' },
    { id: 'abcdef9999', type: 'group', label: 'Todo' },
    { id: 'zzz', type: 'file', file: 'Notes/Plan.md' },
  ];
  const s = shortCanvasIds(nodes);
  assert.equal(s.get('abcdef1234'), 'abcdef1');
  assert.equal(s.get('zzz'), 'zzz');
  assert.equal(findCanvasNode(nodes, 'abcdef1').id, 'abcdef1234');
  assert.equal(findCanvasNode(nodes, 'todo').id, 'abcdef9999');
  assert.equal(findCanvasNode(nodes, 'hello world').id, 'abcdef1234');
  assert.equal(findCanvasNode(nodes, '[[Plan]]').id, 'zzz');
  assert.throws(() => findCanvasNode(nodes, 'abcdef'), /matches 2 items/);
  assert.throws(() => findCanvasNode(nodes, 'nope'), /No card "nope"/);
});

test('textCardSize stays within bounds and grows with text', () => {
  const small = textCardSize('hi');
  const big = textCardSize('word '.repeat(500));
  assert.ok(small.width >= CARD_SIZE.minW && small.height >= CARD_SIZE.minH);
  assert.ok(big.height > small.height && big.height <= CARD_SIZE.maxH && big.width <= CARD_SIZE.maxW);
});

test('canvasId is 16 hex chars and unique', () => {
  const a = canvasId(); const b = canvasId();
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.notEqual(a, b);
});
