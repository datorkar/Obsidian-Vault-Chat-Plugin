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
    // Fast path: plain lowercase ASCII words (most of any text).
    if (/^[a-z0-9]+$/.test(word)) { out.push(stem(word)); continue; }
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
    if (!/[_.\-’']|[a-z0-9][A-Z]|[A-Z]{2}[a-z]/.test(word)) continue;
    const parts = word.split(/[_.\-’']+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).map(fold).filter((p) => p && p !== whole);
    if (parts.length > 1) for (const p of parts) out.push(stem(p));
  }
  return out;
}

/** Term counts of a text, as used by Bm25Index: [Map term → count, length]. */
export function termCounts(text) {
  const toks = tokenize(text);
  const counts = new Map();
  for (const t of toks) counts.set(t, (counts.get(t) || 0) + 1);
  return [counts, toks.length];
}

/**
 * BM25 keyword index, updated in place: documents are added and removed by key (any value, e.g.
 * a chunk object), so a change to one note doesn't mean re-tokenizing the vault. Scores come
 * back in the order set with setOrder (or insertion order for `new Bm25Index(texts)`).
 *
 * Memory: terms are interned to ids; each term's postings are one flat array of
 * [slot, count, slot, count, …]; each document keeps only an Int32Array of its term ids (to keep
 * document frequencies exact on removal). Removed documents leave dead slots that are skipped
 * and cleaned out once they make up a quarter of the slots.
 */
export class Bm25Index {
  /** @param {string[]} [docs] texts, keyed 0..n-1 */
  constructor(docs = [], { k1 = 1.2, b = 0.75 } = {}) {
    this.k1 = k1; this.b = b;
    /** @type {Map<string, number>} */ this.termIds = new Map();
    /** @type {number[][]} */ this.postings = [];
    /** @type {number[]} */ this.df = [];
    /** @type {any[]} */ this.slotKey = [];
    /** @type {number[]} */ this.slotLen = []; // -1 = removed
    /** @type {(Int32Array | null)[]} */ this.slotTerms = [];
    /** @type {Map<any, number>} */ this.slotOf = new Map();
    this.totalLen = 0;
    this.dead = 0;
    docs.forEach((t, i) => this.add(i, t));
    this.setOrder(docs.map((_, i) => i));
  }

  get n() { return this.slotOf.size; }
  get avgLen() { return this.n ? this.totalLen / this.n : 0; }
  has(key) { return this.slotOf.has(key); }

  /** Add (or replace) a document: its text, or [counts, length] from termCounts. */
  add(key, text) {
    if (this.slotOf.has(key)) this.remove(key);
    const [counts, len] = typeof text === 'string' ? termCounts(text) : text;
    const slot = this.slotKey.length;
    const ids = new Int32Array(counts.size);
    let j = 0;
    for (const [t, c] of counts) {
      let id = this.termIds.get(t);
      if (id === undefined) { id = this.postings.length; this.termIds.set(t, id); this.postings.push([]); this.df.push(0); }
      this.postings[id].push(slot, Math.min(c, 65535));
      this.df[id]++;
      ids[j++] = id;
    }
    this.slotKey.push(key); this.slotLen.push(len); this.slotTerms.push(ids);
    this.slotOf.set(key, slot);
    this.totalLen += len;
    this.posOfSlot = null;
  }

  remove(key) {
    const slot = this.slotOf.get(key);
    if (slot === undefined) return;
    for (const id of this.slotTerms[slot]) this.df[id]--;
    this.totalLen -= this.slotLen[slot];
    this.slotLen[slot] = -1; this.slotKey[slot] = undefined; this.slotTerms[slot] = null;
    this.slotOf.delete(key);
    this.dead++;
    if (this.dead > 1000 && this.dead > this.slotKey.length / 4) this.compact();
  }

  /** Drop dead slots: renumber the live ones and filter every posting list. */
  compact() {
    const remap = new Int32Array(this.slotKey.length).fill(-1);
    const keys = []; const lens = []; const terms = [];
    for (let s = 0; s < this.slotKey.length; s++) {
      if (this.slotLen[s] < 0) continue;
      remap[s] = keys.length;
      keys.push(this.slotKey[s]); lens.push(this.slotLen[s]); terms.push(this.slotTerms[s]);
    }
    for (let id = 0; id < this.postings.length; id++) {
      const p = this.postings[id];
      const q = [];
      for (let i = 0; i < p.length; i += 2) { const ns = remap[p[i]]; if (ns >= 0) q.push(ns, p[i + 1]); }
      this.postings[id] = q;
    }
    this.slotKey = keys; this.slotLen = lens; this.slotTerms = terms;
    this.slotOf = new Map(keys.map((k, i) => [k, i]));
    this.dead = 0;
    this.posOfSlot = null;
  }

  /** The keys in the order scores are returned (e.g. the flat chunk list). */
  setOrder(keys) {
    this.order = keys;
    this.posOfSlot = null;
  }

  positions() {
    if (!this.posOfSlot || this.posOfSlot.length !== this.slotKey.length) {
      const pos = new Int32Array(this.slotKey.length).fill(-1);
      this.order.forEach((k, i) => { const s = this.slotOf.get(k); if (s !== undefined) pos[s] = i; });
      this.posOfSlot = pos;
    }
    return this.posOfSlot;
  }

  idf(term) {
    const id = this.termIds.get(term);
    const df = id === undefined ? 0 : this.df[id];
    return Math.log(1 + (this.n - df + 0.5) / (df + 0.5));
  }

  /**
   * Scores in setOrder order (0 where no query term occurs). `mask` (optional) limits scoring
   * to positions where mask[i] is 1.
   */
  score(query, mask) {
    const scores = new Float32Array(this.order.length);
    const { k1, b } = this;
    const avg = this.avgLen || 1;
    const pos = this.positions();
    for (const t of new Set(tokenize(query))) {
      const id = this.termIds.get(t);
      if (id === undefined || !this.df[id]) continue;
      const idf = this.idf(t);
      const p = this.postings[id];
      for (let j = 0; j < p.length; j += 2) {
        const slot = p[j];
        const len = this.slotLen[slot];
        const i = pos[slot];
        if (len < 0 || i < 0 || (mask && !mask[i])) continue;
        const tf = p[j + 1];
        scores[i] += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avg)));
      }
    }
    return scores;
  }

  /** How specific a query is for this index: the sum of its terms' idf (0 when no term is known). */
  queryWeight(query) {
    let w = 0;
    for (const t of new Set(tokenize(query))) { const id = this.termIds.get(t); if (id !== undefined && this.df[id]) w += this.idf(t); }
    return w;
  }

  /**
   * Bring the index in line with `keys` (adding missing ones with textOf(key), dropping the rest)
   * and set the score order. Yields to the UI every `slice` added documents when `yieldFn` is
   * given, so a first build of a large vault doesn't freeze anything. Returns false if `isStale()`
   * became true meanwhile (a newer sync will follow).
   */
  /**
   * @param {any[]} keys
   * @param {(key: any) => string} textOf
   * @param {{ yieldFn?: (() => Promise<any>) | null, slice?: number, isStale?: () => boolean }} [opts]
   */
  async sync(keys, textOf, { yieldFn = null, slice = 1000, isStale = () => false } = {}) {
    const want = new Set(keys);
    for (const k of [...this.slotOf.keys()]) if (!want.has(k)) this.remove(k);
    let added = 0;
    for (const k of keys) {
      if (this.slotOf.has(k)) continue;
      this.add(k, textOf(k));
      if (yieldFn && ++added % slice === 0) { await yieldFn(); if (isStale()) return false; }
    }
    this.setOrder(keys);
    return true;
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

const INLINE_FILTER_RE = /(^|\s)(folder|in|tag|after|before|since|until|kind|type):("[^"]+"|'[^']+'|\S+)/gi;

/**
 * Filters typed into a chat message: folder:Projects, folder:"Work notes", tag:#client,
 * after:2024-01-01 / after:30d (also since:), before: (also until:), kind:pdf. Returns the message
 * without them and the filters (null when there are none). Several tags must all match.
 */
export function parseInlineFilters(text) {
  const f = {};
  const query = String(text || '').replace(INLINE_FILTER_RE, (m, lead, key, raw) => {
    const v = raw.replace(/^["']|["']$/g, '');
    const k = key.toLowerCase();
    if (k === 'folder' || k === 'in') f.folder = v;
    else if (k === 'tag') (f.tag = f.tag || []).push(v);
    else if (k === 'after' || k === 'since') { if (parseDateFilter(v) == null) return m; f.after = v; }
    else if (k === 'before' || k === 'until') { if (parseDateFilter(v) == null) return m; f.before = v; }
    else if (k === 'kind' || k === 'type') { if (!/^(note|canvas|pdf|image|base)s?$/i.test(v)) return m; f.kind = v.replace(/s$/i, ''); }
    return lead;
  }).replace(/\s{2,}/g, ' ').trim();
  return { query, filters: Object.keys(f).length ? f : null };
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
    // Seeds: the best match and others nearly as good (at most 3 files). Each linked file gets a
    // lift proportional to its strongest seed's score, so a weak match can't promote its links
    // and a linked note only overtakes matches that were already close to it.
    const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]);
    const top = ranked[0][1];
    const seedScore = new Map();
    for (const [i, sc] of ranked) {
      if (sc < top * 0.75 || seedScore.size >= 3) break;
      const p = pathOf(i);
      if (!seedScore.has(p)) seedScore.set(p, sc);
    }
    const lift = new Map();
    for (const [seed, sc] of seedScore) {
      for (const n of linkNeighbors([seed], linkGraph)) lift.set(n, Math.max(lift.get(n) || 0, sc));
    }
    for (const [i, s] of fused) {
      const l = lift.get(pathOf(i));
      if (l && !seedScore.has(pathOf(i))) fused.set(i, s + linkBoost * 0.2 * l);
    }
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
