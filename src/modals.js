import { Modal, Notice, setIcon } from 'obsidian';
import { toolSignature } from './tool-args.js';
import { VaultTools } from './vault-tools.js';

export class ConfirmEditModal extends Modal {
  /**
   * @param {any} app
   * @param {{ title: string, path: string, diff?: any[] | null, note?: string | null, approveText?: string, rejectText?: string, onApproveAll?: () => void }} opts
   *   onApproveAll: offers "Apply all for this answer"
   * @param {(ok: boolean) => void} resolve
   */
  constructor(app, opts, resolve) {
    super(app);
    this.opts = opts;
    this.resolve = resolve;
    this.answered = false;
  }

  onOpen() {
    const { contentEl } = this;
    const { title, path, diff, note, approveText = 'Apply', rejectText = 'Reject', onApproveAll } = this.opts;
    this.modalEl.addClass('vco-modal');
    contentEl.createEl('h3', { text: title });
    contentEl.createDiv({ cls: 'vco-modal-path', text: path });
    if (note) contentEl.createDiv({ cls: 'vco-modal-note', text: note });
    if (diff) {
      const pre = contentEl.createDiv({ cls: 'vco-diff' });
      // Collapse long unchanged stretches.
      const keep = new Array(diff.length).fill(false);
      diff.forEach((d, i) => {
        if (d.type !== ' ') for (let k = Math.max(0, i - 3); k <= Math.min(diff.length - 1, i + 3); k++) keep[k] = true;
      });
      let skipped = 0;
      const flushSkip = () => {
        if (skipped) pre.createDiv({ cls: 'vco-diff-skip', text: `… ${skipped} unchanged line${skipped > 1 ? 's' : ''} …` });
        skipped = 0;
      };
      diff.forEach((d, i) => {
        if (!keep[i]) { skipped++; return; }
        flushSkip();
        const cls = d.type === '+' ? 'vco-diff-add' : d.type === '-' ? 'vco-diff-del' : 'vco-diff-ctx';
        pre.createDiv({ cls, text: `${d.type} ${d.line}` });
      });
      flushSkip();
    }
    const row = contentEl.createDiv({ cls: 'modal-button-container' });
    const reject = row.createEl('button', { text: rejectText });
    reject.onclick = () => this.answer(false);
    if (onApproveAll) {
      const all = row.createEl('button', { text: 'Apply all for this answer', attr: { title: 'Apply this and every further change of this answer without asking. The next message asks again.' } });
      all.onclick = () => { onApproveAll(); this.answer(true); };
    }
    const approve = row.createEl('button', { text: approveText, cls: 'mod-cta', attr: { title: 'Ctrl/Cmd+Enter' } });
    approve.onclick = () => this.answer(true);
    // The dialog can open while you're typing: no button has the focus, so Enter or Space can't
    // approve by accident. Ctrl/Cmd+Enter approves.
    this.modalEl.tabIndex = -1;
    this.modalEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.answer(true); } });
    window.setTimeout(() => this.modalEl.focus(), 0);
  }

  answer(ok) {
    if (this.answered) return;
    this.answered = true;
    this.resolve(ok);
    this.close();
  }

  onClose() {
    this.contentEl.empty();
    if (!this.answered) { this.answered = true; this.resolve(false); }
  }
}

export class ToolLogModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; }
  onOpen() {
    const log = (this.plugin.toolLog || []).slice().reverse();
    this.modalEl.addClass('vco-modal');
    this.contentEl.createEl('h3', { text: `Recent tool calls (${log.length})` });
    if (!log.length) { this.contentEl.createDiv({ cls: 'vco-modal-note', text: 'No tool calls yet in this session.' }); return; }
    const fails = log.filter((e) => !e.ok).length;
    this.contentEl.createDiv({ cls: 'vco-modal-note', text: `${fails} of ${log.length} failed. Newest first.` });
    const text = log.map((e) => `${e.ok ? '✓' : '✗'} ${e.time.toLocaleTimeString()}  ${e.model}\n  ${e.name}(${typeof e.args === 'string' ? e.args : JSON.stringify(e.args)})\n  → ${e.result.replace(/\n/g, '\n    ')}`).join('\n\n');
    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const copy = row.createEl('button', { text: 'Copy', cls: 'mod-cta' });
    copy.onclick = async () => { try { await navigator.clipboard.writeText(text); copy.setText('Copied'); } catch (_) { copy.setText('Copy failed'); } };
    this.contentEl.createEl('pre', { cls: 'vco-tool-list', text });
  }
  onClose() { this.contentEl.empty(); }
}

