/** Other names models often use for a parameter. Only applied when the tool has the real one. */
export const PARAM_SYNONYMS = {
  path: ['file', 'file_path', 'filepath', 'filename', 'note_path', 'notepath', 'canvas', 'canvas_path', 'base', 'base_path', 'folder_path', 'location', 'source'],
  new_path: ['destination', 'dest', 'target', 'to_path', 'newpath', 'new_location', 'new_name', 'name'],
  content: ['text', 'body', 'markdown', 'contents', 'note_content', 'append', 'data'],
  find: ['search', 'old', 'old_text', 'old_string', 'original', 'search_text', 'target_text'],
  replace: ['new', 'new_text', 'new_string', 'replacement', 'replace_with', 'with'],
  query: ['q', 'search', 'term', 'text', 'keywords', 'question'],
  heading: ['section', 'under', 'header', 'under_heading'],
  folder: ['path', 'dir', 'directory', 'folder_path'],
  properties: ['props', 'frontmatter', 'set', 'values', 'fields'],
  remove: ['delete', 'unset', 'remove_properties', 'delete_properties'],
  card: ['id', 'card_id', 'node', 'node_id', 'item', 'group_id'],
  label: ['name', 'title', 'group_name'],
  from: ['from_card', 'from_id', 'source', 'start'],
  to: ['to_card', 'to_id', 'target', 'end'],
  next_to: ['near', 'beside', 'next_to_card', 'neighbor', 'neighbour'],
  group: ['group_id', 'into', 'in_group', 'group_name'],
  connect_from: ['from', 'from_card', 'after', 'link_from'],
  connection_label: ['arrow_label', 'edge_label', 'label'],
  note: ['note_path', 'file'],
  url: ['link', 'href', 'address', 'page', 'website'],
  start: ['offset', 'from_char', 'continue_from', 'position'],
  images: ['image', 'image_search', 'pictures', 'photos'],
  question: ['prompt', 'ask', 'look_for', 'focus'],
  views: ['view'],
  groups: ['group_names'],
  cards: ['card_ids', 'items'],
};

export class ToolArgError extends Error {}

/** Coerce a value to a JSON-schema type; throws ToolArgError with a readable message. */
export function coerceArg(value, sch, where) {
  if (value == null || !sch) return value;
  if (sch.enum) {
    const v = String(value).trim();
    const hit = sch.enum.find((e) => e.toLowerCase() === v.toLowerCase());
    if (!hit) throw new ToolArgError(`${where} must be one of ${sch.enum.map((e) => JSON.stringify(e)).join(', ')}, not ${JSON.stringify(value)}.`);
    return hit;
  }
  switch (sch.type) {
    case 'string':
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') return value[0];
      throw new ToolArgError(`${where} must be text, not ${Array.isArray(value) ? 'a list' : typeof value}.`);
    case 'integer':
    case 'number': {
      const n = typeof value === 'number' ? value : Number(String(value).trim());
      if (!Number.isFinite(n)) throw new ToolArgError(`${where} must be a number, not ${JSON.stringify(value)}.`);
      return sch.type === 'integer' ? Math.round(n) : n;
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      const v = String(value).trim().toLowerCase();
      if (['true', 'yes', '1', 'on'].includes(v)) return true;
      if (['false', 'no', '0', 'off', ''].includes(v)) return false;
      throw new ToolArgError(`${where} must be true or false.`);
    }
    case 'array': {
      let list = value;
      if (typeof list === 'string') {
        const t = list.trim();
        if (t.startsWith('[')) { try { list = JSON.parse(t); } catch (_) { /* fall through */ } }
        if (typeof list === 'string') {
          if (sch.items && sch.items.type === 'object') {
            try { list = [JSON.parse(t)]; } catch (_) { throw new ToolArgError(`${where} must be a list.`); }
          } else list = t.split(/\s*[\n,]\s*/).filter(Boolean);
        }
      }
      if (!Array.isArray(list)) list = [list];
      return list.map((x, i) => coerceArg(x, sch.items, `${where}[${i}]`));
    }
    case 'object': {
      let obj = value;
      if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch (_) { throw new ToolArgError(`${where} must be an object like {"key": "value"}.`); } }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new ToolArgError(`${where} must be an object like {"key": "value"}.`);
      if (!sch.properties) return obj;
      const out = {};
      for (const [k, v] of Object.entries(obj)) {
        const key = sch.properties[k] ? k : Object.keys(sch.properties).find((p) => p.toLowerCase() === k.toLowerCase() || (PARAM_SYNONYMS[p] || []).includes(k));
        if (key && out[key] == null) out[key] = coerceArg(v, sch.properties[key], `${where}.${key}`);
      }
      for (const r of sch.required || []) if (out[r] == null || out[r] === '') throw new ToolArgError(`${where}.${r} is required.`);
      return out;
    }
    default:
      return value;
  }
}

