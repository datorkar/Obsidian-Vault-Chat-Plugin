import { isImageExt } from './helpers.js';

/* ---------------------------- canvas & PDF ---------------------------- */

export function canvasCardLabel(n) {
  if (n.type === 'text') {
    const first = String(n.text || '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '(empty card)';
    return first.length > 60 ? first.slice(0, 57) + '…' : first;
  }
  if (n.type === 'file') return `[[${String(n.file || '').replace(/\.md$/, '')}${n.subpath || ''}]]`;
  if (n.type === 'link') return n.url || '(link)';
  if (n.type === 'group') return n.label || '(unnamed group)';
  return n.type || 'card';
}

/** Smallest group whose box contains the node's box. */
export function canvasParentGroup(node, groups) {
  let best = null;
  for (const g of groups) {
    if (g === node) continue;
    const inside = node.x >= g.x && node.y >= g.y && node.x + node.width <= g.x + g.width && node.y + node.height <= g.y + g.height;
    if (inside && (!best || g.width * g.height < best.width * best.height)) best = g;
  }
  return best;
}

/**
 * Turn a .canvas file (JSON Canvas) into readable Markdown: groups as sections,
 * cards inside them, then the connections. With { ids: true } each card shows its id.
 */
export function canvasToText(raw, { ids = false } = {}) {
  let data;
  try { data = JSON.parse(raw || '{}'); } catch (_) { return null; }
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  const edges = Array.isArray(data.edges) ? data.edges : [];
  const groups = nodes.filter((n) => n.type === 'group');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const short = ids ? shortCanvasIds(nodes) : null;
  const tag = (n) => (ids ? ` [${short.get(String(n.id))}]` : '');
  const order = (a, b) => (a.y - b.y) || (a.x - b.x);
  const card = (n) => {
    if (n.type === 'text') {
      // Demote headings inside cards so they don't break the section structure.
      const body = String(n.text || '').trim().replace(/^#{1,6}\s+(.+)$/gm, '**$1**');
      return `- Text card${tag(n)}:\n${body.split('\n').map((l) => '  ' + l).join('\n')}`;
    }
    if (n.type === 'file') {
      const isImg = isImageExt(String(n.file || '').split('.').pop());
      return `- ${isImg ? 'Image' : 'Note'} card${tag(n)}: ${canvasCardLabel(n)}`;
    }
    if (n.type === 'link') return `- Web link card${tag(n)}: ${n.url || ''}`;
    return `- ${n.type || 'Card'}${tag(n)}`;
  };
  const groupPath = (g) => {
    const names = [];
    for (let cur = g; cur; cur = canvasParentGroup(cur, groups)) names.unshift(cur.label || '(unnamed group)');
    return names.join(' > ');
  };

  const out = [];
  const members = new Map(groups.map((g) => [g, []]));
  const loose = [];
  for (const n of nodes.filter((x) => x.type !== 'group').sort(order)) {
    const g = canvasParentGroup(n, groups);
    (g ? members.get(g) : loose).push(n);
  }
  for (const g of groups.slice().sort(order)) {
    out.push(`## Group: ${groupPath(g)}${tag(g)}`);
    const list = members.get(g);
    out.push(list.length ? list.map(card).join('\n') : '(empty group)');
  }
  if (loose.length) {
    out.push(groups.length ? '## Cards outside groups' : '## Cards');
    out.push(loose.map(card).join('\n'));
  }
  if (edges.length) {
    out.push('## Connections');
    out.push(edges.map((e) => {
      const a = byId.get(e.fromNode); const b = byId.get(e.toNode);
      if (!a || !b) return null;
      const both = e.fromEnd === 'arrow';
      const arrow = e.toEnd === 'none' ? (both ? '←' : '—') : (both ? '↔' : '→');
      return `- ${canvasCardLabel(a)} ${arrow} ${canvasCardLabel(b)}${e.label ? ` (${e.label})` : ''}`;
    }).filter(Boolean).join('\n'));
  }
  return out.length ? out.join('\n\n') : '';
}

export function boxesOverlap(a, b, pad = 40) {
  return a.x < b.x + b.width + pad && a.x + a.width + pad > b.x && a.y < b.y + b.height + pad && a.y + a.height + pad > b.y;
}

/** Everything fully inside a group's box: its cards and nested groups. */
export function canvasGroupMembers(group, nodes) {
  return nodes.filter((n) => n !== group && n.x >= group.x && n.y >= group.y &&
    n.x + n.width <= group.x + group.width && n.y + n.height <= group.y + group.height);
}

/** Grow a group so `node` fits inside it with some padding. */
export function growGroupAround(group, node, pad = 40) {
  const left = Math.min(group.x, node.x - pad);
  const top = Math.min(group.y, node.y - pad);
  const right = Math.max(group.x + group.width, node.x + node.width + pad);
  const bottom = Math.max(group.y + group.height, node.y + node.height + pad);
  group.x = left; group.y = top; group.width = right - left; group.height = bottom - top;
}

/**
 * Choose a free spot for `node` (width/height already set) and set its x/y.
 * near + side: next to that card ('right', 'left', 'above', 'below'); group: inside that group
 * (which grows to fit); outside: not inside any group. `ignore` = nodes that move along with it.
 */
/**
 * @param {any} data
 * @param {any} node
 * @param {{ near?: any, side?: string, group?: any, outside?: boolean, ignore?: Set<any> }} [opts]
 */
export function placeCanvasNode(data, node, { near, side = 'right', group, outside = false, ignore } = {}) {
  const skip = ignore || new Set();
  const isGroup = node.type === 'group';
  const others = data.nodes.filter((n) => n !== node && !skip.has(n) && (isGroup || n.type !== 'group'));
  const groups = data.nodes.filter((n) => n.type === 'group' && n !== node && !skip.has(n));
  const box = (x, y) => ({ x, y, width: node.width, height: node.height });
  const free = (x, y) => !others.some((n) => boxesOverlap(box(x, y), n)) &&
    (!outside || !groups.some((g) => boxesOverlap(box(x, y), g, 20)));
  const rest = data.nodes.filter((n) => n !== node && !skip.has(n));
  let x = 0; let y = 0; let step = [0, 80];
  if (near) {
    if (side === 'left') { x = near.x - node.width - 120; y = near.y; }
    else if (side === 'above') { x = near.x; y = near.y - node.height - 100; step = [0, -80]; }
    else if (side === 'below') { x = near.x; y = near.y + near.height + 100; }
    else { x = near.x + near.width + 120; y = near.y; }
  } else if (group) {
    const inside = canvasGroupMembers(group, others.filter((n) => n.type !== 'group'));
    x = group.x + 40;
    y = inside.length ? Math.max(...inside.map((n) => n.y + n.height)) + 40 : group.y + 40;
  } else if (rest.length) {
    x = Math.min(...rest.map((n) => n.x));
    y = Math.max(...rest.map((n) => n.y + n.height)) + 80;
  }
  for (let i = 0; i < 100 && !free(x, y); i++) { x += step[0]; y += step[1]; }
  node.x = Math.round(x); node.y = Math.round(y);
  if (group) growGroupAround(group, node);
}

export function canvasColor(c) {
  const v = String(c == null ? '' : c).trim().toLowerCase();
  if (!v || v === 'none' || v === 'default') return null;
  const named = { red: '1', orange: '2', yellow: '3', green: '4', cyan: '5', blue: '5', purple: '6' };
  if (named[v]) return named[v];
  if (/^[1-6]$/.test(v)) return v;
  if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/.test(v)) return v;
  throw new Error(`Unknown color "${c}". Use "1"-"6", a name like "green", a hex color like "#4a90e2", or "none".`);
}

/**
 * Undo one canvas change on the current data: put back nodes/edges that the change removed,
 * remove the ones it added, and restore the ones it changed — but only where the current
 * state is still exactly what the change left. Returns how many items were reverted.
 */
export function revertCanvasChange(cur, before, after) {
  cur.nodes = Array.isArray(cur.nodes) ? cur.nodes : [];
  cur.edges = Array.isArray(cur.edges) ? cur.edges : [];
  let n = 0;
  for (const key of ['nodes', 'edges']) {
    const b = new Map(before[key].map((x, i) => [x.id, { x, i }]));
    const a = new Map(after[key].map((x) => [x.id, x]));
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    // Groups and cards get moved and resized automatically later (group fitting), so an added item
    // still counts as untouched when only its position or size changed.
    const placeless = (x) => { const { x: _x, y: _y, width: _w, height: _h, ...rest } = x; return rest; };
    // added by the change
    for (const [id, x] of a) {
      if (b.has(id)) continue;
      const idx = cur[key].findIndex((c) => c.id === id);
      if (idx >= 0 && (same(cur[key][idx], x) || (key === 'nodes' && same(placeless(cur[key][idx]), placeless(x))))) {
        cur[key].splice(idx, 1); n++;
        // arrows to a removed card would dangle
        if (key === 'nodes') cur.edges = cur.edges.filter((e) => e.fromNode !== id && e.toNode !== id);
      }
    }
    // changed by the change
    for (const [id, x] of a) {
      if (!b.has(id) || same(b.get(id).x, x)) continue;
      const idx = cur[key].findIndex((c) => c.id === id);
      if (idx >= 0 && same(cur[key][idx], x)) { cur[key][idx] = b.get(id).x; n++; }
    }
    // removed by the change
    for (const [id, { x, i }] of b) {
      if (a.has(id) || cur[key].some((c) => c.id === id)) continue;
      if (key === 'edges' && !(cur.nodes.some((c) => c.id === x.fromNode) && cur.nodes.some((c) => c.id === x.toNode))) continue;
      cur[key].splice(Math.min(i, cur[key].length), 0, x); n++;
    }
  }
  return n;
}

/** Shortest unique id prefix (at least 6 characters) for each node, to keep tool output short. */
export function shortCanvasIds(nodes) {
  const ids = nodes.map((n) => String(n.id));
  const out = new Map();
  for (const id of ids) {
    let len = Math.min(6, id.length);
    while (len < id.length && ids.some((o) => o !== id && o.startsWith(id.slice(0, len)))) len++;
    out.set(id, id.slice(0, len));
  }
  return out;
}

/**
 * Find a card or group by id, unique id prefix, group name, text card text (whole text or first
 * line) or file card path/name. Throws a readable error if none or several match.
 */
export function findCanvasNode(nodes, ref, { what = 'card', canvas = 'the canvas', groupOnly = false } = {}) {
  const r = String(ref == null ? '' : ref).trim();
  if (!r) throw new Error(`Which ${what}? Give its id or name.`);
  const pool = groupOnly ? nodes.filter((n) => n.type === 'group') : nodes;
  const exact = pool.find((n) => n.id === r);
  if (exact) return exact;
  const pick = (list, how) => {
    if (list.length === 1) return list[0];
    if (list.length > 1) throw new Error(`"${r}" matches ${list.length} items by ${how}: ${list.slice(0, 5).map((n) => `${canvasCardLabel(n)} [${n.id}]`).join(', ')}. Use the id.`);
    return null;
  };
  const lc = r.toLowerCase();
  const lcPlain = lc.replace(/^#+\s*/, '');
  const firstLine = (t) => String(t || '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '';
  return (r.length >= 4 && pick(pool.filter((n) => String(n.id).startsWith(r)), 'id')) ||
    pick(pool.filter((n) => n.type === 'group' && String(n.label || '').toLowerCase() === lc), 'name') ||
    pick(pool.filter((n) => n.type === 'text' && (String(n.text || '').trim().toLowerCase() === lc || firstLine(n.text).toLowerCase() === lcPlain)), 'text') ||
    pick(pool.filter((n) => n.type === 'file' && [n.file, String(n.file || '').replace(/\.md$/, ''), String(n.file || '').split('/').pop().replace(/\.md$/, '')].some((x) => String(x).toLowerCase() === lc.replace(/^\[\[|\]\]$/g, ''))), 'note') ||
    (() => { throw new Error(`No ${what} "${r}" on ${canvas}. Call read_note on the canvas to see the ids.`); })();
}

/* ------------------------------ canvas sizing ------------------------------ */
// Card sizes follow Obsidian's canvas: text in a card is ~16px with ~1.5 line height and ~24px side
// padding. These are estimates (no layout engine), tuned against browser rendering; a card that is
// slightly too small just scrolls.

export const CARD_SIZE = { minW: 260, maxW: 560, minH: 60, maxH: 900, charW: 8, lineH: 24, padX: 48, padY: 28 };

export function visibleText(line) {
  return line
    .replace(/!?\[\[([^\]|]+\|)?([^\]]+)\]\]/g, '$2')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~=]/g, '')
    .replace(/<[^>]+>/g, '');
}

