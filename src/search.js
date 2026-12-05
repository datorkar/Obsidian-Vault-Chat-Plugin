/* ------------------------------ search ------------------------------ */
// Pure search building blocks (no Obsidian): keyword (BM25) scoring, vector scoring into typed
// arrays, rank fusion, link-graph boost, filters and score statistics. VaultChatPlugin.search wires
// them to the index.

/** Fold case and accents so "Café" matches "cafe". */
function fold(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
}

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}_'’.-]*[\p{L}\p{N}]|[\p{L}\p{N}]/gu;
const CJK_RE = /[぀-ヿ㐀-鿿가-힯]/;

/** Very light English stemming: enough to match plurals and common verb forms. */
export function stem(w) {
  if (w.length <= 4 || /\d/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 5) return w.slice(0, -3) + 'y';
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('ing') && w.length > 6) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 5) return w.slice(0, -2);
  if (w.endsWith('es') && /(ch|sh|x|z|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

/**
 * Words of a text for keyword search. Keeps identifiers whole ("UE5.4", "my_var", "C++" → "c"),
 * and also adds their parts ("BP_DoorActor" → "bp_dooractor", "bp", "door", "actor") so either
 * form matches. CJK text, which has no spaces, is indexed as character pairs.
 */
export function tokenize(text) {
  const out = [];
  const raw = String(text || '');
  for (const m of raw.matchAll(TOKEN_RE)) {
    const word = m[0];
    const f = fold(word).replace(/[’']/g, '');
    if (CJK_RE.test(f)) {
      const chars = [...f].filter((ch) => CJK_RE.test(ch));
      if (chars.length === 1) out.push(chars[0]);
      for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
      continue;
    }
    const whole = f.replace(/[.-]+$/, '');
    if (!whole) continue;
    out.push(stem(whole));
    // Parts of compound identifiers: snake_case, kebab-case, dotted, camelCase.
    const parts = word.split(/[_.\-’']+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).map(fold).filter((p) => p && p !== whole);
    if (parts.length > 1) for (const p of parts) out.push(stem(p));
  }
  return out;
}

/**
 * BM25 keyword index over documents (strings). Built once per index state; scoring is
 * proportional to the number of documents that contain a query term.
 */
export class Bm25Index {
  constructor(docs, { k1 = 1.2, b = 0.75 } = {}) {
    this.k1 = k1; this.b = b;
    this.n = docs.length;
    /** @type {Map<string, { docs: Int32Array | number[], tfs: Uint16Array | number[] }>} */
    this.postings = new Map();
    this.lengths = new Float32Array(this.n);
    let total = 0;
    const tmp = new Map();
    for (let d = 0; d < docs.length; d++) {
      const toks = tokenize(docs[d]);
      this.lengths[d] = toks.length;
      total += toks.length;
      const counts = new Map();
      for (const t of toks) counts.set(t, (counts.get(t) || 0) + 1);
      for (const [t, c] of counts) {
        let p = tmp.get(t);
        if (!p) tmp.set(t, (p = { docs: [], tfs: [] }));
        p.docs.push(d); p.tfs.push(Math.min(c, 65535));
      }
    }
    for (const [t, p] of tmp) this.postings.set(t, { docs: Int32Array.from(p.docs), tfs: Uint16Array.from(p.tfs) });
    this.avgLen = this.n ? total / this.n : 0;
  }

  idf(term) {
    const p = this.postings.get(term);
    const df = p ? p.docs.length : 0;
    return Math.log(1 + (this.n - df + 0.5) / (df + 0.5));
  }

  /**
   * Scores for every document (0 where no query term occurs). `mask` (optional) limits scoring
   * to documents where mask[d] is 1.
   */
  score(query, mask) {
    const scores = new Float32Array(this.n);
    const terms = [...new Set(tokenize(query))];
    const { k1, b, avgLen } = this;
    for (const t of terms) {
      const p = this.postings.get(t);
      if (!p) continue;
      const idf = this.idf(t);
      for (let i = 0; i < p.docs.length; i++) {
        const d = p.docs[i];
        if (mask && !mask[d]) continue;
        const tf = p.tfs[i];
        const norm = tf + k1 * (1 - b + (b * this.lengths[d]) / (avgLen || 1));
        scores[d] += idf * ((tf * (k1 + 1)) / norm);
      }
    }
    return scores;
  }

  /** How specific a query is for this index: the sum of its terms' idf (0 when no term is known). */
  queryWeight(query) {
    let w = 0;
    for (const t of new Set(tokenize(query))) if (this.postings.has(t)) w += this.idf(t);
    return w;
  }
}

/** Dot product of `q` with each vector (a list of Float32Arrays); masked-out rows get -Infinity. */
export function scoreVectors(q, vecs, mask) {
  const out = new Float32Array(vecs.length);
  const len = q.length;
  for (let r = 0; r < vecs.length; r++) {
    if (mask && !mask[r]) { out[r] = -Infinity; continue; }
    const v = vecs[r];
    if (!v) { out[r] = -Infinity; continue; }
    let s = 0;
    const n = Math.min(len, v.length);
    for (let i = 0; i < n; i++) s += q[i] * v[i];
    out[r] = s;
  }
  return out;
}

/**
 * Indices of the k largest scores, best first, skipping -Infinity (and 0 when `positiveOnly`).
 * A bounded min-heap: O(n log k), no full sort.
 */
export function topK(scores, k, { positiveOnly = false } = {}) {
  if (k <= 0) return [];
  const heap = []; // [score, index], min at heap[0]
  const less = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] > b[1]);
  const up = (i) => { while (i > 0) { const p = (i - 1) >> 1; if (less(heap[i], heap[p])) { [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; } else break; } };
  const down = (i) => {
    for (;;) {
      const l = 2 * i + 1; const r = l + 1; let m = i;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === i) break;
      [heap[i], heap[m]] = [heap[m], heap[i]]; i = m;
    }
  };
  for (let i = 0; i < scores.length; i++) {
    const s = scores[i];
    if (s === -Infinity || Number.isNaN(s) || (positiveOnly && s <= 0)) continue;
    const item = [s, i];
    if (heap.length < k) { heap.push(item); up(heap.length - 1); } else if (less(heap[0], item)) { heap[0] = item; down(0); }
  }
  return heap.sort((a, b) => b[0] - a[0] || a[1] - b[1]).map((x) => x[1]);
}

/**
 * Median and robust spread (MAD × 1.4826) of the finite scores, plus a z(score) function: how far
 * a score sits above the typical chunk. Robust statistics so a handful of strong matches doesn't
 * drag the baseline up and hide itself.
 */
export function scoreStats(scores) {
  const finite = Float32Array.from(scores).filter((x) => Number.isFinite(x)).sort();
  const n = finite.length;
  if (!n) return { n: 0, median: 0, spread: 0, best: 0, z: () => 0 };
  const median = finite[Math.floor(n / 2)];
  const dev = finite.map((x) => Math.abs(x - median)).sort();
  const spread = 1.4826 * dev[Math.floor(n / 2)] || 0;
  const best = finite[n - 1];
  const z = (score) => (spread > 1e-6 ? (score - median) / spread : 0);
  return { n, median, spread, best, z };
}

/**
 * Reciprocal-rank fusion of several best-first lists of ids. `weights` per list (default 1).
 * Returns Map id → fused score.
 */
export function rrf(lists, { k = 60, weights = [] } = {}) {
  const out = new Map();
  lists.forEach((list, li) => {
    const w = weights[li] == null ? 1 : weights[li];
    list.forEach((id, rank) => out.set(id, (out.get(id) || 0) + w / (k + rank + 1)));
  });
  return out;
}

/**
 * Files linked to or from the given files, via Obsidian's resolvedLinks
 * ({ source: { target: count } }). Returns Set of paths, excluding the seeds themselves.
 */
export function linkNeighbors(seeds, resolvedLinks) {
  const seedSet = new Set(seeds);
  const out = new Set();
  for (const s of seedSet) for (const t of Object.keys((resolvedLinks && resolvedLinks[s]) || {})) out.add(t);
  for (const [src, targets] of Object.entries(resolvedLinks || {})) {
    if (!targets) continue;
    for (const s of seedSet) if (targets[s]) { out.add(src); break; }
  }
  for (const s of seedSet) out.delete(s);
  return out;
}

/** Parse a date filter: "2024-05-01", "7d", "2w", "3m", "1y" (ago), "today", "yesterday". Returns ms or null. */
export function parseDateFilter(v, now = Date.now()) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim().toLowerCase();
  const day = 86400000;
  if (s === 'today') { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }
  if (s === 'yesterday') { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime() - day; }
  const rel = /^(\d+)\s*(d|day|days|w|week|weeks|m|month|months|y|year|years)( ago)?$/.exec(s);
  if (rel) {
    const n = Number(rel[1]); const u = rel[2][0];
    return now - n * (u === 'd' ? day : u === 'w' ? 7 * day : u === 'm' ? 30 * day : 365 * day);
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/**
 * Normalize search filters given by the model or the user. Returns null when there are none.
 * folder: path prefix (or list); tag: "#tag" or "tag" (or list, all must match); after/before:
 * dates (see parseDateFilter) compared with the file's modified time, or with a date property
 * when `dateProperty` is set; property: { name: value } (value "*" = has the property);
 * kind: note | canvas | pdf | image | base.
 */
export function normalizeFilters(f, now = Date.now()) {
  if (!f || typeof f !== 'object') return null;
  const list = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean);
  const out = {
    folders: list(f.folder || f.folders).map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean),
    tags: list(f.tag || f.tags).map((t) => t.replace(/^#/, '').toLowerCase()),
    kinds: list(f.kind || f.kinds).map((k) => k.toLowerCase()),
    after: parseDateFilter(f.after, now),
    before: parseDateFilter(f.before, now),
    dateProperty: f.dateProperty ? String(f.dateProperty) : '',
    properties: f.property && typeof f.property === 'object' && !Array.isArray(f.property) ? f.property : null,
  };
  const any = out.folders.length || out.tags.length || out.kinds.length || out.after != null || out.before != null || out.properties;
  return any ? out : null;
}

/**
 * Does a file pass the filters? `info` = { path, kind, mtime, tags: [lowercase, without #],
 * frontmatter: {} }.
 */
export function matchesFilters(info, f) {
  if (!f) return true;
  if (f.folders.length && !f.folders.some((p) => info.path === p || info.path.startsWith(p + '/'))) return false;
  if (f.kinds.length && !f.kinds.includes(info.kind || 'note')) return false;
  if (f.tags.length) {
    const tags = info.tags || [];
    // Nested tags: #project matches #project/alpha.
    if (!f.tags.every((t) => tags.some((x) => x === t || x.startsWith(t + '/')))) return false;
  }
  if (f.after != null || f.before != null) {
    let t = info.mtime;
    if (f.dateProperty) {
      const v = info.frontmatter && info.frontmatter[f.dateProperty];
      t = v == null ? NaN : Date.parse(String(v));
    }
    if (!Number.isFinite(t)) return false;
    if (f.after != null && t < f.after) return false;
    if (f.before != null && t > f.before) return false;
  }
  if (f.properties) {
    const fm = info.frontmatter || {};
    for (const [k, want] of Object.entries(f.properties)) {
      const have = fm[k];
      if (want === '*' || want === true) { if (have == null || have === false) return false; continue; }
      const vals = (Array.isArray(have) ? have : [have]).map((x) => fold(String(x == null ? '' : x)).replace(/^\[\[|\]\]$/g, ''));
      const wants = (Array.isArray(want) ? want : [want]).map((x) => fold(String(x)));
      if (!wants.some((w) => vals.includes(w))) return false;
    }
  }
  return true;
}

/**
 * Combine vector and keyword results into one ranking.
 * - vec: Float32Array of cosine scores per chunk (-Infinity = filtered out)
 * - kw: Float32Array of BM25 scores per chunk (0 = no match)
 * - relevance: 'strict' | 'balanced' | 'off' — which vector matches are good enough (z-score
 *   against the whole vault and closeness to the best match, as before keyword search existed)
 * - kwWeight: weight of the keyword list in the fusion (0 = vector only)
 * - pathOf(i), neighbors: link-graph boost for chunks of files linked to the top files
 * Returns { ids (best first, length ≤ limit), fused: Map, stats }.
 */
export function fuseRankings({ vec, kw, relevance = 'off', kwWeight = 1, limit = 50, pathOf, linkGraph, linkBoost = 0 }) {
  const stats = scoreStats(vec);
  const pool = Math.max(limit, 50);
  const vecTop = topK(vec, pool);
  let vecKeep = vecTop;
  if (relevance !== 'off' && vecTop.length) {
    const cfg = relevance === 'strict' ? { z: 3.5, margin: 0.08 } : { z: 2.5, margin: 0.15 };
    const best = vec[vecTop[0]];
    // In tiny vaults the statistics mean little; rely on closeness to the best match only.
    vecKeep = vecTop.filter((i) => vec[i] >= best - cfg.margin && (stats.n < 30 || stats.z(vec[i]) >= cfg.z));
    // Safety net: if nothing passes but the best match still clearly stands out, keep just that one.
    if (!vecKeep.length && stats.n >= 30 && stats.z(best) >= 2) vecKeep = [vecTop[0]];
  }
  let kwKeep = [];
  if (kw && kwWeight > 0) {
    const kwTop = topK(kw, pool, { positiveOnly: true });
    if (kwTop.length) {
      const bestKw = kw[kwTop[0]];
      // Keyword matches count when they're close to the best keyword match; with relevance on,
      // also only when the match is strong enough to mean something (rare terms, several hits).
      const floor = relevance === 'strict' ? 0.7 : relevance === 'balanced' ? 0.5 : 0;
      kwKeep = kwTop.filter((i) => kw[i] >= bestKw * floor);
    }
  }
  const fused = rrf([vecKeep, kwKeep], { weights: [1, kwWeight] });
  if (linkBoost > 0 && pathOf && linkGraph && fused.size) {
    const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]);
    const seeds = [...new Set(ranked.slice(0, 3).map(([i]) => pathOf(i)))];
    const near = linkNeighbors(seeds, linkGraph);
    if (near.size) for (const [i, s] of fused) if (near.has(pathOf(i))) fused.set(i, s + linkBoost / 61);
  }
  const ids = [...fused.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([i]) => i).slice(0, limit);
  return { ids, fused, stats };
}

/* ------------------------------ index storage ------------------------------ */
// Vectors are saved in index.bin next to index.json: a 24-byte header, then for int8 one float32
// scale per row followed by the int8 rows, or for float32 the rows themselves.

const MAGIC = 0x31494356; // "VCI1" little-endian

/** Encode vectors (all of length `dims`) to an ArrayBuffer. quant: 'int8' | 'f32'. `token` ties it to index.json. */
export function encodeVectors(vecs, dims, quant, token) {
  const rows = vecs.length;
  const header = 24;
  const isInt8 = quant === 'int8';
  const size = header + (isInt8 ? rows * 4 + rows * dims : rows * dims * 4);
  const buf = new ArrayBuffer(Math.ceil(size / 4) * 4);
  const dv = new DataView(buf);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, rows, true);
  dv.setUint32(8, dims, true);
  dv.setUint32(12, isInt8 ? 1 : 0, true);
  dv.setUint32(16, token >>> 0, true);
  if (isInt8) {
    const scales = new Float32Array(buf, header, rows);
    const data = new Int8Array(buf, header + rows * 4, rows * dims);
    for (let r = 0; r < rows; r++) {
      const v = vecs[r];
      let max = 0;
      for (let i = 0; i < dims; i++) { const a = Math.abs(v[i] || 0); if (a > max) max = a; }
      const scale = max / 127 || 1;
      scales[r] = scale;
      const o = r * dims;
      for (let i = 0; i < dims; i++) data[o + i] = Math.max(-127, Math.min(127, Math.round((v[i] || 0) / scale)));
    }
  } else {
    const data = new Float32Array(buf, header, rows * dims);
    for (let r = 0; r < rows; r++) data.set(vecs[r].subarray ? vecs[r].subarray(0, dims) : vecs[r].slice(0, dims), r * dims);
  }
  return buf;
}

/** Decode index.bin. Returns { rows: Float32Array[] (views into one buffer), dims, quant, token } or throws. */
export function decodeVectors(buf) {
  if (!buf || buf.byteLength < 24) throw new Error('index.bin is empty or truncated');
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('index.bin has an unknown format');
  const rows = dv.getUint32(4, true);
  const dims = dv.getUint32(8, true);
  const isInt8 = dv.getUint32(12, true) === 1;
  const token = dv.getUint32(16, true);
  const header = 24;
  const need = header + (isInt8 ? rows * 4 + rows * dims : rows * dims * 4);
  if (buf.byteLength < need) throw new Error('index.bin is truncated');
  const all = new Float32Array(rows * dims);
  if (isInt8) {
    const scales = new Float32Array(buf, header, rows);
    const data = new Int8Array(buf, header + rows * 4, rows * dims);
    for (let r = 0; r < rows; r++) {
      const s = scales[r]; const o = r * dims;
      let n = 0;
      for (let i = 0; i < dims; i++) { const x = data[o + i] * s; all[o + i] = x; n += x * x; }
      // Re-normalize: quantization nudges the length a little; cosine needs unit vectors.
      n = Math.sqrt(n) || 1;
      if (Math.abs(n - 1) > 1e-6) for (let i = 0; i < dims; i++) all[o + i] /= n;
    }
  } else {
    all.set(new Float32Array(buf, header, rows * dims));
  }
  const out = new Array(rows);
  for (let r = 0; r < rows; r++) out[r] = all.subarray(r * dims, (r + 1) * dims);
  return { rows: out, dims, quant: isInt8 ? 'int8' : 'f32', token };
}