/**
 * Repair common argument mistakes before a tool runs: wrapped or stringified arguments, other
 * names for parameters, wrong types, wrong capitalisation of options. Returns { args, ignored }
 * or throws ToolArgError when something required is missing or can't be fixed.
 */
export function normalizeToolArgs(def, raw) {
  let args = raw;
  if (typeof args === 'string') { try { args = JSON.parse(args || '{}'); } catch (_) { throw new ToolArgError('The arguments are not valid JSON.'); } }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
  // {"arguments": {...}} or {"parameters": {...}} wrapped inside the arguments
  for (const w of ['arguments', 'parameters', 'args', 'input']) {
    if (Object.keys(args).length === 1 && args[w] && typeof args[w] === 'object' && !def.function.parameters.properties[w]) args = args[w];
  }
  const props = def.function.parameters.properties;
  const out = {};
  const ignored = [];
  const rest = Object.assign({}, args);
  for (const k of Object.keys(props)) if (rest[k] != null) { out[k] = rest[k]; delete rest[k]; }
  for (const [k, v] of Object.entries(rest)) {
    const lower = k.toLowerCase();
    const target = Object.keys(props).find((p) => out[p] == null && (p.toLowerCase() === lower || (PARAM_SYNONYMS[p] || []).includes(lower)));
    if (target) out[target] = v; else ignored.push(k);
  }
  for (const [k, v] of Object.entries(out)) out[k] = coerceArg(v, props[k], k);
  for (const r of def.function.parameters.required || []) {
    if (out[r] == null || (typeof out[r] === 'string' && !out[r].trim() && r !== 'replace')) throw new ToolArgError(`"${r}" is required.`);
  }
  // A bare new name for move_note/move_folder means: same folder.
  if (out.new_path && out.path && /^(move_note|move_folder)$/.test(def.function.name) && !out.new_path.includes('/') && out.path.includes('/')) {
    out.new_path = out.path.split('/').slice(0, -1).join('/') + '/' + out.new_path;
  }
  if (out.new_path && out.path && def.function.name === 'move_note' && !/\.[a-z0-9]+$/i.test(out.new_path)) {
    const ext = /\.[a-z0-9]+$/i.exec(out.path);
    if (ext) out.new_path += ext[0];
  }
  return { args: out, ignored };
}

export function schemaType(sch) {
  if (!sch) return 'any';
  if (sch.enum) return sch.enum.map((v) => JSON.stringify(v)).join('|');
  if (sch.type === 'array') {
    const inner = schemaType(sch.items);
    return inner.includes('|') ? `(${inner})[]` : `${inner}[]`;
  }
  if (sch.type === 'object' && sch.properties) {
    const req = new Set(sch.required || []);
    return `{${Object.entries(sch.properties).map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${schemaType(v)}`).join(', ')}}`;
  }
  return sch.type || 'any';
}

/** One line per function: name(param: type, optional?: type) — description (param notes). */
export function toolSignature(d) {
  const f = d.function;
  const req = new Set(f.parameters.required || []);
  const props = Object.entries(f.parameters.properties);
  const sig = props.map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${schemaType(v)}`).join(', ');
  const notes = props.filter(([, v]) => v.description).map(([k, v]) => `${k}: ${v.description}`);
  return `- ${f.name}(${sig}) — ${f.description}${notes.length ? ` [${notes.join('; ')}]` : ''}`;
}

