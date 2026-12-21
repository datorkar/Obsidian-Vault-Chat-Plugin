/* ----------------------------- helpers ----------------------------- */

/**
 * The sources of one answer, numbered once: the excerpts sent as context, then whatever the
 * model finds or reads with tools. Every [n] the model sees, and can cite, means one entry here.
 */
export class SourceRegister {
  constructor() { this.items = []; }
  /** Add (or find) a source; returns its number. */
  add(src) {
    // The same excerpt keeps its number whether it came as context or from a search; a whole
    // note read with read_note is its own source.
    const key = src.url ? `${src.url}#${src.via === 'webpage' ? 'page' : 'result'}`
      : src.via === 'read' ? `${src.path}#(whole note)` : `${src.path}#${src.heading || ''}`;
    const found = this.items.findIndex((x) => x.key === key);
    if (found >= 0) return found + 1;
    this.items.push(Object.assign({ key }, src));
    return this.items.length;
  }
  get(n) { return this.items[n - 1] || null; }
}

/** Numbers cited in a text: [3], [1][2], [1, 4], [2-3]. */
export function citedNumbers(text) {
  const out = new Set();
  const re = /\[(\d{1,3}(?:\s*[,–-]\s*\d{1,3})*)\]/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    for (const part of m[1].split(/\s*,\s*/)) {
      const r = /^(\d+)\s*[–-]\s*(\d+)$/.exec(part);
      if (r) { for (let i = Number(r[1]); i <= Math.min(Number(r[2]), Number(r[1]) + 20); i++) out.add(i); } else out.add(Number(part));
    }
  }
  return [...out];
}

/**
 * Replace every citation in a text ([3], [1, 4], [2-3]) with fn(numbers); null keeps it as it is.
 * @param {string} text
 * @param {(numbers: number[]) => string | null} fn
 */
export function replaceCitations(text, fn) {
  return String(text || '').replace(/\[\d{1,3}(?:\s*[,–-]\s*\d{1,3})*\]/g, (m) => fn(citedNumbers(m)) ?? m);
}

/**
 * A number typed in settings: 0 counts, an empty or invalid field (or one below `min`) means the default.
 * @param {string} text
 * @param {number} fallback
 * @param {number} [min]
 */
export function parseNumber(text, fallback, min = 0) {
  const t = String(text ?? '').trim();
  const n = Number(t);
  return t === '' || !Number.isFinite(n) || n < min ? fallback : n;
}

export const STOPWORDS = new Set('about above after again against also among another because been before being below between both cannot could does doing down during each from further have having here into itself just more most must only other over same should some such than that their them then there these they this those through under until very what when where which while will with would your yours yourself the and for are but not you all any can had her was one our out has his how its may new now old see two way who did get let put say she too use'.split(' '));

export function wordsOf(text) {
  return new Set(String(text || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w) && !/^\d+$/.test(w)));
}

/**
 * For answers without citations: excerpts whose distinctive words clearly show up in the answer.
 * Returns source numbers, best first.
 */
export function likelyUsed(answer, register, { max = 4 } = {}) {
  const aw = wordsOf(answer);
  if (aw.size < 3) return [];
  const scored = [];
  register.items.forEach((src, i) => {
    if (!src.text) return;
    const sw = wordsOf(src.text);
    if (!sw.size) return;
    let shared = 0;
    for (const w of sw) if (aw.has(w)) shared++;
    const score = shared / Math.sqrt(sw.size);
    if (shared >= 3 && score >= 0.5) scored.push({ n: i + 1, score });
  });
  scored.sort((a, b) => b.score - a.score);
  // Keep the clear matches: close to the best one.
  const best = scored.length ? scored[0].score : 0;
  return scored.filter((x) => x.score >= best * 0.5).slice(0, max).map((x) => x.n);
}

/** The user's message asks for a change to the vault (rough, English). */
export function looksLikeEditRequest(text) {
  return /\b(add|append|insert|put|write|create|make|start|new note|change|edit|update|modify|fix|correct|rename|move|replace|remove|delete|tag|link|summari[sz]e .* into|save|note down|organi[sz]e|reformat|sort)\b/i.test(String(text || ''));
}

