// The saved search index: many small files ("shards") in the plugin's index/ folder, each with the
// text and the vectors of a few hundred chunks. A save writes only the shards whose files changed.
//
// Nothing is overwritten: a changed shard goes to a new file name (s<id>-<save number>.bin) and the
// old one is deleted at the end, so a crash halfway leaves the previous version in place. The head
// (head-<save number>.json: embedding model, image descriptions) is written after the shards.
import { b64ToF32 } from './indexing.js';

export const SHARD_CHUNKS = 500;
const SHARD_MAGIC = 0x31534356; // "VCS1" little-endian
const LEGACY_MAGIC = 0x31494356; // "VCI1": index.bin of version 2
const HEADER = 32;

/** Returns an async function that gives the UI a turn when `ms` milliseconds have passed since the last one. */
export function breather(ms = 12) {
  let t = performance.now();
  return async () => {
    if (performance.now() - t < ms) return false;
    await new Promise((r) => setTimeout(r, 0));
    t = performance.now();
    return true;
  };
}

/* ------------------------------ vectors ------------------------------ */

/** A vector as 8-bit numbers, scaled so its largest value is 127. Only its direction is kept. */
export function quantizeVec(v) {
  if (v instanceof Int8Array) return v;
  let max = 0;
  for (let i = 0; i < v.length; i++) { const a = Math.abs(v[i]); if (a > max) max = a; }
  const k = max > 0 ? 127 / max : 0;
  const out = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = Math.round(v[i] * k);
  return out;
}

/** 1 / length of a vector (0 for an all-zero one). */
export function invNorm(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  return n > 0 ? 1 / Math.sqrt(n) : 0;
}

/** Any vector as a unit-length Float32Array. */
function toF32(v) {
  if (v instanceof Float32Array) return v;
  const k = invNorm(v);
  return Float32Array.from(v, (x) => x * k);
}

/* ------------------------------ shard files ------------------------------ */

/**
 * One shard as an ArrayBuffer: header, JSON (UTF-8), vectors, and the header's token again at the
 * end, so a file that was cut off is recognized.
 * @param {[string, any][]} entries [path, file entry]
 * @param {{ model: string, dims: number, quant: string, token: number }} opts
 */
export function encodeShard(entries, { model, dims, quant, token }) {
  const files = []; // pairs, not an object: a note called "__proto__" must not disturb anything
  const vecs = [];
  for (const [path, f] of entries) {
    const chunks = f.chunks.filter((c) => c.vec && c.vec.length);
    for (const c of chunks) {
      if (c.vec.length !== dims) throw new Error('The index has vectors of different sizes; rebuild it from scratch.');
      vecs.push(c.vec);
    }
    files.push([path, {
      mtime: f.mtime, kind: f.kind || 'note', noText: f.noText || undefined, quick: f.quick || undefined,
      chunks: chunks.map((c) => ({ heading: c.heading, text: c.text })),
    }]);
  }
  const json = new TextEncoder().encode(JSON.stringify({ model, files }));
  const int8 = quant !== 'f32';
  const vecBytes = vecs.length * dims * (int8 ? 1 : 4);
  const buf = new ArrayBuffer(HEADER + json.length + vecBytes + 4);
  const dv = new DataView(buf);
  [SHARD_MAGIC, int8 ? 1 : 0, vecs.length, dims, json.length, token >>> 0].forEach((x, i) => dv.setUint32(i * 4, x, true));
  new Uint8Array(buf, HEADER, json.length).set(json);
  const at = HEADER + json.length;
  if (int8) {
    const out = new Int8Array(buf, at, vecBytes);
    vecs.forEach((v, r) => out.set(quantizeVec(v), r * dims));
  } else {
    const all = new Float32Array(vecs.length * dims);
    vecs.forEach((v, r) => all.set(toF32(v), r * dims));
    new Uint8Array(buf, at, vecBytes).set(new Uint8Array(all.buffer));
  }
  dv.setUint32(at + vecBytes, token >>> 0, true);
  return buf;
}