/**
 * The tool instructions that are part of every message.
 * - native: the full definitions already reach the model as functions, so only a short index is added.
 * - not native: no function definitions are sent, so every function is written out with its exact
 *   parameters, plus how to call one as JSON.
 */
export function toolReference(defs, { editsOn = true, disabled = [], native = true } = {}) {
  const lines = ['', ''];
  if (native) {
    const web = defs.some((d) => d.function.name === 'web_search');
    lines.push(`Use the ${defs.length} provided functions to read${editsOn ? ' and change' : ''} the vault${web ? ' and search the web' : ''}.`);
  } else {
    lines.push('To call a function, reply with ONLY {"name": "read_note", "arguments": {"path": "Plan.md"}}. You get the result back. "?" = optional.');
    for (const d of defs) lines.push(toolSignature(d));
  }
  if (!editsOn) lines.push('Only the reading tools work now; changes need the user to tick "Allow edits".');
  if (disabled.length) lines.push(`Turned off in settings: ${disabled.join(', ')}.`);
  return lines.join('\n');
}

/** Line-based diff (LCS). Returns [{ type: ' '|'+'|'-', line }]. */
export function lineDiff(a, b) {
  const A = a.split('\n');
  const B = b.split('\n');
  if (A.length * B.length > 4e6) {
    return [...A.map((line) => ({ type: '-', line })), ...B.map((line) => ({ type: '+', line }))];
  }
  const n = A.length; const m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0; let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ type: ' ', line: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ type: '-', line: A[i++] });
    else out.push({ type: '+', line: B[j++] });
  }
  while (i < n) out.push({ type: '-', line: A[i++] });
  while (j < m) out.push({ type: '+', line: B[j++] });
  return out;
}

/** Append text at the end of a heading's section (or end of note). */
export function insertUnderHeading(text, heading, addition) {
  const add = addition.replace(/\s+$/, '').replace(/^\n+/, '');
  const isItem = (l) => /^\s*([-*+]|\d+[.)])\s/.test(l || '');
  // List items are joined to an existing list instead of being separated by a blank line.
  if (!heading) {
    const base = text.replace(/\s*$/, '');
    const last = base.split('\n').pop();
    const joiner = !base ? '' : (isItem(last) && isItem(add.split('\n')[0]) ? '\n' : '\n\n');
    return base + joiner + add + '\n';
  }
  const lines = text.split('\n');
  const want = heading.replace(/^#+\s*/, '').trim().toLowerCase();
  let start = -1; let level = 0; let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) inCode = !inCode;
    const h = !inCode && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (h && h[2].trim().toLowerCase() === want) { start = i; level = h[1].length; break; }
  }
  if (start < 0) return null;
  let end = lines.length; inCode = false;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) inCode = !inCode;
    const h = !inCode && /^(#{1,6})\s+/.exec(lines[i]);
    if (h && h[1].length <= level) { end = i; break; }
  }
  // Insert after the last non-blank line of the section.
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--;
  const before = lines.slice(0, at);
  const after = lines.slice(at);
  const glue = isItem(before[before.length - 1]) && isItem(add.split('\n')[0]) ? [] : [''];
  // Only separate from what follows when something follows (not just the file's final newline).
  return [...before, ...glue, add, ...(after.some((l) => l.trim()) ? [''] : []), ...after].join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

export function countOccurrences(hay, needle) {
  if (!needle) return 0;
  let n = 0; let i = 0;
  while ((i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length; }
  return n;
}
