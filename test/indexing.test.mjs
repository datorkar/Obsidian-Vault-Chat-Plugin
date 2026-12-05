import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeAdjacentHits, isPdfBytes, pdfHasText, pdfPagesToMarkdown, embedTextFor, propertiesChunk, fileKind,
  bytesToB64, f32ToB64, b64ToF32, normalizeVec, dot, embedPrefixes, stripFrontmatter, hardSplit, chunkMarkdown,
} from '../src/indexing.js';

test('stripFrontmatter and propertiesChunk', () => {
  const t = '---\ntags: [a]\nstatus: done\n---\n# Title\nBody';
  assert.equal(stripFrontmatter(t).body, '# Title\nBody');
  assert.deepEqual(propertiesChunk(t), { heading: 'Properties', text: 'tags: [a]\nstatus: done' });
  assert.equal(propertiesChunk('# no fm'), null);
});

test('chunkMarkdown keeps heading paths and respects size', () => {
  const md = '# A\nintro\n\n## B\n' + 'word '.repeat(400) + '\n\n## C\nlast';
  const chunks = chunkMarkdown(md, 300, 50);
  assert.equal(chunks[0].heading, 'A');
  assert.ok(chunks.some((c) => c.heading === 'A > B'));
  assert.equal(chunks[chunks.length - 1].heading, 'A > C');
  for (const c of chunks) assert.ok(c.text.length <= 300 + 50, `chunk too long: ${c.text.length}`);
});

test('chunkMarkdown ignores headings inside code fences', () => {
  const chunks = chunkMarkdown('# Real\n```\n# not a heading\n```\n', 1000, 0);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].heading, 'Real');
});

test('chunkMarkdown: an edit only changes nearby chunks', () => {
  const paras = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ` + 'lorem ipsum '.repeat(10));
  const a = chunkMarkdown(paras.join('\n\n'), 400, 60).map((c) => c.text);
  paras[35] += ' changed';
  const b = chunkMarkdown(paras.join('\n\n'), 400, 60).map((c) => c.text);
  const same = a.filter((t) => b.includes(t)).length;
  assert.ok(same >= a.length - 3, `${same} of ${a.length} chunks unchanged`);
});

test('hardSplit splits long text at spaces with overlap', () => {
  const parts = hardSplit('abc '.repeat(100), 50, 10);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 50);
});

test('mergeAdjacentHits joins consecutive chunks and drops the overlap', () => {
  const hits = [
    { path: 'a.md', idx: 1, text: 'shared overlap sentence and then more', score: 0.9 },
    { path: 'b.md', idx: 0, text: 'other', score: 0.8 },
    { path: 'a.md', idx: 0, text: 'first part. shared overlap sentence', score: 0.7 },
  ];
  const out = mergeAdjacentHits(hits);
  assert.equal(out.length, 2);
  assert.equal(out[0].path, 'a.md');
  assert.equal(out[0].text, 'first part. shared overlap sentence\nand then more');
  assert.equal(out[0].score, 0.9);
});

test('vectors: normalize, dot, base64 round trip', () => {
  const v = normalizeVec([3, 4]);
  assert.ok(Math.abs(v[0] - 0.6) < 1e-6 && Math.abs(v[1] - 0.8) < 1e-6);
  assert.ok(Math.abs(dot(v, v) - 1) < 1e-6);
  assert.deepEqual([...b64ToF32(f32ToB64(v))], [...v]);
  assert.equal(bytesToB64(new Uint8Array([104, 105])), 'aGk=');
});

test('pdf helpers', () => {
  assert.ok(isPdfBytes(new TextEncoder().encode('%PDF-1.7').buffer));
  assert.ok(!isPdfBytes(new TextEncoder().encode('hello').buffer));
  assert.ok(!pdfHasText(['', ' ', '']));
  assert.ok(pdfHasText(['A page with plenty of extractable text on it.']));
  assert.equal(pdfPagesToMarkdown(['one', '', 'three']), '## Page 1\n\none\n\n## Page 3\n\nthree');
});

test('fileKind, embedPrefixes, embedTextFor', () => {
  assert.equal(fileKind({ extension: 'MD' }), 'note');
  assert.equal(fileKind({ extension: 'jpg' }), 'image');
  assert.equal(fileKind({ extension: 'txt' }), null);
  assert.equal(embedPrefixes('nomic-embed-text').query, 'search_query: ');
  assert.equal(embedPrefixes('bge-m3').query, '');
  assert.equal(embedTextFor('p: ', 'pdf', 'X.pdf', { heading: 'H', text: 'T' }), 'p: PDF: X.pdf\nSection: H\n\nT');
});
