/* --------------------------- streaming render --------------------------- */
// Rendering a streamed answer: one render at a time, always of the newest text, and only the part
// that changed. Pure parts (block splitting, the render queue) are exported for tests.

/**
 * A render queue that keeps only the newest request. While a job runs, new requests replace the
 * waiting value instead of piling up; when the job returns, the next one runs with the newest value.
 * So renders never overlap, and never fall behind by rendering text that is already outdated.
 * `minGap` ms between starts keeps a fast stream from rendering on every token.
 * @template T
 * @param {(value: T) => Promise<void> | void} run
 * @param {{ minGap?: number, wait?: (ms: number) => Promise<void> }} [opts]
 */
export function latestQueue(run, { minGap = 0, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  /** @type {{ value: T } | null} */
  let next = null;
  /** @type {Promise<void> | null} */
  let loop = null;
  let lastStart = 0;
  const drain = async () => {
    while (next) {
      const gap = lastStart + minGap - Date.now();
      if (gap > 0) await wait(gap);
      const job = next; next = null;
      if (!job) break;
      lastStart = Date.now();
      try { await run(job.value); } catch (e) { console.error('[vault-chat] render failed', e); }
    }
    loop = null;
  };
  return {
    /** Ask for a render of `value` (replaces any render still waiting). */
    request(value) {
      next = { value };
      if (!loop) loop = drain();
    },
    /** Render `value` now (after the running job) and resolve once it is on screen. */
    async flush(value) {
      next = { value };
      lastStart = 0; // no gap for the final render
      while (loop) await loop;
      if (next) { loop = drain(); await loop; }
    },
    /** Resolves when nothing is running or waiting. */
    async idle() { while (loop) await loop; },
    get busy() { return !!loop; },
  };
}

/**
 * Split Markdown into top-level blocks at blank lines, never inside a code fence or a $$ math
 * block. The last block is the one still being written: `done` tells whether the text ends after
 * a blank line (then every block is finished).
 * @param {string} md
 * @returns {{ blocks: string[], done: boolean }}
 */
export function splitBlocks(md) {
  const lines = String(md || '').split('\n');
  const blocks = [];
  let cur = [];
  let fence = null; // the fence string while inside a code block
  let math = false;
  for (const line of lines) {
    const t = line.trim();
    if (fence) {
      cur.push(line);
      if (t.startsWith(fence) && t.slice(fence.length).trim() === '') fence = null;
      continue;
    }
    if (math) {
      cur.push(line);
      if (t.endsWith('$$')) math = false;
      continue;
    }
    const f = /^(`{3,}|~{3,})/.exec(t);
    if (f) { fence = f[1]; cur.push(line); continue; }
    if (t.startsWith('$$') && !(t.length > 2 && t.endsWith('$$'))) { math = true; cur.push(line); continue; }
    if (t === '') {
      if (cur.length) { blocks.push(cur.join('\n')); cur = []; }
      continue;
    }
    cur.push(line);
  }
  const done = !cur.length && !fence && !math;
  if (cur.length) blocks.push(cur.join('\n'));
  return { blocks, done };
}

/**
 * Markdown whose blocks depend on each other (footnotes, reference-style links, loose lists split
 * by blank lines): rendering block by block would differ from rendering it whole.
 */
export function needsWholeRender(md) {
  return /\[\^[^\]\n]+\]|^\s{0,3}\[[^\]\n]+\]:\s|^\s*([-*+]|\d+[.)])\s[^\n]*\n\s*\n\s*([-*+]|\d+[.)])\s/m.test(md);
}

/**
 * Renders a growing Markdown text into `el`, block by block. Finished blocks are rendered once and
 * kept; a block whose text changed (and everything after it) is rendered again, into a detached
 * element that replaces the old one only when ready, so nothing flickers or doubles.
 * `render(md, el)` draws Markdown into an element and returns a dispose function (or nothing).
 */
export class BlockRenderer {
  /**
   * @param {HTMLElement} el
   * @param {(md: string, el: HTMLElement) => Promise<(() => void) | void>} render
   */
  constructor(el, render) {
    this.el = el;
    this.render = render;
    /** @type {{ src: string, el: HTMLElement, dispose?: (() => void) | void }[]} */
    this.parts = [];
    this.whole = false;
  }

  /** Show `md`. With final, texts that need it are rendered as a whole once. */
  async update(md, { final = false } = {}) {
    const doc = this.el.ownerDocument;
    if (final && needsWholeRender(md)) {
      if (this.whole && this.parts.length === 1 && this.parts[0].src === md) return;
      await this.replaceFrom(0, [md], doc);
      this.whole = true;
      return;
    }
    this.whole = false;
    const { blocks } = splitBlocks(md);
    let same = 0;
    while (same < blocks.length && same < this.parts.length && this.parts[same].src === blocks[same]) same++;
    if (same === blocks.length && same === this.parts.length) return;
    await this.replaceFrom(same, blocks.slice(same), doc);
  }

  /** Render `srcs` as new parts in place of the parts from index `from` on. */
  async replaceFrom(from, srcs, doc) {
    const fresh = [];
    for (const src of srcs) {
      const box = doc.createElement('div');
      box.className = 'vco-block';
      const dispose = await this.render(src, box);
      fresh.push({ src, el: box, dispose });
    }
    const old = this.parts.splice(from, Infinity, ...fresh);
    const anchor = old.length ? old[0].el : null;
    for (const p of fresh) this.el.insertBefore(p.el, anchor && anchor.parentNode === this.el ? anchor : null);
    for (const p of old) { p.el.remove(); if (typeof p.dispose === 'function') p.dispose(); }
  }

  clear() {
    for (const p of this.parts) { p.el.remove(); if (typeof p.dispose === 'function') p.dispose(); }
    this.parts = [];
  }
}
