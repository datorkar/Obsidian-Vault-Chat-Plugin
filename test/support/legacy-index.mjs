// Writes the index format of version 2 (1.26 to 1.29), to test that it's converted.
const MAGIC = 0x31494356; // "VCI1" little-endian

/** index.bin: vectors of length `dims`; `token` ties it to index.json. */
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

/** Save `index` into the fake app's store as index.json + index.bin. */
export function saveLegacyIndex(app, dir, index, quant = 'int8', token = 7) {
  const vecs = [];
  const files = {};
  for (const [p, f] of Object.entries(index.files)) files[p] = { mtime: f.mtime, kind: f.kind, chunks: f.chunks.map((c) => { vecs.push(c.vec); return { heading: c.heading, text: c.text }; }) };
  const dims = vecs[0].length;
  app.store.set(`${dir}/index.bin`, encodeVectors(vecs, dims, quant, token));
  app.store.set(`${dir}/index.json`, JSON.stringify({ version: 2, token, dims, quant, embedModel: index.embedModel, imageDescs: index.imageDescs || {}, files }));
}