/** Split a block of vectors into rows (views into it). */
function rowsOf(all, rows, dims) {
  return Array.from({ length: rows }, (_, r) => all.subarray(r * dims, (r + 1) * dims));
}

/** Read a shard; throws if it's damaged. Returns { model, entries: [path, file entry][] }. */
export function decodeShard(buf) {
  if (!buf || buf.byteLength < HEADER + 4) throw new Error('truncated');
  const dv = new DataView(buf);
  const [magic, int8, rows, dims, jsonLen, token] = [0, 1, 2, 3, 4, 5].map((i) => dv.getUint32(i * 4, true));
  if (magic !== SHARD_MAGIC) throw new Error('unknown format');
  const at = HEADER + jsonLen;
  const vecBytes = rows * dims * (int8 ? 1 : 4);
  if (buf.byteLength !== at + vecBytes + 4 || dv.getUint32(at + vecBytes, true) !== token) throw new Error('truncated');
  const { model, files } = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, HEADER, jsonLen)));
  // Copied out, so the text part of the file doesn't stay in memory with the vectors.
  const bytes = buf.slice(at, at + vecBytes);
  const vecs = rowsOf(int8 ? new Int8Array(bytes) : new Float32Array(bytes), rows, dims);
  const entries = withVectors(files, vecs);
  return { model, entries };
}

/** File entries from their saved form plus the vectors in order (or base64 inside, version 1). */
function withVectors(files, vecs) {
  let r = 0;
  const entries = files.map(([path, f]) => /** @type {[string, any]} */ ([path, {
    mtime: f.mtime, kind: f.kind || 'note', noText: !!f.noText, quick: !!f.quick,
    chunks: f.chunks.map((c) => ({ heading: c.heading, text: c.text, vec: vecs ? vecs[r++] : b64ToF32(c.vec) })),
  }]));
  if (vecs && r !== vecs.length) throw new Error(`${vecs.length} vectors for ${r} chunks`);
  return entries;
}

/** index.bin of version 2: 24-byte header, then for int8 one scale per row and the rows. */
export function decodeLegacyVectors(buf) {
  if (!buf || buf.byteLength < 24) throw new Error('index.bin is empty or truncated');
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== LEGACY_MAGIC) throw new Error('index.bin has an unknown format');
  const rows = dv.getUint32(4, true);
  const dims = dv.getUint32(8, true);
  const int8 = dv.getUint32(12, true) === 1;
  const at = 24 + (int8 ? rows * 4 : 0);
  const end = at + rows * dims * (int8 ? 1 : 4);
  if (buf.byteLength < end) throw new Error('index.bin is truncated');
  const bytes = buf.slice(at, end); // the scales aren't needed: only the direction counts
  return { rows: rowsOf(int8 ? new Int8Array(bytes) : new Float32Array(bytes), rows, dims), token: dv.getUint32(16, true) };
}

/* ------------------------------ store ------------------------------ */

/**
 * Which files go in which shard, given what each shard holds on disk. A file's entry is replaced
 * whole when it changes, so comparing entries finds the changed files. Returns the shards to write
 * (id → entries; an empty map means the shard is no longer needed).
 * @param {Map<number, { entries: Map<string, any> }>} shards
 * @param {Record<string, any>} files
 * @returns {Map<number, Map<string, any>>}
 */
