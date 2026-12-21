/* ------------------------------ web safety ------------------------------ */
// Text from a web page or a note can try to steer the model into sending vault text out inside a
// web address. So the model may only open addresses that came from somewhere else than the model
// itself (see KnownUrls); others need the user's OK. The same goes for pictures in answers, which
// would load as soon as they're shown (see safeAnswerMarkdown).

/** One address in a comparable form: without scheme, #fragment and trailing slash. '' if invalid. */
export function urlKey(url) {
  let u;
  try { u = new URL(String(url || '').trim()); } catch (_) { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  const user = u.username || u.password ? `${u.username}:${u.password}@` : '';
  return `${user}${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
}

/** Web addresses written in a text; with `bare`, also ones without https:// (example.com/page). */
export function urlsInText(text, { bare = false } = {}) {
  const out = [];
  const re = bare
    ? /https?:\/\/[^\s<>"'`]+|(?<![\p{L}\p{N}@./-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s<>"'`]*)?/giu
    : /https?:\/\/[^\s<>"'`]+/gi;
  for (const m of String(text || '').matchAll(re)) {
    const raw = /^https?:/i.test(m[0]) ? m[0] : `https://${m[0]}`;
    out.push(raw);
    // Sentence punctuation, or the ")" of a Markdown link, isn't part of the address.
    const trimmed = raw.replace(/[).,;:!?\]}*_|]+$/, '');
    if (trimmed !== raw) out.push(trimmed);
    const cut = raw.split(/[)\]]/)[0];
    if (cut !== raw && cut !== trimmed) out.push(cut);
  }
  return out;
}

/** Link addresses in a page's HTML, absolute. */
export function linksInHtml(html, base, max = 1000) {
  const out = [];
  for (const m of String(html || '').matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    if (out.length >= max) break;
    try { out.push(new URL((m[1] ?? m[2]).replace(/&amp;/gi, '&'), base).href); } catch (_) { /* not an address */ }
  }
  return out;
}

/** Addresses the model may open without asking: from the user, search results and pages already read. */
export class KnownUrls {
  constructor() { this.keys = new Set(); }
  /** @param {any[]} urls */
  add(...urls) { for (const u of urls) { const k = urlKey(u); if (k) this.keys.add(k); } }
  /** Every address the user wrote in a message. */
  addUserText(text) { this.add(...urlsInText(text, { bare: true })); }
  /** What a saved chat already used: its questions and web sources. */
  addTranscript(transcript) {
    for (const m of transcript || []) {
      if (m.role === 'user') this.addUserText(m.text);
      for (const s of m.sources || []) if (s.url) this.add(s.url);
    }
  }
  has(url) { const k = urlKey(url); return !!k && this.keys.has(k); }
}

/**
 * Code block languages that are only shown (highlighted), or drawn by Obsidian or Dataview without
 * running code. Any other name may belong to a plugin that runs the block (dataviewjs, js-engine,
 * tasks …), so a list of the bad ones would never be complete.
 */
const SAFE_LANGS = new Set(('text txt plain plaintext console output log md markdown mermaid math latex tex query base dataview csv diff patch ' +
  'js javascript mjs cjs jsx ts typescript tsx json json5 jsonc html xml svg css scss sass less vue svelte graphql http regex ' +
  'c h cpp c++ cc hpp cs csharp c# fsharp vb java kotlin scala groovy swift objc objectivec objective-c go rust zig d dart ' +
  'hlsl glsl wgsl metal shaderlab cg usf ush opencl cuda verse blueprint gdscript ' +
  'python py python3 ruby rb php perl lua r julia matlab haskell elixir erlang clojure lisp scheme ocaml fortran pascal delphi asm nasm wasm solidity ' +
  'sh bash zsh fish shell shellscript powershell ps1 bat batch cmd dos sql mysql pgsql plsql sqlite prolog tcl vim awk sed ' +
  'yaml yml toml ini cfg conf properties env dockerfile docker makefile make cmake gradle nginx apache terraform hcl nix proto protobuf git gitignore').split(' '));

/** What may stand before a code fence on its line: quotes, list markers, a footnote's label. */
const CONTAINERS = /^(?:[\s>]|[-*+](?=\s)|\d{1,9}[.)](?=\s)|\[\^[^\]]+\]:)*/;