/** Approximate rendered height of Markdown in a card of the given width. */
export function markdownHeight(md, width) {
  const inner = width - CARD_SIZE.padX;
  let h = CARD_SIZE.padY;
  let inCode = false;
  let prevBlank = true;
  for (const raw of String(md || '').replace(/\r/g, '').split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) { inCode = !inCode; h += 10; prevBlank = false; continue; }
    if (inCode) { h += 21; continue; } // code lines don't wrap (they scroll sideways)
    if (!raw.trim()) { if (!prevBlank) h += 8; prevBlank = true; continue; }
    prevBlank = false;
    let line = raw;
    let scale = 1; let extra = 0; let indent = 0;
    const hm = /^(#{1,6})\s+/.exec(line);
    if (hm) { scale = [1, 1.62, 1.4, 1.25, 1.12, 1, 1][hm[1].length]; extra = 4; line = line.slice(hm[0].length); }
    const lm = /^(\s*)([-*+]|\d+[.)])\s+(\[.\]\s+)?/.exec(line);
    if (lm) { indent = 26 + lm[1].replace(/\t/g, '    ').length * 6; line = line.slice(lm[0].length); }
    if (/^\s*>/.test(line)) { indent += 20; line = line.replace(/^\s*>\s?/, ''); }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { h += 26; continue; }
    const perRow = Math.max(6, Math.floor((inner - indent) / (CARD_SIZE.charW * scale)));
    const len = visibleText(line).length;
    // Lines that wrap lose some room at word boundaries: add 10% for those only.
    const rows = len <= perRow ? 1 : Math.ceil((len * 1.1) / perRow);
    h += rows * CARD_SIZE.lineH * scale + extra;
  }
  return h;
}