export function planShards(shards, files, { size = SHARD_CHUNKS, all = false } = {}) {
  /** @type {Map<number, Map<string, any>>} */ const out = new Map();
  /** @type {Map<number, number>} */ const count = new Map();
  const weight = (f) => Math.max(1, f.chunks.length);
  const placed = new Set();
  const loose = [];
  // Exact matches first: a path can be in two shards after a crash, and the current one keeps it.
  for (const { entries } of shards.values()) for (const [p, e] of entries) if (files[p] === e) placed.add(p);
  const seen = new Set();
  for (const [id, { entries }] of shards) {
    const next = new Map(); let n = 0; let changed = all;
    for (const [p, e] of entries) {
      const now = files[p] || null;
      if (!now || seen.has(p) || (now !== e && placed.has(p))) { changed = true; continue; }
      seen.add(p);
      // Grown well past the size: the rest moves to another shard.
      if (n >= size * 2) { loose.push(p); changed = true; continue; }
      if (now !== e) changed = true;
      next.set(p, now); n += weight(now);
    }
    count.set(id, n);
    if (changed) out.set(id, next);
  }
  for (const p of Object.keys(files)) if (!seen.has(p)) loose.push(p);
  // New files fill shards that have room, those being written anyway first.
  const room = [...count].filter(([, n]) => n < size).map(([id]) => id).sort((a, b) => (out.has(a) ? 1 : 0) - (out.has(b) ? 1 : 0));
  let id = room.pop();
  let maxId = Math.max(0, ...shards.keys());
  for (const p of loose) {
    while (id !== undefined && count.get(id) >= size) id = room.pop();
    if (id === undefined) { id = ++maxId; count.set(id, 0); out.set(id, new Map()); }
    if (!out.has(id)) out.set(id, new Map(shards.get(id).entries));
    out.get(id).set(p, files[p]);
    count.set(id, count.get(id) + weight(files[p]));
  }
  return out;
}

export class IndexStore {
  /** @param {any} adapter Obsidian's DataAdapter @param {string} dir the plugin's folder */
  constructor(adapter, dir) {
    this.adapter = adapter;
    this.dir = `${dir}/index`;
    this.legacyJson = `${dir}/index.json`;
    this.legacyBin = `${dir}/index.bin`;
    this.reset();
  }

  reset() {
    /** @type {Map<number, { name: string, entries: Map<string, any> }>} what each shard holds on disk */
    this.shards = new Map();
    this.trash = new Set(); // files replaced by newer ones, deleted after the next save
    this.seq = 0;
    this.head = '';
    this.headName = '';
    this.model = null;
    this.quant = null;
  }

  /** The saved index as { embedModel, imageDescs, files, migrate }, or null if there is none. */
  async load() {
    this.reset();
    const found = await this.loadShards();
    if (found) {
      // Left from a conversion that was interrupted at the very end.
      for (const p of [this.legacyJson, this.legacyBin]) if (await this.adapter.exists(p)) this.trash.add(p);
      return found;
    }
    return this.loadLegacy();
  }

  async loadShards() {
    if (!(await this.adapter.exists(this.dir))) return null;
    const { files: names } = await this.adapter.list(this.dir);
    /** @type {Map<number, { seq: number, name: string }[]>} */ const versions = new Map();
    const heads = [];
    for (const name of names) {
      const m = /\/(?:s(\d+)|head)-(\d+)\.(?:bin|json)$/.exec(name);
      if (!m) continue;
      const seq = Number(m[2]);
      this.seq = Math.max(this.seq, seq);
      if (m[1] === undefined) heads.push({ seq, name });
      else { const id = Number(m[1]); versions.set(id, [...(versions.get(id) || []), { seq, name }]); }
    }
    const newest = (a, b) => b.seq - a.seq;
    let head = null;
    for (const { name } of heads.sort(newest)) {
      if (head) { this.trash.add(name); continue; }
      try { const text = await this.adapter.read(name); head = JSON.parse(text); this.head = text; this.headName = name; } catch (e) {
        console.warn(`[vault-chat] ${name} is damaged, skipping it`, e);
        this.trash.add(name);
      }
    }
    // No head: a first save or a conversion that didn't finish. What's in the old files is complete.
    if (!head && (!versions.size || await this.adapter.exists(this.legacyJson))) {
      for (const list of versions.values()) for (const v of list) this.trash.add(v.name);
      return null;
    }
    const rest = breather();
    const loaded = [];
    const queue = [...versions];
    const worker = async () => {
      for (let next = queue.pop(); next; next = queue.pop()) {
        const [id, list] = next;
        let ok = false;
        for (const { seq, name } of list.sort(newest)) {
          if (ok) { this.trash.add(name); continue; }
          try {
            const { model, entries } = decodeShard(await this.adapter.readBinary(name));
            if (head && model !== head.embedModel) { this.trash.add(name); continue; }
            loaded.push({ id, seq, name, model, entries });
            ok = true;
          } catch (e) {
            console.warn(`[vault-chat] ${name} is damaged, its notes will be indexed again`, e);
            this.trash.add(name);
          }
          await rest();
        }
      }
    };
    await Promise.all([1, 2, 3, 4].map(worker));
    loaded.sort(newest);
    const embedModel = head ? head.embedModel : loaded.length ? loaded[0].model : '';
    /** @type {Record<string, any>} */ const files = {};
    for (const { id, name, model, entries } of loaded) {
      if (model !== embedModel) { this.trash.add(name); continue; }
      this.shards.set(id, { name, entries: new Map(entries) });
      for (const [p, e] of entries) if (!(p in files)) files[p] = e; // the newest wins
    }
    this.model = embedModel;
    this.quant = head ? head.quant : null;
    return { embedModel, imageDescs: (head && head.imageDescs) || {}, files, migrate: false };
  }