/** A line that may open a code block, with a language that's certain not to run. */
function safeFence(line) {
  const lead = CONTAINERS.exec(line)[0];
  const m = /^(`{3,}(?=[^`]*$)|~{3,})(\s*)(\S+)/.exec(line.slice(lead.length));
  if (!m) return line;
  const name = m[3].split(/[:,{(=]/)[0].toLowerCase();
  if (SAFE_LANGS.has(name)) return line;
  return `${lead}${m[1]}${name === 'dataviewjs' ? 'js' : 'text'}`;
}

/** Dataview runs code that starts with "$="; an invisible character in between stops that. */
const INLINE_JS = /(^(?:[\s>]|[-*+](?=\s)|\d{1,9}[.)](?=\s))*|`[\s>]*)\$=/gm;

const PLAIN_TAG = /^<\/?(?!(?:code|pre|style|script|link|iframe|object|embed|svg|math)\b)[a-z][a-z0-9]*\s*\/?>/i;
/** Tags that are fine inside a line and can't hold the text of later paragraphs. */
const INLINE_TAG = /^<\/?(?:br|hr|b|i|u|s|em|strong|sub|sup|kbd|mark|small|del|ins)\b/i;
const AUTOLINK = /^<(?:https?:\/\/|mailto:)[^\s<>]*>/i;
const CLEAN_IMAGE = /^!\[([^[\]\\]*)\]\(\s*<?([^\s<>()\\]+)>?(?:\s+"[^"\\]*")?\s*\)/;

/** Can this picture address be loaded without telling an unknown server anything? */
function imageAllowed(src, isKnown) {
  if (/^data:image\//i.test(src)) return true;
  if (/^https?:\/\//i.test(src) && !src.includes('&')) return isKnown(src);
  if (/^https?:\/\//i.test(src)) return isKnown(src) || isKnown(src.replace(/&amp;/gi, '&'));
  return !/^[/\\]{2}|[:&]/.test(src); // a file in the vault
}

/**
 * A model's answer with nothing in it that loads from an unknown address when it's shown: such
 * pictures become links, and HTML tags with attributes (src, style …) show as text. Nor anything
 * that runs: blocks another plugin might run are shown as ordinary code. Otherwise code stays as
 * it is wherever it certainly is code.
 * @param {string} md
 * @param {(url: string) => boolean} isKnown
 */
export function safeAnswerMarkdown(md, isKnown) {
  const text = String(md || '');
  if (!/!\[|<[a-z/!?]|`{3}|~{3}|\$=/i.test(text)) return text;
  let fence = null;
  // Backticks only make code when nothing else holds them: not inside HTML, math or comments (from
  // there on nothing counts as code), and not after an unclosed backtick or an inline tag (until
  // the next blank line). When in doubt it isn't code; then only its look suffers.
  let codeOk = true;
  let spansOk = true;
  const cleanLine = (line) => {
    let out = '';
    for (let i = 0; i < line.length;) {
      const rest = line.slice(i);
      const ch = line[i];
      if (rest.startsWith('\\<')) { out += '&lt;'; i += 2; continue; }
      if (ch === '\\' && i + 1 < line.length) { out += line.slice(i, i + 2); i += 2; continue; }
      if (ch === '`') {
        const run = /^`+/.exec(rest)[0];
        const close = new RegExp(`^${run}(?!\`)([\\s\\S]*?[^\`])${run}(?!\`)`).exec(rest);
        if (!close) { spansOk = false; out += run; i += run.length; continue; }
        // Table cells, math, comments and wiki links end before a code span does.
        if (codeOk && spansOk && !close[1].includes('|') && !/\$|%%|\[\[/.test(line.slice(0, i))) { out += close[0]; i += close[0].length; continue; }
        out += run; i += run.length; continue;
      }
      if (ch === '!' && rest.startsWith('![') && !rest.startsWith('![[')) {
        const m = CLEAN_IMAGE.exec(rest);
        if (m && imageAllowed(m[2], isKnown)) { out += m[0]; i += m[0].length; continue; }
        if (rest.startsWith('![]')) { out += '[picture]'; i += 3; continue; }
        i += 1; continue; // without the "!" it's an ordinary link
      }
      if (ch === '<' && /^<[a-z/!?]/i.test(rest)) {
        const ok = PLAIN_TAG.exec(rest) || AUTOLINK.exec(rest);
        if (ok) { if (PLAIN_TAG.test(rest)) { spansOk = false; if (!INLINE_TAG.test(rest)) codeOk = false; } out += ok[0]; i += ok[0].length; continue; }
        if (/^<\/?(?:code|pre)\b/i.test(rest)) codeOk = false; // shown as text, but don't rely on it
        out += '&lt;'; i += 1; continue;
      }
      out += ch; i += 1;
    }
    return out;
  };
  return text.split('\n').map((line) => {
    if (fence) {
      const c = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (c && c[1][0] === fence[0] && c[1].length >= fence.length) fence = null;
      return line;
    }
    if (!line.trim()) { spansOk = true; return line; }
    const f = codeOk && spansOk && (/^(`{3,})[^`]*$/.exec(line) || /^(~{3,})/.exec(line));
    if (f) { fence = f[1]; return safeFence(line); }
    if (/%%|\$\$/.test(line)) codeOk = false;
    return safeFence(cleanLine(line));
  }).join('\n').replace(INLINE_JS, '$1$\u200b=');
}