export class ToolListModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; }
  onOpen() {
    const tools = new VaultTools(this.plugin);
    const on = tools.definitions(true);
    const off = tools.disabledToolNames();
    const ref = on.map(toolSignature).join('\n') + (off.length ? `\n\nTurned off in settings: ${off.join(', ')}` : '');
    this.modalEl.addClass('vco-modal');
    this.contentEl.createEl('h3', { text: `Tools (${on.length})` });
    this.contentEl.createDiv({ cls: 'vco-modal-note', text: 'Reading tools are always available. The others need "Allow edits" in the chat panel; each change asks for approval first.' });
    this.contentEl.createEl('pre', { cls: 'vco-tool-list', text: ref });
  }
  onClose() { this.contentEl.empty(); }
}

/** Saved chats: search, open, rename, save as note, delete. */
export class ChatHistoryModal extends Modal {
  constructor(app, plugin, view) { super(app); this.plugin = plugin; this.view = view; }

  async onOpen() {
    this.modalEl.addClass('vco-modal', 'vco-history-modal');
    const { contentEl } = this;
    contentEl.createEl('h3', { text: 'Chat history' });
    if (this.plugin.settings.saveChats === false) contentEl.createDiv({ cls: 'vco-modal-note', text: 'Saving chats is turned off in settings, so new chats aren\'t added here.' });
    const search = contentEl.createEl('input', { type: 'search', cls: 'vco-history-search', attr: { placeholder: 'Search chats…' } });
    this.listEl = contentEl.createDiv({ cls: 'vco-history-list' });
    this.chats = await this.plugin.chats.list();
    let timer = null;
    search.oninput = () => { window.clearTimeout(timer); timer = window.setTimeout(() => this.render(search.value), 120); };
    await this.render('');
    search.focus();
  }

  /** List the chats that match, by title and by what was said in them. */
  async render(q) {
    const el = this.listEl;
    this.query = q;
    const list = await this.plugin.chats.searchText(q, this.chats);
    if (this.query !== q) return; // typed on meanwhile
    el.empty();
    if (!list.length) { el.createDiv({ cls: 'vco-modal-note', text: this.chats.length ? 'No chats match.' : 'No saved chats yet.' }); return; }
    for (const { chat: c, snippet } of list) {
      const row = el.createDiv({ cls: `vco-history-row${c.id === this.view.chatId ? ' is-current' : ''}` });
      const main = row.createDiv({ cls: 'vco-history-main' });
      main.createDiv({ cls: 'vco-history-title', text: c.title || 'Untitled chat' });
      main.createDiv({ cls: 'vco-history-meta', text: `${new Date(c.updated || c.created || 0).toLocaleString()} · ${c.turns || 0} question${c.turns === 1 ? '' : 's'}` });
      if (snippet) main.createDiv({ cls: 'vco-history-snippet', text: snippet });
      main.onclick = async () => {
        try { await this.view.loadChat(c.id); this.close(); } catch (e) { new Notice(`Vault chat: couldn't open the chat: ${e.message}`); }
      };
      const btn = (icon, label, fn) => {
        const b = row.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
        try { setIcon(b, icon); } catch (_) { b.setText(label); }
        b.onclick = async (e) => { e.stopPropagation(); try { await fn(); } catch (err) { new Notice(`Vault chat: ${err.message}`); } };
      };
      btn('pencil', 'Rename', async () => {
        // (window.prompt isn't available in Obsidian: edit the title in place.)
        const titleEl = main.querySelector('.vco-history-title');
        const input = createEl('input', { type: 'text', cls: 'vco-history-rename', value: c.title || '' });
        titleEl.replaceWith(input);
        input.focus(); input.select();
        input.onclick = (e) => e.stopPropagation();
        const done = async (save) => {
          input.onblur = null;
          const title = input.value.trim();
          if (save && title && title !== c.title) {
            await this.plugin.chats.rename(c.id, title);
            if (c.id === this.view.chatId) this.view.chatTitle = title;
            c.title = title;
          }
          this.render(q);
        };
        input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); done(true); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); } };
        input.onblur = () => done(true);
      });
      btn('file-down', 'Save as note', async () => {
        const f = await this.plugin.exportChatNote(await this.plugin.chats.load(c.id));
        new Notice(`Vault chat: saved ${f.path}`);
      });
      btn('trash-2', 'Delete', async () => {
        if (!window.confirm(`Delete "${c.title}"?`)) return;
        await this.plugin.chats.remove(c.id);
        this.chats = this.chats.filter((x) => x.id !== c.id);
        if (c.id === this.view.chatId) this.view.chatId = null;
        this.render(q);
      });
    }
  }

  onClose() { this.contentEl.empty(); }
}