export const round20 = (x) => Math.ceil(x / 20) * 20;

export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

/** Width and height for a text card showing `md`. */
export function textCardSize(md) {
  const lines = String(md || '').split('\n').filter((l) => !/^\s*(```|~~~)/.test(l));
  const longest = lines.reduce((m, l) => {
    const hm = /^(#{1,6})\s+/.exec(l);
    const scale = hm ? [1, 1.62, 1.4, 1.25, 1.12, 1, 1][hm[1].length] : 1;
    return Math.max(m, visibleText(l.replace(/^(#{1,6})\s+/, '')).length * scale);
  }, 0);
  const width = clamp(round20(longest * CARD_SIZE.charW + CARD_SIZE.padX + 10), CARD_SIZE.minW, CARD_SIZE.maxW);
  const height = clamp(round20(markdownHeight(md, width)), CARD_SIZE.minH, CARD_SIZE.maxH);
  return { width, height };
}

/** Pixel size of a PNG, JPEG or WebP from its first bytes, or null. */
export function imageDimensions(buf) {
  const b = new Uint8Array(buf);
  const u16 = (i) => (b[i] << 8) | b[i + 1];
  const u32 = (i) => ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
  const le16 = (i) => b[i] | (b[i + 1] << 8);
  const le24 = (i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { w: u32(16), h: u32(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { w: u16(i + 7), h: u16(i + 5) };
      i += 2 + u16(i + 2);
    }
    return null;
  }
  if (b.length > 30 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') {
    const kind = String.fromCharCode(...b.slice(12, 16));
    if (kind === 'VP8X') return { w: le24(24) + 1, h: le24(27) + 1 };
    if (kind === 'VP8 ') return { w: le16(26) & 0x3fff, h: le16(28) & 0x3fff };
    if (kind === 'VP8L') {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/** Who is inside which group, before a change: group id → ids of everything inside it. */
export function canvasMembership(nodes) {
  const m = new Map();
  for (const g of nodes.filter((n) => n.type === 'group')) m.set(g.id, new Set(canvasGroupMembers(g, nodes).map((n) => n.id)));
  return m;
}

/**
 * Resize groups to fit their contents exactly (they grow and shrink), plus every group that
 * contains them. `membership` is from before the change; add/remove adjust it per group id.
 * Smallest groups go first so nested groups are settled before the groups around them.
 */
export function fitCanvasGroups(data, membership, groupIds, { add = {}, remove = {} } = {}) {
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const todo = new Set(groupIds.filter((id) => byId.has(id)));
  for (let changed = true; changed;) {
    changed = false;
    for (const [gid, mem] of membership) {
      if (todo.has(gid) || !byId.has(gid)) continue;
      if ([...todo].some((t) => mem.has(t))) { todo.add(gid); changed = true; }
    }
  }
  const order = [...todo].map((id) => byId.get(id)).sort((a, b) => a.width * a.height - b.width * b.height);
  const pad = 40;
  for (const g of order) {
    const ids = new Set([...(membership.get(g.id) || []), ...(add[g.id] || [])]);
    for (const r of remove[g.id] || []) ids.delete(r);
    const members = [...ids].map((id) => byId.get(id)).filter((n) => n && n !== g);
    if (!members.length) continue; // an emptied group keeps its size
    const minX = Math.min(...members.map((n) => n.x)); const minY = Math.min(...members.map((n) => n.y));
    const maxX = Math.max(...members.map((n) => n.x + n.width)); const maxY = Math.max(...members.map((n) => n.y + n.height));
    const labelW = String(g.label || '').length * 9 + 2 * pad;
    g.x = minX - pad; g.y = minY - pad;
    g.width = Math.max(maxX - minX + 2 * pad, labelW);
    g.height = maxY - minY + 2 * pad;
    // Cards and groups that aren't part of this group must not end up inside it.
    // Groups around this one: known as containing it, or (for a new group) containing all its contents.
    const ancestors = [...membership].filter(([gid, mem]) => gid !== g.id && (mem.has(g.id) || (ids.size && [...ids].every((id) => mem.has(id))))).map(([id]) => id);
    const keep = new Set([g.id, ...ids, ...ancestors]);
    const ownedElsewhere = (id) => [...membership].some(([gid, mem]) => gid !== id && mem.has(id) && !keep.has(gid));
    // Something above would sit under the frame or its label tab: move the group (with its contents) down.
    const withLabel = { x: g.x, y: g.y - 30, width: g.width, height: g.height + 30 };
    const above = data.nodes.filter((b) => !keep.has(b.id) && b.y < g.y && boxesOverlap(withLabel, b, 10) && !ownedElsewhere(b.id));
    if (above.length) {
      const dy = Math.max(...above.map((b) => b.y + b.height + 70 - g.y));
      g.y += dy;
      for (const m of members) m.y += dy;
    }
    clearBelow(data, g, keep, membership);
  }
}

/**
 * Move nodes that overlap `start` (and aren't in `keep`) down below it, cascading. A group moves
 * with everything inside it; a card inside some other group is left to that group.
 */
export function clearBelow(data, start, keep, membership) {
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const parentsOf = (id) => [...membership].filter(([gid, mem]) => gid !== id && mem.has(id)).map(([gid]) => gid);
  const queue = [start];
  const moved = new Set();
  while (queue.length) {
    const a = queue.shift();
    for (const b of data.nodes) {
      if (b === a || keep.has(b.id) || moved.has(b.id) || b.y < a.y || !boxesOverlap(a, b, 20)) continue;
      if (parentsOf(b.id).some((gid) => !keep.has(gid))) continue; // its own group moves it
      const dy = a.y + a.height + 40 - b.y;
      const inner = b.type === 'group' ? [...(membership.get(b.id) || [])].map((id) => byId.get(id)).filter(Boolean) : [];
      for (const n of [b, ...inner]) { n.y += dy; moved.add(n.id); }
      queue.push(b);
    }
  }
}

/** Cards in the same group (or ungrouped cards) as `node`, per the membership before a change. */
export function canvasScope(node, nodes, membership) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const holders = [...membership].filter(([gid, mem]) => gid !== node.id && mem.has(node.id));
  if (!holders.length) {
    const inAny = new Set([...membership.values()].flatMap((m) => [...m]));
    return nodes.filter((n) => !inAny.has(n.id) && n !== node);
  }
  // The smallest group holding it is its direct parent.
  holders.sort((a, b) => a[1].size - b[1].size);
  return [...holders[0][1]].map((id) => byId.get(id)).filter((n) => n && n !== node);
}

/** After `node` got shorter by `dh`, cards stacked directly under it move up too, and so on. */
export function pullUpStacked(node, oldBottom, dh, scope) {
  const frontier = [{ x: node.x, w: node.width, bottom: oldBottom }];
  const moved = new Set([node]);
  while (frontier.length) {
    const f = frontier.shift();
    for (const b of scope) {
      if (moved.has(b) || b.type === 'group') continue;
      const below = b.x < f.x + f.w && b.x + b.width > f.x && b.y >= f.bottom && b.y - f.bottom <= 60;
      if (!below) continue;
      const ob = b.y + b.height;
      b.y -= dh;
      moved.add(b);
      frontier.push({ x: b.x, w: b.width, bottom: ob });
    }
  }
}

/** After `node` grew, move cards in the same scope that it now covers down, and so on. */
export function pushDownCovered(node, scope) {
  const queue = [node];
  const moved = new Set([node]);
  while (queue.length) {
    const a = queue.shift();
    for (const b of scope) {
      if (moved.has(b) || b.type === 'group' || b.y < a.y) continue;
      if (boxesOverlap(a, b, 20)) { b.y = a.y + a.height + 40; moved.add(b); queue.push(b); }
    }
  }
  moved.delete(node);
  return [...moved];
}

export function canvasId() {
  let id = '';
  for (let i = 0; i < 16; i++) id += Math.floor(Math.random() * 16).toString(16);
  return id;
}
