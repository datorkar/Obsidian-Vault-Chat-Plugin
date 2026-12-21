/* ------------------------------ saved chats ------------------------------ */
// Conversations are kept as one JSON file each under <plugin dir>/chats/, with a small
// chats/index.json listing them (so the history list doesn't read every chat).

import { normalizePath } from 'obsidian';

/** A source as stored with a saved answer: enough to show and open it again. */
export function slimSource(src) {
  const out = {};
  for (const k of ['path', 'heading', 'kind', 'url', 'title', 'via']) if (src[k] != null && src[k] !== '') out[k] = src[k];
  return out;
}

/** Chat title from its first question. */
export function chatTitle(text) {
  const t = String(text || '').replace(/@\[\[([^\]]+)\]\]/g, '$1').replace(/\s+/g, ' ').trim();
  if (!t) return 'Untitled chat';
  return t.length > 60 ? t.slice(0, 57).replace(/\s+\S*$/, '') + '…' : t;
}

export function newChatId(now = Date.now()) {
  return `${new Date(now).toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * A saved chat as a Markdown note: the questions and answers, with each answer's cited sources
 * as links. Citations [n] stay in the text and match the numbered list under the answer.
 */
export function chatToMarkdown(chat) {
  const date = new Date(chat.created || Date.now()).toISOString().slice(0, 10);
  const lines = [
    '---',
    'type: vault-chat',
    `created: ${date}`,
    chat.model ? `model: ${JSON.stringify(chat.model)}` : null,
    '---',
    '',
    `# ${chat.title || 'Chat'}`,
    '',
  ].filter((l) => l !== null);
  const link = (src) => (src.url
    ? `[${String(src.title || src.url).replace(/[[\]]/g, '')}](${src.url})`
    : `[[${String(src.path || '').replace(/\.md$/, '')}${src.heading && (src.kind || 'note') === 'note' ? '#' + src.heading.split(' > ').pop() : ''}]]`);
  for (const m of chat.transcript || []) {
    if (m.role === 'user') {
      lines.push(`## ${m.research ? 'Research: ' : ''}${String(m.text).split('\n')[0].slice(0, 120)}`);
      if (String(m.text).includes('\n') || String(m.text).length > 120) lines.push('', `> ${String(m.text).replace(/\n/g, '\n> ')}`);
      if (m.images && m.images.length) lines.push('', `*Images: ${m.images.join(', ')}*`);
      lines.push('');
    } else if (m.role === 'assistant') {
      lines.push(String(m.text || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim() || '*(no answer)*', '');
      if (m.actions && m.actions.length) lines.push(...m.actions.map((a) => `- ${a.kind === 'edit' ? '✏️' : '🔎'} ${a.label}`), '');
      const cited = new Set(m.cited || []);
      const srcs = (m.sources || []).map((s, i) => ({ s, n: i + 1 })).filter((x) => cited.has(x.n));
      if (srcs.length) lines.push('**Sources**', ...srcs.map(({ s, n }) => `${n}. ${link(s)}`), '');
    } else if (m.role === 'note') {
      lines.push(`*${m.text}*`, '');
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

export const searchWords = (query) => String(query || '').toLowerCase().split(/\s+/).filter(Boolean);

/** Everything said in a chat, without the model's reasoning. */
function chatText(chat) {
  return (chat.transcript || []).map((m) => String(m.text || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '')).join('\n').replace(/\s+/g, ' ');
}

function snippetAt(text, at) {
  const lead = text.slice(Math.max(0, at - 40), at);
  const from = at - (at > 40 ? lead.replace(/^\S*\s/, '') : lead).length; // from a whole word
  const to = Math.min(text.length, at + 100);
  return `${from ? '…' : ''}${text.slice(from, to).trim()}${to < text.length ? '…' : ''}`;
}

export class ChatStore {
  /** @param {any} plugin needs app.vault.adapter and manifest.dir */
  constructor(plugin) { this.plugin = plugin; }

  get adapter() { return this.plugin.app.vault.adapter; }
  get dir() { return normalizePath(`${this.plugin.manifest.dir}/chats`); }
  path(id) { return normalizePath(`${this.dir}/${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.json`); }
  get indexPath() { return normalizePath(`${this.dir}/index.json`); }

  async ensureDir() {
    if (!(await this.adapter.exists(this.dir))) await this.adapter.mkdir(this.dir);
  }

  /** [{ id, title, created, updated, turns }], newest first. */
  async list() {
    try {
      if (!(await this.adapter.exists(this.indexPath))) return [];
      const list = JSON.parse(await this.adapter.read(this.indexPath));
      return Array.isArray(list) ? list.sort((a, b) => (b.updated || 0) - (a.updated || 0)) : [];
    } catch (e) {
      console.warn('[vault-chat] chat list unreadable', e);
      return [];
    }
  }

  /**
   * Chats whose title or messages contain every word of `query`, in the order of `chats`:
   * { chat, snippet } with the text around the first word found in the messages ('' if the title
   * has them all). Chats are read once and kept while this store lives.
   */
  async searchText(query, chats) {
    const words = searchWords(query);
    if (!words.length) return chats.map((chat) => ({ chat, snippet: '' }));
    /** @type {Map<string, { updated: number, text: string }>} */
    const texts = this.texts || (this.texts = new Map());
    const todo = chats.filter((c) => { const t = texts.get(c.id); return !t || t.updated !== c.updated; });
    const worker = async () => {
      for (let c = todo.pop(); c; c = todo.pop()) {
        let text = '';
        try { text = chatText(await this.load(c.id)); } catch (_) { /* unreadable: only its title is searched */ }
        texts.set(c.id, { updated: c.updated, text });
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    const out = [];
    for (const chat of chats) {
      const title = String(chat.title || '').toLowerCase();
      const { text } = texts.get(chat.id) || { text: '' };
      const lower = text.toLowerCase();
      const inText = words.filter((w) => !title.includes(w));
      if (inText.every((w) => lower.includes(w))) out.push({ chat, snippet: inText.length ? snippetAt(text, lower.indexOf(inText[0])) : '' });
    }
    return out;
  }

  async writeList(list) {
    await this.ensureDir();
    await this.adapter.write(this.indexPath, JSON.stringify(list));
  }

  async load(id) {
    return JSON.parse(await this.adapter.read(this.path(id)));
  }

  /** Save a chat and update the list; keeps at most `max` chats (oldest dropped). */
  save(chat, max = 200) {
    // One at a time: each save rewrites the list.
    const run = (this.saving || Promise.resolve()).then(() => this.writeChat(chat, max));
    this.saving = run.catch(() => {});
    return run;
  }

  async writeChat(chat, max) {
    await this.ensureDir();
    chat.updated = Date.now();
    await this.adapter.write(this.path(chat.id), JSON.stringify(chat));
    let list = (await this.list()).filter((c) => c.id !== chat.id);
    list.unshift({ id: chat.id, title: chat.title, created: chat.created, updated: chat.updated, turns: (chat.transcript || []).filter((m) => m.role === 'user').length });
    const limit = Math.max(1, Number(max) || 200);
    for (const old of list.slice(limit)) await this.remove(old.id, { keepList: true });
    list = list.slice(0, limit);
    await this.writeList(list);
  }

  async rename(id, title) {
    const chat = await this.load(id);
    chat.title = String(title || '').trim() || chat.title;
    await this.save(chat, Infinity);
  }

  async remove(id, { keepList = false } = {}) {
    try { if (await this.adapter.exists(this.path(id))) await this.adapter.remove(this.path(id)); } catch (_) { /* already gone */ }
    if (!keepList) await this.writeList((await this.list()).filter((c) => c.id !== id));
  }
}