/** The reply says something was changed. */
export function claimsChange(text) {
  const t = String(text || '');
  return /\b(I(?:'ve| have)?|I just)\s+(?:now\s+|also\s+|successfully\s+)?(added|appended|inserted|created|made|written|wrote|updated|changed|edited|modified|fixed|corrected|renamed|moved|replaced|removed|deleted|saved|put)\b/i.test(t) ||
    /\b(has|have) been (successfully )?(added|appended|inserted|created|written|updated|changed|edited|modified|fixed|renamed|moved|replaced|removed|deleted|saved)\b/i.test(t) ||
    /\b(done|all set)[.!]/i.test(t);
}

/** Index of the brace that closes the JSON object starting at `start`, or -1. */
export function matchBrace(text, start) {
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/**
 * Many local models write tool calls into their reply instead of using the API's tool channel:
 * <tool_call>{…}</tool_call>, [TOOL_CALLS][…], <|python_tag|>{…}, ```json {…}```, a bare
 * {"name": …, "arguments": …} object, or name({…}). Find calls to known tools and return them
 * plus the reply with those parts removed.
 */
export function parseTextToolCalls(text, toolNames) {
  const names = new Set(toolNames);
  const src = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, (m) => ' '.repeat(m.length));
  const calls = [];
  const cut = []; // [start, end) ranges to remove
  const toCall = (o) => {
    if (!o || typeof o !== 'object') return null;
    if (o.function && typeof o.function === 'object') o = Object.assign({}, o.function, { id: o.id });
    const name = o.name || o.tool || o.tool_name || o.function_name;
    if (!names.has(name)) return null;
    let args = o.arguments != null ? o.arguments : o.parameters != null ? o.parameters : o.args != null ? o.args : o.input;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { return null; } }
    if (args == null) args = {};
    if (typeof args !== 'object') return null;
    return { id: o.id || '', function: { name, arguments: args } };
  };
  const take = (start, end, value) => {
    const list = (Array.isArray(value) ? value : [value]).map(toCall).filter(Boolean);
    if (!list.length) return false;
    calls.push(...list);
    cut.push([start, end]);
    return true;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch !== '{' && ch !== '[') continue;
    if (cut.some(([a, b]) => i >= a && i < b)) continue;
    const end = matchBrace(src, i);
    if (end < 0) continue;
    let value;
    try { value = JSON.parse(src.slice(i, end + 1)); } catch (_) { continue; }
    // Widen the cut to wrappers around the JSON: tags, code fences, name(…).
    let a = i; let b = end + 1;
    const before = src.slice(0, a); const after = src.slice(b);
    let m;
    if ((m = /(<tool_call>|\[TOOL_CALLS\]|<\|python_tag\|>|```(?:json|tool_code|tool_call)?)\s*$/i.exec(before))) a -= m[0].length;
    if ((m = /^\s*(<\/tool_call>|```|<\|eom_id\|>|<\|eot_id\|>)/i.exec(after))) b += m[0].length;
    const fn = /\b([a-z_]+)\s*\(\s*$/i.exec(src.slice(0, i));
    if (fn && names.has(fn[1]) && /^\s*\)/.test(after) && !Array.isArray(value)) {
      if (take(i - fn[0].length, b + /^\s*\)/.exec(after)[0].length, { name: fn[1], arguments: value })) { i = end; continue; }
    }
    if (take(a, b, value)) i = end;
  }
  if (!calls.length) return { calls: [], text: String(text || '') };
  let out = String(text || '');
  for (const [a, b] of cut.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + out.slice(b);
  out = out.replace(/<\/?tool_call>|\[TOOL_CALLS\]|<\|python_tag\|>/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  return { calls, text: out };
}

/** While streaming, hide tool-call markup a model writes as text. */
export function hideToolMarkup(text) {
  return String(text || '')
    .replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, '')
    .replace(/\[TOOL_CALLS\][\s\S]*$/g, '')
    .replace(/<\|python_tag\|>[\s\S]*$/g, '');
}

