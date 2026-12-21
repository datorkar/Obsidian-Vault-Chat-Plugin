// A small in-memory stand-in for Obsidian's App, enough for the plugin's index and search code.
import { TFile } from 'obsidian';
import { normalizeVec } from '../../src/indexing.js';

export function fakeApp({ files = {}, links = {} } = {}) {
  const store = new Map(); // adapter files (plugin dir)
  const vaultFiles = new Map(Object.entries(files).map(([path, f]) => [path, new TFile(path, { stat: { mtime: f.mtime || 0, size: (f.content || '').length } })]));
  const meta = new Map(Object.entries(files).map(([path, f]) => [path, { frontmatter: f.frontmatter, tags: (f.tags || []).map((tag) => ({ tag })) }]));
  return {
    store,
    vault: {
      adapter: {
        exists: async (p) => store.has(p),
        read: async (p) => { if (!store.has(p)) throw new Error('ENOENT ' + p); return store.get(p); },
        write: async (p, d) => { store.set(p, d); },
        readBinary: async (p) => { const b = store.get(p); return b.slice(0); },
        writeBinary: async (p, d) => { store.set(p, d.slice(0)); },
        list: async (d) => ({ files: [...store.keys()].filter((p) => p.startsWith(d + '/') && !p.slice(d.length + 1).includes('/')), folders: [] }),
        mkdir: async (p) => { store.set(p, '<dir>'); },
        remove: async (p) => { store.delete(p); },
      },
      getAbstractFileByPath: (p) => vaultFiles.get(p) || null,
      getMarkdownFiles: () => [...vaultFiles.values()].filter((f) => f.extension === 'md'),
      getFiles: () => [...vaultFiles.values()],
      cachedRead: async (f) => files[f.path].content,
      on: () => ({}),
    },
    metadataCache: { resolvedLinks: links, getFileCache: (f) => meta.get(f.path) || null },
    workspace: { getLeavesOfType: () => [], onLayoutReady: () => {} },
  };
}

/** Deterministic "embedding": hashed bag of words, so texts that share words are similar. */
export function hashEmbed(text, dims = 64) {
  const v = new Array(dims).fill(0);
  for (const w of String(text).toLowerCase().match(/[a-z0-9]+/g) || []) {
    let h = 2166136261;
    for (const ch of w) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    v[(h >>> 0) % dims] += 1;
  }
  return normalizeVec(v);
}