const REWRITE_PRESETS = {
  clearer: 'Rewrite this to be clearer and easier to read. Keep the meaning, the language and the Markdown formatting.',
  shorter: 'Make this shorter and more concise. Keep the key points, the language and the Markdown formatting.',
  grammar: 'Fix spelling, grammar and punctuation only. Change nothing else.',
  formal: 'Rewrite this in a more formal, professional tone. Keep the meaning and the Markdown formatting.',
  casual: 'Rewrite this in a more casual, friendly tone. Keep the meaning and the Markdown formatting.',
  bullets: 'Turn this into a well-organised bullet list.',
  english: 'Translate this into English. Keep the Markdown formatting.',
};

/** Rewrite the selected text with the chat model, then replace it, insert below or copy. */
export class RewriteModal extends Modal {
  constructor(app, plugin, editor, file) {
    super(app);
    this.plugin = plugin; this.editor = editor; this.file = file;
    this.from = editor.getCursor('from'); this.to = editor.getCursor('to');
    this.original = editor.getRange(this.from, this.to);
    this.result = '';
  }

  onOpen() {
    const { contentEl } = this;
    this.modalEl.addClass('vco-modal', 'vco-rewrite-modal');
    contentEl.createEl('h3', { text: 'Rewrite selection' });
    const row = contentEl.createDiv({ cls: 'vco-rewrite-row' });
    const preset = row.createEl('select', { cls: 'dropdown' });
    for (const [k, label] of Object.entries({ clearer: 'Clearer', shorter: 'Shorter', grammar: 'Fix spelling & grammar', formal: 'More formal', casual: 'More casual', bullets: 'As a bullet list', english: 'Translate to English', custom: 'Custom…' })) preset.createEl('option', { value: k, text: label });
    const instr = contentEl.createEl('textarea', { cls: 'vco-rewrite-instr', attr: { rows: '2' } });
    instr.value = REWRITE_PRESETS.clearer;
    preset.onchange = () => { instr.value = REWRITE_PRESETS[preset.value] || ''; if (preset.value === 'custom') instr.focus(); };
    instr.oninput = () => { if (instr.value !== REWRITE_PRESETS[preset.value]) preset.value = 'custom'; };
    this.out = contentEl.createDiv({ cls: 'vco-rewrite-out', text: '' });
    const bar = contentEl.createDiv({ cls: 'vco-rewrite-bar' });
    const go = bar.createEl('button', { cls: 'mod-cta', text: 'Rewrite' });
    this.replaceBtn = bar.createEl('button', { text: 'Replace selection' });
    this.insertBtn = bar.createEl('button', { text: 'Insert below' });
    this.copyBtn = bar.createEl('button', { text: 'Copy' });
    this.setReady(false);
    go.onclick = async () => {
      if (this.abort) { this.abort.abort(); return; }
      go.setText('Stop');
      try { await this.run(instr.value.trim() || REWRITE_PRESETS.clearer); } finally { go.setText('Rewrite again'); this.abort = null; }
    };
    this.replaceBtn.onclick = () => this.apply('replace');
    this.insertBtn.onclick = () => this.apply('insert');
    this.copyBtn.onclick = async () => { await navigator.clipboard.writeText(this.result); new Notice('Copied.'); };
  }

  setReady(on) { for (const b of [this.replaceBtn, this.insertBtn, this.copyBtn]) b.disabled = !on; }

  async run(instruction) {
    const p = this.plugin;
    this.setReady(false);
    this.result = '';
    this.out.setText('…');
    this.out.addClass('vco-live');
    this.abort = new AbortController();
    let text = '';
    const show = () => { this.out.setText(text.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim() || '…'); };
    try {
      const res = await p.chat([
        { role: 'system', content: 'You rewrite text as instructed. Reply with only the rewritten text: no preamble, no quotes around it, no explanation.' },
        { role: 'user', content: `${instruction}\n\nText:\n${this.original}` },
      ], (piece) => { text += piece; show(); }, this.abort.signal, null, { think: false });
      this.result = String(res.content || text).replace(/<think>[\s\S]*?(<\/think>|$)/g, '').replace(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/, '$1').trim();
      this.out.setText(this.result || '(empty)');
      this.setReady(!!this.result);
    } catch (e) {
      this.out.setText(e.name === 'AbortError' ? '(stopped)' : `Error: ${e.message}`);
    } finally {
      this.out.removeClass('vco-live');
    }
  }

  apply(how) {
    const ed = this.editor;
    if (ed.getRange(this.from, this.to) !== this.original) { new Notice('The selected text changed meanwhile; copy the result instead.'); return; }
    if (how === 'replace') ed.replaceRange(this.result, this.from, this.to);
    else ed.replaceRange(`\n\n${this.result}`, this.to);
    this.close();
  }

  onClose() { if (this.abort) this.abort.abort(); this.contentEl.empty(); }
}
