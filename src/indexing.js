import { loadPdfJs } from 'obsidian';
import { isImageExt } from './helpers.js';

/**
 * Merge hits that are consecutive chunks of the same file into one excerpt (removing the overlap
 * the chunker repeats), so the model gets fewer, more coherent excerpts. Keeps best-first order.
 */
export function mergeAdjacentHits(hits) {
  const byPath = new Map();
  hits.forEach((h, rank) => { if (!byPath.has(h.path)) byPath.set(h.path, []); byPath.get(h.path).push(Object.assign({ rank }, h)); });
  const out = [];
  for (const list of byPath.values()) {
    list.sort((a, b) => (a.idx ?? 0) - (b.idx ?? 0));
    let cur = null;
    for (const h of list) {
      if (cur && h.idx != null && cur.lastIdx != null && h.idx === cur.lastIdx + 1) {
        // Drop the overlap: the longest end of cur that the next chunk starts with.
        let ov = 0;
        for (let len = Math.min(400, cur.text.length, h.text.length); len > 20; len--) {
          if (cur.text.endsWith(h.text.slice(0, len))) { ov = len; break; }
        }
        cur.text = cur.text + '\n' + h.text.slice(ov).replace(/^\s+/, '');
        cur.lastIdx = h.idx;
        cur.rank = Math.min(cur.rank, h.rank);
        cur.score = Math.max(cur.score, h.score);
        if (h.heading && h.heading !== cur.heading) cur.heading = cur.heading || h.heading;
      } else {
        if (cur) out.push(cur);
        cur = Object.assign({}, h, { lastIdx: h.idx });
      }
    }
    if (cur) out.push(cur);
  }
  return out.sort((a, b) => a.rank - b.rank);
}

/** Extract text from a PDF with Obsidian's bundled pdf.js. Returns { pages: [text], numPages }. */
export async function extractPdfText(buf, { maxChars = Infinity } = {}) {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false });
  const doc = await task.promise;
  const pages = [];
  let total = 0;
  try {
    for (let i = 1; i <= doc.numPages && total < maxChars; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      let t = '';
      for (const it of tc.items) {
        if (typeof it.str !== 'string') continue;
        t += it.str;
        if (it.hasEOL) t += '\n';
        else if (it.str && !/\s$/.test(it.str)) t += ' ';
      }
      t = t.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      pages.push(t);
      total += t.length;
      if (page.cleanup) page.cleanup();
    }
  } finally {
    if (doc.destroy) await doc.destroy();
  }
  return { pages, numPages: doc.numPages };
}

/** True when the bytes start like a PDF file ("%PDF-"). */
export function isPdfBytes(buf) {
  if (!buf || !buf.byteLength) return false;
  const b = new Uint8Array(buf.slice(0, 5));
  return b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d;
}

/** PDFs with almost no extractable text are scans. */
export function pdfHasText(pages) {
  const chars = pages.join('').replace(/\s/g, '').length;
  return chars >= Math.max(20, pages.length * 10);
}

export function pdfPagesToMarkdown(pages) {
  return pages.map((t, i) => (t ? `## Page ${i + 1}\n\n${t}` : '')).filter(Boolean).join('\n\n');
}

export const KIND_LABEL = { note: 'Note', canvas: 'Canvas', pdf: 'PDF', image: 'Image', base: 'Base' };

/** The text a chunk is embedded as: what it is, where it's from, then the text itself. */
export function embedTextFor(prefix, kind, title, c) {
  return `${prefix}${KIND_LABEL[kind] || 'Note'}: ${title}${c.heading ? `\nSection: ${c.heading}` : ''}\n\n${c.text}`;
}

/** A note's frontmatter as one searchable chunk, or null when it has none. */
export function propertiesChunk(content) {
  const fm = stripFrontmatter(String(content || '')).frontmatter;
  const yaml = fm.replace(/^---\r?\n/, '').replace(/\r?\n---\r?\n?$/, '').trim();
  return yaml ? { heading: 'Properties', text: yaml.length > 1500 ? yaml.slice(0, 1500) + '…' : yaml } : null;
}