/** Rough token count (about 3.5 characters per token for English text and JSON). */
export function estimateTokens(messages, tools) {
  let chars = 0;
  for (const m of messages) {
    chars += String(m.content || '').length + 20;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
    if (m.images) chars += m.images.length * 2000; // images are counted separately by Ollama; a rough allowance
  }
  if (tools) chars += JSON.stringify(tools).length;
  return Math.ceil(chars / 3.5);
}

export const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp'];

export const IMAGE_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

export function isImageExt(ext) { return IMAGE_EXTS.includes(String(ext || '').toLowerCase()); }

export const IMAGE_INDEX_PROMPT =
  'Describe this image so it can be found later by text search. Say what kind of image it is ' +
  '(photo, screenshot, diagram, chart, handwritten note, scan, etc.), what it shows, and transcribe any ' +
  'readable text exactly. Be factual and concise (under 200 words). Do not speculate.';

export function imageQuestionPrompt(question) {
  return `The user is asking: "${question}"\n\nDescribe this image in detail with that question in mind. ` +
    'Transcribe any readable text exactly. Be factual; say so if something is unclear.';
}

/** Checks a .base structure and throws a readable error for common mistakes. */
export function validateBase(obj) {
  const allowed = ['filters', 'formulas', 'properties', 'summaries', 'views'];
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new Error(`Unknown top-level key${unknown.length > 1 ? 's' : ''} in base: ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}.`);
  const checkFilter = (f, where) => {
    if (typeof f === 'string') return;
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error(`${where}: a filter must be an expression string or an object with "and", "or" or "not".`);
    const keys = Object.keys(f);
    if (keys.length !== 1 || !['and', 'or', 'not'].includes(keys[0])) throw new Error(`${where}: a filter object needs exactly one of "and", "or" or "not".`);
    if (!Array.isArray(f[keys[0]])) throw new Error(`${where}: "${keys[0]}" must be a list.`);
    f[keys[0]].forEach((x, i) => checkFilter(x, `${where}.${keys[0]}[${i}]`));
  };
  if (obj.filters != null) checkFilter(obj.filters, 'filters');
  if (obj.formulas != null && (typeof obj.formulas !== 'object' || Array.isArray(obj.formulas))) throw new Error('formulas must be a mapping of name → expression.');
  const formulas = new Set(Object.keys(obj.formulas || {}));
  if (obj.views != null) {
    if (!Array.isArray(obj.views)) throw new Error('views must be a list.');
    obj.views.forEach((v, i) => {
      const where = `views[${i}]`;
      if (!v || typeof v !== 'object') throw new Error(`${where} must be a mapping.`);
      if (!v.type) throw new Error(`${where} needs a type (table, cards or list).`);
      if (!v.name) throw new Error(`${where} needs a name.`);
      if (v.filters != null) checkFilter(v.filters, `${where}.filters`);
      if (v.order != null && !Array.isArray(v.order)) throw new Error(`${where}.order must be a list of properties.`);
      for (const prop of [...(v.order || []), ...Object.keys(v.summaries || {})]) {
        const m = /^formula\.(.+)$/.exec(String(prop));
        if (m && !formulas.has(m[1])) throw new Error(`${where} uses formula.${m[1]}, but there is no formula named "${m[1]}" under formulas.`);
      }
    });
  }
}

/** A reply split into its reasoning (<think>…</think>, possibly still open while streaming) and the answer. */
export function splitThinking(text) {
  const thinking = [];
  const rest = String(text || '').replace(/<think>([\s\S]*?)(<\/think>|$)/g, (_m, inner, close) => {
    if (inner.trim()) thinking.push({ text: inner.trim(), done: !!close });
    return '';
  });
  return { thinking, rest: rest.trim() };
}

/**
 * Settings as they're written to data.json: only values that differ from the defaults (compared
 * as JSON). Values left at their default follow it when a later version changes it.
 * @param {Record<string, any>} settings
 * @param {Record<string, any>} defaults
 */
export function settingsToSave(settings, defaults) {
  const out = {};
  for (const [k, v] of Object.entries(settings)) {
    if (v === undefined) continue;
    if (k in defaults && JSON.stringify(v) === JSON.stringify(defaults[k])) continue;
    out[k] = v;
  }
  return out;
}
