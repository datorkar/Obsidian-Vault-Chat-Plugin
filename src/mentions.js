/* ------------------------------ @ mentions ------------------------------ */
// In the chat input, @ opens a list of notes and folders. A chosen note is written as
// @[[Note name]] and sent in full with the message; a folder is written as @Folder/Sub/ and limits
// the vault search to that folder.

/**
 * The @-word being typed at the caret, if any: { start, query } (start = index of "@").
 * Not after a letter or digit (so e-mail addresses don't trigger it), and only until a newline.
 */
export function mentionAt(text, caret) {
  const before = String(text || '').slice(0, caret);
  const m = /(^|[^\p{L}\p{N}_])@(\[\[[^\]\n]*|[^\s@[\]]*)$/u.exec(before);
  if (!m) return null;
  const start = before.length - m[2].length - 1;
  return { start, query: m[2].replace(/^\[\[/, '') };
}

/** The mentions in a message: notes (link text, without alias) and folders (no trailing slash). */
export function parseMentions(text) {
  const notes = []; const folders = [];
  const t = String(text || '');
  for (const m of t.matchAll(/@\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g)) if (!notes.includes(m[1].trim())) notes.push(m[1].trim());
  for (const m of t.matchAll(/(^|[^\p{L}\p{N}_[])@((?:[^\s@[\]/]+\/)+)(?=\s|$|[.,;:!?)])/gu)) {
    const f = m[2].replace(/\/+$/, '');
    if (f && !folders.includes(f)) folders.push(f);
  }
  return { notes, folders };
}

/**
 * Rank items ({ label, path, kind }) for a query: prefix of the name first, then words that start
 * with it, then anywhere in the path. Returns the best `max`.
 */
export function rankMentionItems(items, query, max = 8) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return items.slice(0, max);
  const scored = [];
  for (const it of items) {
    const name = it.label.toLowerCase();
    const path = it.path.toLowerCase();
    let s = -1;
    if (name === q) s = 0;
    else if (name.startsWith(q)) s = 1;
    else if (name.split(/[\s_\-./]+/).some((w) => w.startsWith(q))) s = 2;
    else if (name.includes(q)) s = 3;
    else if (path.includes(q)) s = 4;
    if (s >= 0) scored.push({ it, s, len: path.length });
  }
  scored.sort((a, b) => a.s - b.s || a.len - b.len);
  return scored.slice(0, max).map((x) => x.it);
}

/** Text to insert for a chosen item. */
export function mentionText(item) {
  return item.kind === 'folder' ? `@${item.path.replace(/\/+$/, '')}/ ` : `@[[${item.link || item.label}]] `;
}