export const NAME_ONLY = '(name only)';

export function fileKind(file) {
  const ext = String(file.extension || '').toLowerCase();
  if (ext === 'md') return 'note';
  if (ext === 'canvas') return 'canvas';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'base') return 'base';
  if (isImageExt(ext)) return 'image';
  return null;
}

export function bytesToB64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function f32ToB64(vec) {
  const bytes = new Uint8Array(Float32Array.from(vec).buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function b64ToF32(b64) {
  const s = atob(b64);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

export function normalizeVec(v) {
  const out = Float32Array.from(v);
  let n = 0;
  for (let i = 0; i < out.length; i++) n += out[i] * out[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

export function dot(a, b) {
  let s = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) s += a[i] * b[i];
  return s;
}

/** Some embedding models expect task prefixes. */
export function embedPrefixes(model) {
  const m = (model || '').toLowerCase();
  if (m.includes('nomic')) return { doc: 'search_document: ', query: 'search_query: ' };
  if (m.includes('mxbai')) return { doc: '', query: 'Represent this sentence for searching relevant passages: ' };
  if (m.includes('snowflake-arctic')) return { doc: '', query: 'Represent this sentence for searching relevant passages: ' };
  return { doc: '', query: '' };
}

export function stripFrontmatter(text) {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  if (!m) return { body: text, frontmatter: '' };
  return { body: text.slice(m[0].length), frontmatter: m[0] };
}

/** Hard-split a string longer than `size`, with overlap. */
export function hardSplit(text, size, overlap) {
  const out = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const sp = text.lastIndexOf(' ', end);
      if (sp > start + size * 0.6) end = sp;
    }
    out.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return out.filter(Boolean);
}

/**
 * Split markdown into chunks that respect headings and paragraphs.
 * Returns [{ heading, text }].
 */
export function chunkMarkdown(text, size, overlap) {
  const { body } = stripFrontmatter(text);
  const lines = body.split(/\r?\n/);
  const sections = [];
  const stack = [];
  let cur = { heading: '', lines: [] };
  let inCode = false;

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inCode = !inCode;
    const h = !inCode && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      if (cur.lines.join('').trim()) sections.push(cur);
      const level = h[1].length;
      stack.length = Math.min(stack.length, level - 1);
      stack[level - 1] = h[2];
      cur = { heading: stack.filter(Boolean).join(' > '), lines: [line] };
    } else {
      cur.lines.push(line);
    }
  }
  if (cur.lines.join('').trim()) sections.push(cur);

  const chunks = [];
  for (const sec of sections) {
    const paras = sec.lines.join('\n').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    let buf = '';
    const flush = () => {
      if (buf.trim()) chunks.push({ heading: sec.heading, text: buf.trim() });
      buf = '';
    };
    // Pack units (paragraphs, or sentences of a huge paragraph) up to `size`. Each cut only
    // depends on nearby text, so an edit changes the chunks around it, not everything after it.
    const add = (unit, sep) => {
      if (buf && buf.length + unit.length + sep.length > size) {
        const tail = overlap > 0 ? buf.slice(-overlap) : '';
        flush();
        const sp = tail.indexOf(' ');
        buf = tail ? (sp >= 0 ? tail.slice(sp + 1) : tail).trimEnd() + sep : '';
      }
      buf += unit + sep;
    };
    for (const p of paras) {
      if (p.length <= size) { add(p, '\n\n'); continue; }
      // A huge paragraph: split at sentence ends and line breaks, hard-split only what's left.
      // It continues the current chunk, so a heading isn't left alone in a chunk of its own.
      for (const unit of p.split(/(?<=[.!?…。！？])\s+|\n+/).filter(Boolean)) {
        if (unit.length > size) { flush(); for (const piece of hardSplit(unit, size, overlap)) chunks.push({ heading: sec.heading, text: piece }); } else add(unit, ' ');
      }
      if (buf.endsWith(' ')) buf = buf.trimEnd() + '\n\n';
    }
    flush();
  }
  return chunks;
}