  /** Version 1 (index.json with base64 vectors) and version 2 (index.json + index.bin). */
  async loadLegacy() {
    const { adapter } = this;
    if (!(await adapter.exists(this.legacyJson))) return null;
    const raw = JSON.parse(await adapter.read(this.legacyJson));
    let vecs = null;
    if (raw.version === 2) {
      if (!(await adapter.exists(this.legacyBin))) throw new Error('index.bin is missing');
      const bin = decodeLegacyVectors(await adapter.readBinary(this.legacyBin));
      // Saved together: a different token means one of the two files is from another save.
      if (bin.token !== raw.token) throw new Error('index.json and index.bin are from different saves');
      vecs = bin.rows;
    } else if (raw.version !== 1) return null;
    const files = Object.fromEntries(withVectors(Object.entries(raw.files || {}), vecs));
    return { embedModel: raw.embedModel, imageDescs: raw.imageDescs || {}, files, migrate: true };
  }

  /**
   * Write what changed since the last save. One call at a time (see VaultChatPlugin.saveIndex).
   * Returns the number of shards written.
   * @param {{ embedModel: string, imageDescs?: any, files: Record<string, any> }} index
   * @param {string} quant 'int8' | 'f32'
   */
  async save(index, quant) {
    const { embedModel } = index;
    let dims = 0;
    for (const f of Object.values(index.files)) {
      const c = f.chunks.find((x) => x.vec && x.vec.length);
      if (!c) continue;
      if (!dims) dims = c.vec.length;
      if (c.vec.length !== dims) throw new Error('The index has vectors of different sizes; rebuild it from scratch.');
    }
    const plan = planShards(this.shards, index.files, { all: this.model !== embedModel || this.quant !== quant });
    const head = JSON.stringify({ version: 3, embedModel, quant, imageDescs: index.imageDescs || {} });
    if (!(await this.adapter.exists(this.dir))) await this.adapter.mkdir(this.dir);
    const seq = ++this.seq;
    const rest = breather();
    let written = 0;
    for (const [id, entries] of plan) {
      const old = this.shards.get(id);
      if (entries.size) {
        const name = `${this.dir}/s${id}-${seq}.bin`;
        const token = Math.floor(Math.random() * 0xffffffff);
        await this.adapter.writeBinary(name, encodeShard([...entries], { model: embedModel, dims, quant, token }));
        this.shards.set(id, { name, entries });
        written++;
      } else this.shards.delete(id);
      if (old) this.trash.add(old.name);
      await rest();
    }
    if (head !== this.head) {
      const name = `${this.dir}/head-${seq}.json`;
      await this.adapter.write(name, head);
      if (this.headName) this.trash.add(this.headName);
      this.head = head; this.headName = name;
    }
    this.model = embedModel; this.quant = quant;
    for (const p of [this.legacyJson, this.legacyBin]) if (await this.adapter.exists(p)) this.trash.add(p);
    for (const name of [...this.trash]) {
      try { if (await this.adapter.exists(name)) await this.adapter.remove(name); this.trash.delete(name); } catch (e) { console.warn(`[vault-chat] could not delete ${name}`, e); }
    }
    return written;
  }
}
