import { Component, ItemView, MarkdownRenderer, Notice, Platform, TFile, normalizePath, setIcon } from 'obsidian';
import { canvasCardLabel, canvasId, shortCanvasIds } from './canvas.js';
import { AGENT_PROMPT, MEMORY_SUMMARY_PROMPT, NUDGE_PROMPT, READONLY_PROMPT, RESEARCH_CONDENSE_PROMPT, RESEARCH_EXTRACT_PROMPT, RESEARCH_PLAN_PROMPT, RESEARCH_REPORT_PROMPT, VIEW_TYPE, WEB_PROMPT, parseResearchPlan } from './constants.js';
import { BlockRenderer, latestQueue } from './stream-render.js';
import { IMAGE_MIME, SourceRegister, citedNumbers, claimsChange, estimateTokens, hideToolMarkup, imageQuestionPrompt, isImageExt, likelyUsed, looksLikeEditRequest, parseTextToolCalls, replaceCitations, splitThinking } from './helpers.js';
import { bytesToB64, dot, embedPrefixes, fileKind, mergeAdjacentHits, stripFrontmatter } from './indexing.js';
import { OllamaSetupModal, canOfferOllamaSetup } from './installer.js';
import { mimeFromB64, parseRef } from './providers.js';
import { toolReference } from './tool-args.js';
import { WRITE_TOOLS } from './tool-defs.js';
import { VaultTools } from './vault-tools.js';
import { parseInlineFilters } from './search.js';
import { chatTitle, chatToMarkdown, newChatId, slimSource } from './chats.js';
import { mentionAt, mentionText, parseMentions, rankMentionItems } from './mentions.js';
import { ChatHistoryModal } from './modals.js';
import { KnownUrls, safeAnswerMarkdown, urlKey } from './web-safety.js';

/**
 * One conversation. Each answer keeps the conversation it belongs to, so an answer that is stopped
 * by "New chat" or by opening another chat is still recorded in its own.
 */
function newConversation() {
  return {
    /** @type {any[]} { role, content } (content without injected context) */ history: [],
    /** @type {any[]} what was shown, for saving: { role: 'user' | 'assistant' | 'note', … } */ transcript: [],
    /** @type {string | null} saved chat this conversation belongs to (set at its first answer) */ chatId: null,
    /** @type {number | null} */ chatCreated: null,
    /** @type {string | null} */ chatTitle: null,
    /** @type {any} */ summary: null,
    /** @type {Map<number, any>} */ turnVecs: new Map(),
    urls: new KnownUrls(), // web addresses the model may open without asking
  };
}

const isWriteTool = (name) => WRITE_TOOLS.some((t) => t.function.name === name);

/** An answer for the history: [n] numbers restart with each answer, so they become file names. */
function namedCitations(text, register) {
  return replaceCitations(text, (nums) => {
    const names = nums.map((n) => register.get(n)).filter(Boolean).map((src) => src.path || src.url);
    return names.length ? `(${names.join(', ')})` : null;
  });
}

const stoppedError = () => Object.assign(new Error('stopped'), { name: 'AbortError' });
const throwIfStopped = (/** @type {AbortSignal} */ signal) => { if (signal.aborted) throw stoppedError(); };

/** The promise's result, or an AbortError as soon as the signal aborts (the work itself may go on). */
function orStopped(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(stoppedError());
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/* ------------------------------ chat view ------------------------------ */

export class ChatView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.conv = newConversation();
    this.lastTurn = null; // the newest question and answer on screen, for "Regenerate" and "Edit question"
    this.abort = null;
    this.useVault = true;
    this.attachments = []; // { name, blob, url }
    this.objectUrls = [];
  }

  get history() { return this.conv.history; }
  get transcript() { return this.conv.transcript; }
  get chatId() { return this.conv.chatId; }
  set chatId(id) { this.conv.chatId = id; }
  set chatTitle(title) { this.conv.chatTitle = title; }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Vault chat'; }
  getIcon() { return 'message-square'; }

  /** Kept in Obsidian's workspace layout, so the chat on screen is there again after a restart. */
  getState() { return Object.assign({}, super.getState(), { chatId: this.chatId }); }

  async setState(state, result) {
    await super.setState(state, result);
    const id = state && state.chatId;
    if (!id || this.chatId === id) return;
    try { await this.loadChat(id, { ifUnused: true }); } catch (_) { /* deleted since */ }
  }

  /** Another chat is on screen: have Obsidian save the layout (with getState above). */
  chatChanged() {
    const ws = /** @type {any} */ (this.app.workspace);
    if (ws.requestSaveLayout) ws.requestSaveLayout();
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('vco-root');

    const header = root.createDiv({ cls: 'vco-header' });
    this.statsEl = header.createDiv({ cls: 'vco-stats' });
    const btns = header.createDiv({ cls: 'vco-header-buttons' });
    const histBtn = btns.createEl('button', { cls: 'clickable-icon vco-icon-btn', attr: { 'aria-label': 'Chat history' } });
    try { setIcon(histBtn, 'history'); } catch (_) { histBtn.setText('History'); }
    histBtn.onclick = () => new ChatHistoryModal(this.app, this.plugin, this).open();
    const exportBtn = btns.createEl('button', { cls: 'clickable-icon vco-icon-btn', attr: { 'aria-label': 'Save chat as note' } });
    try { setIcon(exportBtn, 'file-down'); } catch (_) { exportBtn.setText('Export'); }
    exportBtn.onclick = () => this.exportChat();
    const newBtn = btns.createEl('button', { cls: 'clickable-icon vco-icon-btn', attr: { 'aria-label': 'New chat' } });
    try { setIcon(newBtn, 'message-square-plus'); } catch (_) { newBtn.setText('New chat'); }
    newBtn.onclick = () => this.reset();

    this.messagesEl = root.createDiv({ cls: 'vco-messages' });
    // Scrolling up while an answer streams stops the auto-scroll; scrolling back down resumes it.
    this.followBottom = true;
    this.messagesEl.addEventListener('scroll', () => {
      const m = this.messagesEl;
      this.followBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 60;
      this.updateJump();
    }, { passive: true });
    // Esc stops the answer (unless it just closed the @ list).
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || !this.abort) return;
      e.preventDefault(); e.stopPropagation();
      this.stop();
    });
    this.messagesEl.on('click', 'a.internal-link', (evt, a) => {
      evt.preventDefault();
      const href = a.getAttr('data-href') || a.getAttr('href');
      if (href) this.app.workspace.openLinkText(href, '', evt.ctrlKey || evt.metaKey);
    });

    const footer = root.createDiv({ cls: 'vco-footer' });
    this.jumpBtn = footer.createEl('button', { cls: 'vco-jump vco-hidden', attr: { 'aria-label': 'Jump to the latest message' } });
    try { setIcon(this.jumpBtn, 'arrow-down'); } catch (_) { this.jumpBtn.setText('↓'); }
    this.jumpBtn.onclick = () => this.scrollDown(true);
    const toggles = footer.createDiv({ cls: 'vco-toggles' });
    const vaultLbl = toggles.createEl('label');
    const vaultCb = vaultLbl.createEl('input', { type: 'checkbox' });
    vaultCb.checked = this.useVault;
    vaultCb.onchange = () => { this.useVault = vaultCb.checked; };
    vaultLbl.appendText(' Search vault');
    const webLbl = toggles.createEl('label', { attr: { title: 'Let the model search the web and read pages. Your search terms go to the search service set in settings.' } });
    const webCb = webLbl.createEl('input', { type: 'checkbox' });
    webCb.checked = this.plugin.settings.webSearch !== false;
    webCb.onchange = async () => { this.plugin.settings.webSearch = webCb.checked; await this.plugin.saveSettings(); };
    webLbl.appendText(' Web search');
    this.webCb = webCb;
    const activeLbl = toggles.createEl('label');
    const activeCb = activeLbl.createEl('input', { type: 'checkbox' });
    activeCb.checked = this.plugin.settings.includeActiveNote;
    activeCb.onchange = async () => {
      this.plugin.settings.includeActiveNote = activeCb.checked;
      await this.plugin.saveSettings();
    };
    activeLbl.appendText(' Include open window');
    const editLbl = toggles.createEl('label', { attr: { title: 'Let the model create and change notes, canvases and bases (asks first if "Ask before each edit" is on).' } });
    const editCb = editLbl.createEl('input', { type: 'checkbox' });
    editCb.checked = this.plugin.settings.allowEdits;
    editCb.onchange = async () => {
      this.plugin.settings.allowEdits = editCb.checked;
      await this.plugin.saveSettings();
    };
    editLbl.appendText(' Allow edits');
    this.editCb = editCb;
    this.thinkLbl = toggles.createEl('label', { cls: 'vco-think-toggle', attr: { title: 'Let the model reason before it answers. Often better answers and tool use, but slower.' } });
    const thinkCb = this.thinkLbl.createEl('input', { type: 'checkbox' });
    thinkCb.checked = this.plugin.settings.thinking !== false;
    thinkCb.onchange = async () => {
      this.plugin.settings.thinking = thinkCb.checked;
      await this.plugin.saveSettings();
    };
    this.thinkLbl.appendText(' Thinking');
    this.thinkCb = thinkCb;
    const resLbl = toggles.createEl('label', { attr: { title: 'Deep research: the model plans sub-questions (you can edit them), the plugin searches your vault and the web for each, and the model writes a cited report.' } });
    const resCb = resLbl.createEl('input', { type: 'checkbox' });
    resCb.checked = !!this.researchMode;
    resCb.onchange = () => { this.researchMode = resCb.checked; this.inputEl.placeholder = resCb.checked ? 'What should be researched?' : this.defaultPlaceholder; };
    resLbl.appendText(' Research');
    this.researchCb = resCb;
    this.thinkLbl.style.display = 'none';
    this.updateThinkToggle();

    this.attachEl = footer.createDiv({ cls: 'vco-attachments' });
    const inputRow = footer.createDiv({ cls: 'vco-input-row' });
    const fileInput = inputRow.createEl('input', { type: 'file', attr: { accept: 'image/png,image/jpeg,image/webp', multiple: '' } });
    fileInput.style.display = 'none';
    fileInput.onchange = () => {
      for (const f of Array.from(fileInput.files || [])) this.addAttachment(f, f.name);
      fileInput.value = '';
    };
    const attachBtn = inputRow.createEl('button', { cls: 'clickable-icon vco-attach', attr: { 'aria-label': 'Attach image' } });
    try { setIcon(attachBtn, 'image-plus'); } catch (_) { attachBtn.setText('+'); }
    attachBtn.onclick = () => fileInput.click();
    this.inputEl = inputRow.createEl('textarea', {
      cls: 'vco-input',
      attr: { placeholder: 'Ask about your vault…', title: 'Enter to send, Shift+Enter for a new line, Esc to stop an answer. Paste or drop images to include them.', rows: '2' },
    });
    this.defaultPlaceholder = this.inputEl.placeholder;
    this.inputEl.addEventListener('paste', (e) => {
      const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
      const imgs = items.filter((i) => i.kind === 'file' && i.type.startsWith('image/'));
      if (!imgs.length) return;
      e.preventDefault();
      imgs.forEach((i, n) => this.addAttachment(i.getAsFile(), `pasted-image-${n + 1}.${IMAGE_MIME[i.type] || 'png'}`));
    });
    footer.addEventListener('dragover', (e) => { e.preventDefault(); footer.addClass('vco-dragover'); });
    footer.addEventListener('dragleave', () => footer.removeClass('vco-dragover'));
    footer.addEventListener('drop', async (e) => {
      footer.removeClass('vco-dragover');
      const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []).filter((f) => f.type.startsWith('image/'));
      if (files.length) {
        e.preventDefault();
        files.forEach((f) => this.addAttachment(f, f.name));
        return;
      }
      // Dragged from Obsidian's file explorer: resolve the vault file.
      const text = e.dataTransfer && e.dataTransfer.getData('text/plain');
      const m = text && /!?\[\[([^\]|#]+)/.exec(text);
      const target = m && this.app.metadataCache.getFirstLinkpathDest(m[1], '');
      if (target instanceof TFile && isImageExt(target.extension)) {
        e.preventDefault();
        const buf = await this.app.vault.readBinary(target);
        const ext = target.extension.toLowerCase();
        this.addAttachment(new Blob([buf], { type: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg' }), target.path);
      }
    });
    this.sendBtn = inputRow.createEl('button', { cls: 'mod-cta vco-send', text: 'Send' });
    this.sendBtn.onclick = () => (this.abort ? this.stop() : this.send());
    this.mentionEl = footer.createDiv({ cls: 'vco-mentions vco-hidden' });
    this.inputEl.addEventListener('input', () => this.updateMentions());
    this.inputEl.addEventListener('blur', () => window.setTimeout(() => this.closeMentions(), 150));
    this.inputEl.addEventListener('keydown', (e) => {
      if (this.mention && this.mentionKey(e)) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!this.abort) this.send(); }
    });

    this.renderAttachments();
    this.refreshStats();
    this.showEmptyState();

    // Keep the input clear of Obsidian's floating status bar.
    const update = () => this.updateBottomInset();
    this.registerEvent(this.app.workspace.on('layout-change', update));
    this.registerEvent(this.app.workspace.on('css-change', update));
    this.registerDomEvent(window, 'resize', update);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(update);
      this.resizeObserver.observe(this.contentEl);
    }
    window.setTimeout(update, 0);
  }

  /** How far the status bar overlaps this panel's bottom edge, as a CSS variable. */
  updateBottomInset() {
    const root = this.contentEl;
    if (!root || !root.isConnected) return;
    let inset = 0;
    const bar = document.querySelector('.app-container .status-bar') || document.querySelector('.status-bar');
    // (offsetParent is always null for the fixed-position status bar, so check its boxes instead.)
    if (bar && bar.getClientRects().length > 0) {
      const b = bar.getBoundingClientRect();
      const r = root.getBoundingClientRect();
      const overlapsSideways = b.left < r.right && b.right > r.left;
      if (b.height > 0 && overlapsSideways && b.top < r.bottom) inset = Math.ceil(r.bottom - b.top);
    }
    inset = Math.max(0, Math.min(inset, 80));
    if (this.lastInset !== inset) {
      this.lastInset = inset;
      root.style.setProperty('--vco-bottom-inset', `${inset}px`);
    }
  }

  async onClose() {
    if (this.resizeObserver) { this.resizeObserver.disconnect(); this.resizeObserver = null; }
    this.stop();
    for (const u of this.objectUrls) URL.revokeObjectURL(u);
    this.objectUrls = [];
  }

  addAttachment(blob, name) {
    if (!blob) return;
    if (!IMAGE_MIME[blob.type]) { new Notice(`Vault chat: ${name} isn't a PNG, JPEG or WebP image.`); return; }
    const maxMB = Number(this.plugin.settings.maxImageMB) || 10;
    if (blob.size > maxMB * 1e6) { new Notice(`Vault chat: ${name} is larger than ${maxMB} MB.`); return; }
    if (this.attachments.length >= Number(this.plugin.settings.maxChatImages)) {
      new Notice(`Vault chat: at most ${this.plugin.settings.maxChatImages} images per message.`);
      return;
    }
    const url = URL.createObjectURL(blob);
    this.objectUrls.push(url);
    this.attachments.push({ name, blob, url });
    this.renderAttachments();
  }

  renderAttachments() {
    this.attachEl.empty();
    this.attachEl.toggleClass('vco-hidden', !this.attachments.length);
    this.attachments.forEach((a, i) => {
      const chip = this.attachEl.createDiv({ cls: 'vco-thumb' });
      chip.createEl('img', { attr: { src: a.url, alt: a.name, title: a.name } });
      const x = chip.createEl('button', { cls: 'vco-thumb-remove', text: '×', attr: { 'aria-label': 'Remove image' } });
      x.onclick = () => { this.attachments.splice(i, 1); this.renderAttachments(); };
    });
  }

  /** Show the Thinking toggle only when the chat model can think. */
  async updateThinkToggle() {
    if (!this.thinkLbl) return;
    const ref = this.plugin.settings.chatModel;
    let can = false;
    try { can = !!ref && this.plugin.isConfigured() && await this.plugin.supportsThinking(ref); } catch (_) { /* unknown: hide */ }
    if (ref !== this.plugin.settings.chatModel) return; // changed meanwhile
    this.thinkLbl.style.display = can ? '' : 'none';
    if (this.thinkCb) this.thinkCb.checked = this.plugin.settings.thinking !== false;
  }

  refreshStats() {
    this.updateThinkToggle();
    if (!this.statsEl) return;
    if (!this.plugin.isConfigured()) { this.statsEl.setText('Not set up'); return; }
    const s = this.plugin.stats();
    const model = this.plugin.modelLabel(this.plugin.settings.chatModel);
    this.statsEl.setText(
      this.plugin.indexing
        ? `Indexing… · ${model}`
        : `${this.plugin.countsText(s).replace(/, /g, ' · ')} · ${model}`
    );
  }

  onSetupChanged() {
    // Refresh the placeholder only if no conversation is on screen.
    if (!this.history.length && !this.abort) this.showEmptyState();
  }

  showEmptyState() {
    this.messagesEl.empty();
    this.followBottom = true;
    this.updateJump();
    const e = this.messagesEl.createDiv({ cls: 'vco-empty' });
    if (!this.plugin.isConfigured()) {
      e.addClass('vco-setup');
      e.createEl('p', { text: 'Vault chat isn\'t set up yet.' });
      e.createEl('p', { text: `To start: ${this.plugin.missingSetup().join(', ')}.` });
      const row = e.createDiv({ cls: 'vco-setup-actions' });
      const b = row.createEl('button', { cls: 'mod-cta', text: 'Open settings' });
      b.onclick = () => this.plugin.openSettings();
      // No Ollama here yet: offer to install it (checked once, quickly).
      if (Platform && Platform.isDesktopApp) {
        this.plugin.refreshModels().then(() => {
          if (!canOfferOllamaSetup(this.plugin) || !row.isConnected) return;
          e.createEl('p', { cls: 'vco-hint', text: 'Don\'t have Ollama yet?' });
          const inst = row.createEl('button', { text: 'Install Ollama and models' });
          inst.onclick = () => new OllamaSetupModal(this.app, this.plugin).open();
        }).catch(() => {});
      }
      return;
    }
    const ref = this.plugin.settings.chatModel;
    const remote = this.plugin.isCloudRef(ref);
    const where = this.plugin.isOllamaCloudRef(ref) ? 'Ollama\'s cloud (ollama.com) 🌐' : remote ? `${this.plugin.getProvider(parseRef(ref).pid).name} (remote server) 🌐` : 'your local model';
    e.createEl('p', { text: `Ask anything about your notes. Relevant excerpts are retrieved from your vault and sent to ${where}.` });
    e.createEl('p', { cls: 'vco-hint', text: 'Enter to send · Shift+Enter for a new line · Esc to stop · paste or drop images to include them' });
    if (!this.plugin.stats().files) e.createEl('p', { text: this.plugin.settings.autoIndex ? 'Your vault is being indexed. This happens once; after that, changed notes update by themselves.' : 'Your vault is not indexed yet. Run "Update index" from the command palette, or turn on "Keep index up to date automatically" in settings.', cls: 'vco-warn' });
  }

  reset() {
    this.stop();
    this.conv = newConversation();
    this.lastTurn = null;
    this.showEmptyState();
    this.chatChanged();
  }

  /** Put text in the input (from the editor's selection actions) and optionally send it. */
  askWith(text, { send = false } = {}) {
    if (this.abort) send = false; // an answer is still streaming: just prepare the next message
    this.inputEl.value = text;
    this.inputEl.focus();
    this.inputEl.setSelectionRange(text.length, text.length);
    if (send) this.send();
  }

  /* ------------------------------ @ mentions ------------------------------ */

  /** Notes, canvases, PDFs and bases that can be mentioned (last opened first, then last changed), and folders. */
  mentionItems() {
    const out = [];
    const ws = /** @type {any} */ (this.app.workspace);
    const opened = new Map((ws.getLastOpenFiles ? ws.getLastOpenFiles() : []).map((path, i) => [path, i]));
    const rank = (f) => opened.get(f.path) ?? Infinity;
    const files = this.app.vault.getFiles().slice().sort((a, b) => { const x = rank(a); const y = rank(b); return x === y ? b.stat.mtime - a.stat.mtime : x - y; });
    for (const f of files) {
      const kind = fileKind(f);
      if (!kind || kind === 'image' || this.plugin.isExcluded(f.path)) continue;
      out.push({ label: kind === 'note' ? f.basename : f.name, path: f.path, kind, link: kind === 'note' ? this.app.metadataCache.fileToLinktext(f, '') : f.path });
    }
    const root = this.app.vault.getRoot();
    const walk = (folder) => {
      for (const c of folder.children || []) {
        if (c.children) { if (!this.plugin.isExcluded(c.path)) out.push({ label: c.name, path: c.path, kind: 'folder' }); walk(c); }
      }
    };
    walk(root);
    return out;
  }

  updateMentions() {
    const el = this.inputEl;
    const at = mentionAt(el.value, el.selectionStart || 0);
    if (!at) { this.closeMentions(); return; }
    if (!this.mentionPool) this.mentionPool = this.mentionItems();
    const items = rankMentionItems(this.mentionPool, at.query, 8);
    if (!items.length) { this.closeMentions(); return; }
    this.mention = { at, items, sel: 0 };
    this.renderMentions();
  }

  renderMentions() {
    const m = this.mention;
    this.mentionEl.empty();
    this.mentionEl.removeClass('vco-hidden');
    m.items.forEach((it, i) => {
      const row = this.mentionEl.createDiv({ cls: `vco-mention${i === m.sel ? ' is-selected' : ''}` });
      const icon = row.createSpan({ cls: 'vco-mention-icon' });
      try { setIcon(icon, { folder: 'folder', canvas: 'layout-dashboard', pdf: 'file-text', base: 'table' }[it.kind] || 'file'); } catch (_) { /* no icon */ }
      row.createSpan({ cls: 'vco-mention-label', text: it.label });
      const dir = it.path.includes('/') ? it.path.slice(0, it.path.lastIndexOf('/')) : '';
      if (dir && it.kind !== 'folder') row.createSpan({ cls: 'vco-mention-path', text: dir });
      row.onmousedown = (e) => { e.preventDefault(); this.pickMention(i); };
    });
  }

  /** Arrow keys, Enter/Tab and Escape while the list is open. Returns true when handled. */
  mentionKey(e) {
    const m = this.mention;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      m.sel = (m.sel + (e.key === 'ArrowDown' ? 1 : m.items.length - 1)) % m.items.length;
      this.renderMentions();
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) { e.preventDefault(); this.pickMention(m.sel); return true; }
    if (e.key === 'Escape') { e.preventDefault(); this.closeMentions(); return true; }
    return false;
  }

  pickMention(i) {
    const m = this.mention;
    if (!m) return;
    const el = this.inputEl;
    const caret = el.selectionStart || 0;
    const ins = mentionText(m.items[i]);
    el.value = el.value.slice(0, m.at.start) + ins + el.value.slice(caret).replace(/^\]\]/, '');
    const pos = m.at.start + ins.length;
    el.setSelectionRange(pos, pos);
    this.closeMentions();
    el.focus();
  }

  closeMentions() {
    this.mention = null;
    this.mentionPool = null;
    if (this.mentionEl) { this.mentionEl.empty(); this.mentionEl.addClass('vco-hidden'); }
  }

  /* ------------------------------ saved chats ------------------------------ */

  /** Remember one exchange (and save the chat when saving is on). */
  async recordExchange(user, assistant, conv = this.conv) {
    if (!conv.chatId) { conv.chatId = newChatId(); conv.chatCreated = Date.now(); this.chatChanged(); }
    if (user) conv.transcript.push(user);
    if (assistant) conv.transcript.push(assistant);
    await this.persistChat(conv);
  }

  chatRecord(conv = this.conv) {
    const first = conv.transcript.find((m) => m.role === 'user');
    return {
      id: conv.chatId, title: conv.chatTitle || chatTitle(first ? first.text : ''), created: conv.chatCreated || Date.now(),
      model: this.plugin.settings.chatModel, history: conv.history, summary: conv.summary || null, transcript: conv.transcript,
    };
  }

  async persistChat(conv = this.conv) {
    const p = this.plugin;
    if (p.settings.saveChats === false || !conv.chatId) return;
    try { await p.chats.save(this.chatRecord(conv), Number(p.settings.maxSavedChats) || 200); } catch (e) { console.warn('[vault-chat] saving the chat failed', e); }
  }

  /**
   * Show a saved chat and continue it. ifUnused: not if a conversation was started meanwhile.
   * @param {string} id
   * @param {{ ifUnused?: boolean }} [opts]
   */
  async loadChat(id, { ifUnused = false } = {}) {
    const before = this.conv;
    const chat = await this.plugin.chats.load(id);
    if (ifUnused && (this.conv !== before || this.abort || this.messagesEl.querySelector('.vco-msg'))) return;
    this.reset();
    const conv = this.conv;
    conv.chatId = chat.id;
    conv.chatCreated = chat.created;
    conv.chatTitle = chat.title;
    conv.history = Array.isArray(chat.history) ? chat.history : [];
    conv.summary = chat.summary || null;
    conv.transcript = Array.isArray(chat.transcript) ? chat.transcript : [];
    conv.urls.addTranscript(conv.transcript);
    this.messagesEl.empty();
    for (const m of conv.transcript) { if (this.conv !== conv) return; await this.renderSaved(m); }
    if (!this.transcript.length) this.showEmptyState();
    this.chatChanged();
    this.scrollDown(true);
  }

  async renderSaved(m) {
    if (m.role === 'note') { this.messagesEl.createDiv({ cls: 'vco-action vco-action-read vco-saved-note', text: m.text }); return; }
    const el = this.addMessage(m.role);
    if (m.role === 'user') {
      el.body.setText(m.text);
      if (m.images && m.images.length) el.wrap.createDiv({ cls: 'vco-msg-images-note', text: `🖼 ${m.images.join(', ')}` });
      return;
    }
    if (m.actions && m.actions.length) {
      const acts = el.body.createDiv({ cls: 'vco-actions' });
      for (const a of m.actions) this.renderAction(acts, { kind: a.kind, label: a.label, path: a.path });
    }
    const seg = el.body.createDiv({ cls: 'vco-seg markdown-rendered' });
    await this.renderAnswer(seg, m.text || '(no answer)', '', { final: true });
    const register = new SourceRegister();
    for (const src of m.sources || []) register.items.push(Object.assign({ key: `${src.url || src.path}#${register.items.length}` }, src));
    this.linkCitations(el.body, register);
    const used = { register, cited: m.cited || [], guessed: m.guessed || [], read: m.read || [], changed: m.changed || [], notUsed: [], openWindow: m.openWindow || null };
    used.count = used.cited.length + used.guessed.length + used.read.length + used.changed.length + (used.openWindow ? 1 : 0);
    if (used.count) { used.any = true; this.renderSources(el.wrap, used); }
    if (m.text) this.answerButton(this.answerBar(el.wrap), 'copy', 'Copy', () => this.copyAnswer(m.text));
  }

  /* ---------------------------- answer actions ---------------------------- */

  /** The row of small buttons under an answer. */
  answerBar(wrap) { return wrap.querySelector('.vco-msg-footer') || wrap.createDiv({ cls: 'vco-msg-footer' }); }

  answerButton(bar, icon, label, onClick) {
    const b = bar.createEl('button', { cls: 'clickable-icon vco-action-btn' });
    try { setIcon(b.createSpan({ cls: 'vco-action-btn-icon' }), icon); } catch (_) { /* text only */ }
    b.createSpan({ cls: 'vco-action-btn-text', text: label });
    b.onclick = onClick;
    return b;
  }

  async copyAnswer(text) {
    try { await navigator.clipboard.writeText(splitThinking(text).rest); new Notice('Vault chat: answer copied.'); } catch (e) { new Notice(`Vault chat: couldn't copy: ${e.message}`); }
  }

  /**
   * Offer to ask the newest question again, as it was or changed. Not after an answer that changed
   * the vault: asking again would change it twice.
   * @param {{ conv: any, question: string, attached: any[], research?: boolean, els: any[], history: number, transcript: number, failed: boolean, buttons?: any[] }} turn
   *   history, transcript: how long they were before this turn
   */
  offerRetry(bar, turn) {
    if (this.conv !== turn.conv) return;
    const end = { history: turn.conv.history.length, transcript: turn.conv.transcript.length };
    /** Take the turn back. False when it isn't the newest any more. */
    const undoTurn = () => {
      const c = turn.conv;
      if (this.abort || this.conv !== c || this.lastTurn !== turn || c.history.length !== end.history || c.transcript.length !== end.transcript) return false;
      c.history.length = turn.history;
      c.transcript.length = turn.transcript;
      for (const i of [...c.turnVecs.keys()]) if (i >= turn.history) c.turnVecs.delete(i);
      if (c.summary && c.summary.upTo > turn.history / 2) c.summary = null; // it covers the answer taken back
      for (const el of turn.els) el.remove();
      this.lastTurn = null;
      return true;
    };
    turn.buttons = [
      this.answerButton(bar, 'refresh-cw', turn.failed ? 'Try again' : 'Regenerate', () => {
        if (undoTurn()) { if (turn.research) this.research(turn.question); else this.send({ question: turn.question, attached: turn.attached }); }
      }),
      this.answerButton(bar, 'pencil', 'Edit question', () => {
        if (this.inputEl.value.trim()) { new Notice('Vault chat: send or clear the text in the input first.'); return; }
        if (!undoTurn()) return;
        this.attachments = turn.attached.slice();
        this.renderAttachments();
        if (turn.research) { this.researchMode = true; this.researchCb.checked = true; }
        this.askWith(turn.question);
        if (!this.messagesEl.firstChild) this.showEmptyState();
      }),
    ];
    this.lastTurn = turn;
  }

  /** A new question: only the newest answer can be asked again. */
  clearRetry() {
    for (const b of (this.lastTurn && this.lastTurn.buttons) || []) b.remove();
    this.lastTurn = null;
  }

  /** Save the current chat as a note in the export folder and open it. */
  async exportChat() {
    if (!this.transcript.length) { new Notice('Vault chat: nothing to save yet.'); return; }
    try {
      const f = await this.plugin.exportChatNote(this.chatRecord());
      new Notice(`Vault chat: saved ${f.path}`);
      this.app.workspace.openLinkText(f.path, '', true);
    } catch (e) { new Notice(`Vault chat: couldn't save the chat: ${e.message}`); }
  }

  stop() {
    if (this.abort) { this.abort.abort(); this.abort = null; }
    if (this.sendBtn) this.sendBtn.setText('Send');
  }

  addMessage(role) {
    const empty = this.messagesEl.querySelector('.vco-empty');
    if (empty) empty.remove();
    const wrap = this.messagesEl.createDiv({ cls: `vco-msg vco-${role}` });
    const body = wrap.createDiv({ cls: 'vco-body markdown-rendered' });
    return { wrap, body };
  }

  /**
   * A reply: the model's reasoning as a quiet foldable line ("Thinking…" while it streams), then the
   * answer as Markdown. Called many times a second while streaming, so it updates in place: the
   * fold stays the same element (clicks and scrolling keep working), its text follows the end only
   * while you're at the bottom of it, and the answer is only re-rendered when it changed.
   */
  /**
   * @param {any} el
   * @param {string} text
   * @param {string} [suffix]
   * @param {{ final?: boolean }} [opts] final: the text is complete (see BlockRenderer.update)
   */
  async renderAnswer(el, text, suffix = '', { final = false } = {}) {
    const { thinking, rest } = splitThinking(text);
    const child = (cls) => Array.from(el.children).find((c) => c.classList.contains(cls)) || null;
    let d = child('vco-thinking');
    let ans = child('vco-answer');
    if (thinking.length) {
      if (!d) {
        d = el.createEl('details', { cls: 'vco-thinking' });
        d.createEl('summary');
        d.createDiv({ cls: 'vco-thinking-body' });
        if (el.firstChild !== d) el.insertBefore(d, el.firstChild);
      }
      const live = thinking.some((t) => !t.done) && !rest;
      d.toggleClass('vco-live', live);
      const summary = d.firstChild; const label = live ? 'Thinking…' : 'Thought process';
      if (summary.textContent !== label) summary.setText(label);
      const body = d.lastChild; const txt = thinking.map((t) => t.text).join('\n\n');
      if (body.textContent !== txt) {
        const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
        if (txt.startsWith(body.textContent) && body.firstChild) body.appendText(txt.slice(body.textContent.length));
        else body.setText(txt);
        if (atEnd) body.scrollTop = body.scrollHeight;
      }
    } else if (d) d.remove();
    const md = rest + suffix;
    if (md) {
      if (!ans) ans = el.createDiv({ cls: 'vco-answer' });
      if (!ans.vcoBlocks) ans.vcoBlocks = new BlockRenderer(ans, (src, box) => this.renderMarkdownInto(box, src));
      await ans.vcoBlocks.update(md, { final });
    } else if (ans) { if (ans.vcoBlocks) ans.vcoBlocks.clear(); ans.remove(); }
  }

  /**
   * Render Markdown into an empty element, with its own child component (embeds and other
   * renderers register on it), so replacing the element can release them. Returns the release.
   */
  async renderMarkdownInto(el, source) {
    const md = safeAnswerMarkdown(source, (u) => this.conv.urls.has(u));
    const owner = this.addChild(new Component());
    if (MarkdownRenderer.render) await MarkdownRenderer.render(this.app, md, el, '', owner);
    else await MarkdownRenderer.renderMarkdown(md, el, '', owner);
    return () => this.removeChild(owner);
  }

  /**
   * A render queue for one streamed reply: renders never overlap, and each one shows the newest
   * text (see latestQueue). Jobs are functions returning { el, text, suffix, final }, read when the
   * render starts, so a fast stream doesn't copy its text on every token.
   */
  answerQueue() {
    return latestQueue(async (/** @type {() => { el: any, text: string, suffix?: string, final?: boolean }} */ get) => {
      const { el, text, suffix = '', final = false } = get();
      if (!el || !el.isConnected) return;
      await this.renderAnswer(el, text, suffix, { final });
      this.scrollDown();
    }, { minGap: 80 });
  }

  /** Follow new content only while you're at the bottom; force when you send something. */
  scrollDown(force = false) {
    const m = this.messagesEl;
    if (force) this.followBottom = true;
    if (this.followBottom !== false) m.scrollTop = m.scrollHeight;
    this.updateJump();
  }

  /** The button to the newest message shows while you're scrolled up. */
  updateJump() {
    if (this.jumpBtn) this.jumpBtn.toggleClass('vco-hidden', this.followBottom !== false);
  }

  /**
   * What the user is looking at in the main area: the file, plus text selected in a note or
   * cards selected on a canvas. (The canvas selection uses Obsidian's internal canvas object,
   * so it's read defensively.)
   */
  getOpenWindow() {
    const ws = this.app.workspace;
    const file = ws.getActiveFile();
    const out = { file, kind: file ? fileKind(file) : null, selection: '', cardIds: [] };
    if (!file) return out;
    let recent = null;
    try { recent = ws.getMostRecentLeaf ? ws.getMostRecentLeaf() : null; } catch (_) { /* older Obsidian */ }
    const leaves = [recent, ...ws.getLeavesOfType('markdown'), ...ws.getLeavesOfType('canvas')];
    const view = leaves.map((l) => l && l.view).find((v) => v && v.file && v.file.path === file.path);
    try {
      if (view && view.editor && typeof view.editor.getSelection === 'function') out.selection = String(view.editor.getSelection() || '').trim();
    } catch (_) { /* no editor */ }
    try {
      const sel = view && view.canvas && view.canvas.selection;
      if (sel && typeof sel[Symbol.iterator] === 'function') {
        out.cardIds = [...sel].map((n) => n && (n.id || (typeof n.getData === 'function' && n.getData().id))).filter(Boolean);
      }
    } catch (_) { /* no canvas */ }
    return out;
  }

  /**
   * Build the vault context for one question: only excerpts that are relevant to it, and the open
   * note only when the question is about it. Returns { context, sources, activeRelevant }.
   */
  /**
   * @param {string} question
   * @param {{ onStatus?: (text: string) => void }} [opts] onStatus: progress text (e.g. while reranking)
   */
  async buildContext(question, { onStatus } = {}) {
    const p = this.plugin;
    const parts = [];
    const sources = [];
    let budget = Number(p.settings.maxContextChars);
    const relevance = p.settings.relevance || 'balanced';

    // Search first: its scores also tell whether the open window is related.
    let hits = Object.assign([], { meta: null });
    if (p.stats().files && (this.useVault || p.settings.includeActiveNote)) {
      // Use the last user turn too, so short follow-up questions still retrieve sensibly.
      const prev = this.history.filter((m) => m.role === 'user').slice(-1).map((m) => parseInlineFilters(m.content).query);
      // folder:, tag:, after:, before:, kind: in the message narrow the search; so does @Folder/.
      const { query: inlineQuery, filters: inlineFilters } = parseInlineFilters(question);
      const { folders } = parseMentions(question);
      const filters = folders.length && !(inlineFilters && inlineFilters.folder) ? Object.assign({}, inlineFilters, { folder: folders }) : inlineFilters;
      const asked = inlineQuery.replace(/@\[\[([^\]|#]+)[^\]]*\]\]/g, '$1').replace(/(^|\s)@(?:[^\s@[\]/]+\/)+/g, '$1').trim() || inlineQuery;
      const q = prev.length && asked.length < 80 ? `${prev[0]}\n${asked}` : asked;
      hits = await p.search(q, Number(p.settings.topK), { relevance, perNote: Number(p.settings.maxPerNote) || 0, filters, onStatus });
      if (filters) parts.push(`(Vault excerpts are limited to: ${Object.entries(filters).map(([k, v]) => `${k} ${[].concat(v).join(', ')}`).join('; ')}.)`);
    }

    // Notes mentioned with @[[…]] come in full (up to a share of the budget), numbered first.
    const pinned = new Set();
    for (const name of parseMentions(question).notes) {
      const file = this.app.metadataCache.getFirstLinkpathDest(name, '') || this.app.vault.getAbstractFileByPath(name);
      if (!(file instanceof TFile) || pinned.has(file.path)) {
        if (!(file instanceof TFile)) parts.push(`(The user mentioned "${name}", but there is no such note.)`);
        continue;
      }
      pinned.add(file.path);
      let text = '';
      try {
        text = fileKind(file) === 'note' ? stripFrontmatter(await this.app.vault.cachedRead(file)).body : await p.readAsText(file, { maxChars: 20000 });
      } catch (e) { parts.push(`(Couldn't read ${file.path}: ${e.message})`); continue; }
      const max = Math.max(1000, Math.min(12000, Math.floor(budget / 2)));
      const cut = text.slice(0, max);
      sources.push({ path: file.path, heading: '', kind: fileKind(file) || 'note', text: cut, via: 'pinned' });
      parts.push(`[${sources.length}] ${file.path} (mentioned by the user, ${cut.length < text.length ? 'beginning' : 'whole note'})\n${cut}${cut.length < text.length ? '\n…(truncated; use read_note for the rest)' : ''}`);
      budget -= cut.length;
    }

    let activeRelevant = false;
    const win = p.settings.includeActiveNote ? this.getOpenWindow() : { file: null };
    if (p.settings.includeActiveNote) {
      const file = win.file;
      const kind = win.kind;
      if (file && kind) {
        const meta = hits.meta;
        const asked = Boolean(win.selection) || win.cardIds.length > 0 ||
          /\b(this|these|the current|the open|current|open|active|my open|selected)\s+(note|page|file|canvas|cards?|groups?|document|doc|pdf|base|table|view|image|picture|photo|diagram|window|text|selection|part|section)\b|\b(in|on|of|from) (here|this)\b|\bthis one\b|\b(selection|selected|highlighted)\b/i.test(question) ||
          question.toLowerCase().includes(file.basename.toLowerCase());
        const score = meta && meta.bestByPath ? meta.bestByPath.get(file.path) : undefined;
        // Related if the user refers to it, a kept excerpt comes from it, it scores well above
        // average, or it can't be judged (not indexed, or relevance filtering is off).
        activeRelevant = relevance === 'off' || asked || hits.some((h) => h.path === file.path) ||
          score === undefined || (meta.n >= 30 ? meta.z(score) >= 2 : score >= meta.best - 0.2);
        if (!activeRelevant) {
          parts.push(`(The user has "${file.path}" open, but it doesn't look related to this message, so it isn't included. Use read_note if you need it.)`);
        }
      }
      if (activeRelevant && ['note', 'canvas', 'pdf', 'base'].includes(kind)) {
        const max = Math.min(kind === 'note' ? 4000 : 6000, Math.floor(budget / 2));
        let text = '';
        try {
          text = kind === 'note'
            ? stripFrontmatter(await this.app.vault.cachedRead(file)).body
            : await p.readAsText(file, { maxChars: max + 1, ids: kind === 'canvas' }); // canvas ids let the model act on cards
        } catch (e) { console.warn('[vault-chat] could not read open file', e); }
        if (kind === 'pdf' && !text) text = '(This PDF has no text layer — probably a scan.)';
        const cut = text.slice(0, max);
        const what = { note: 'note', canvas: 'canvas (ids in [brackets])', pdf: 'PDF', base: 'base (YAML)' }[kind];
        parts.push(`### Open window: ${what} ${file.path}\n${cut}${cut.length < text.length ? '\n…(truncated)' : ''}`);
        budget -= cut.length;
        // What the user selected is most likely what the message is about.
        if (win.selection) {
          const sel = win.selection.length > 3000 ? win.selection.slice(0, 3000) + '\n…(truncated)' : win.selection;
          parts.push(`### Selected in the open window (the user is probably asking about this)\n${sel}`);
          budget -= sel.length;
        }
        if (kind === 'canvas' && win.cardIds.length) {
          try {
            const data = JSON.parse(await this.app.vault.cachedRead(file));
            const nodes = Array.isArray(data.nodes) ? data.nodes : [];
            const short = shortCanvasIds(nodes);
            const picked = win.cardIds.map((id) => nodes.find((n) => n.id === id)).filter(Boolean);
            if (picked.length) parts.push(`### Selected on the canvas (the user is probably asking about these)\n${picked.map((n) => `- [${short.get(n.id)}] ${n.type === 'group' ? 'group ' : ''}${canvasCardLabel(n)}`).join('\n')}`);
          } catch (_) { /* unreadable canvas */ }
        }
      } else if (activeRelevant && kind === 'image') {
        parts.push(`### Open window: image ${file.path}`);
      }
    }

    if (this.useVault) {
      const openPath = activeRelevant ? (this.app.workspace.getActiveFile() || {}).path : null;
      for (const h of mergeAdjacentHits(hits.filter((x) => x.path !== openPath && !pinned.has(x.path)))) {
        if (h.text.length > budget) continue;
        sources.push(h);
        const label = h.kind === 'image' ? `${h.path} (image; description below)` : `${h.path}${h.heading ? ' > ' + h.heading : ''}`;
        parts.push(`[${sources.length}] ${label}\n${h.text}`);
        budget -= h.text.length;
      }
    }
    return { context: parts.join('\n\n---\n\n'), sources, activeRelevant, openWindow: win };
  }

  /**
   * Send what's in the input, or (from "Regenerate") a given question with its images.
   * @param {{ question: string, attached: any[] }} [again]
   */
  async send(again) {
    if (this.abort) return;
    // A stopped answer may still be finishing (saving what it had): keep the exchanges in order.
    if (this.running) { await this.running; if (this.abort) return; }
    const typed = this.inputEl.value.trim();
    if (!again && !typed && !this.attachments.length) return;
    if (!this.plugin.requireConfigured()) return;
    if (this.researchMode && typed && !again) { this.inputEl.value = ''; return this.research(typed); }
    const run = this.answer(again);
    const running = run.catch(() => {}).then(() => { if (this.running === running) this.running = null; });
    this.running = running;
    return run;
  }

  /** @param {{ question: string, attached: any[] }} [again] */
  async answer(again) {
    const typed = again ? again.question : this.inputEl.value.trim();
    const p = this.plugin;
    const question = typed || (this.attachments.length > 1 ? 'Describe these images.' : 'Describe this image.');
    const allowEdits = !!p.settings.allowEdits;
    const attached = again ? again.attached : this.attachments.splice(0);
    if (!again) { this.inputEl.value = ''; this.renderAttachments(); }
    this.clearRetry();
    const conv = this.conv;
    conv.urls.addUserText(question);

    const u = this.addMessage('user');
    u.body.setText(question);
    if (attached.length) {
      const row = u.wrap.createDiv({ cls: 'vco-msg-images' });
      for (const a of attached) row.createEl('img', { attr: { src: a.url, alt: a.name, title: a.name } });
    }
    const a = this.addMessage('assistant');
    a.body.removeClass('markdown-rendered');
    const status = a.body.createDiv({ cls: 'vco-pending vco-live', text: 'Searching your vault…' });
    this.scrollDown(true);

    const turn = { conv, question, attached, els: [u.wrap, a.wrap], history: conv.history.length, transcript: conv.transcript.length, failed: false };
    // This answer's own controller and tools: a stopped answer that is still winding down can't
    // touch the next one.
    const ctrl = new AbortController();
    const { signal } = ctrl;
    this.abort = ctrl;
    const vt = new VaultTools(p);
    vt.signal = signal;
    vt.knownUrls = conv.urls;
    this.sendBtn.setText('Stop');
    let answer = ''; // text of the current round
    const finalParts = []; // assistant text across rounds, for history
    const actionLog = []; // edits made, remembered for follow-ups
    const changedFiles = new Set();
    const shownActions = []; // for the saved chat
    let seg = null;
    let histQuestion = question;
    const queue = this.answerQueue();
    const live = () => { const el = seg; return () => ({ el, text: hideToolMarkup(answer) }); };

    try {
      let context = '';
      let sources = [];
      let activeRelevant = false;
      let openWindow = null;
      if (this.useVault || p.settings.includeActiveNote) {
        if (this.useVault && !p.stats().files && !allowEdits) throw new Error(p.settings.autoIndex ? 'The vault is still being indexed. Try again in a moment.' : 'The vault is not indexed yet. Run "Update index" from the command palette, or turn on "Keep index up to date automatically" in settings.');
        if (p.stats().files || !this.useVault) ({ context, sources, activeRelevant, openWindow } = await orStopped(this.buildContext(question, { onStatus: (t) => status.setText(t) }), signal));
      }
      // One numbering for this answer: context excerpts first (they're [1]..[n] in the prompt).
      const register = new SourceRegister();
      for (const src of sources) register.add(Object.assign({ via: 'context' }, src));
      vt.citations = register;

      // ---- images: attached ones, plus those in the open window ----
      const maxImgs = Math.max(1, Number(p.settings.maxChatImages) || 4);
      const images = [];
      for (const a of attached) images.push({ name: a.name, b64: bytesToB64(await a.blob.arrayBuffer()), source: 'attached' });
      // Images from the open window only when the question is about it.
      if (p.settings.includeActiveNote && activeRelevant && images.length < maxImgs) {
        const win = openWindow || this.getOpenWindow();
        const file = win.file;
        if (file && file.extension === 'md') images.push(...(await p.getNoteImages(file, maxImgs - images.length)));
        else if (file && fileKind(file) === 'canvas') images.push(...(await p.getCanvasImages(file, maxImgs - images.length, win.cardIds)));
        else if (file && isImageExt(file.extension)) {
          try { images.push({ name: file.path, b64: await p.readImageB64(file), source: 'note' }); } catch (_) { /* too large */ }
        }
      }
      let directImages = null;
      let imageContext = '';
      if (images.length) {
        const caps = await p.getModelCaps(p.settings.chatModel);
        const chatSees = !!(caps && caps.includes('vision'));
        if (chatSees) {
          directImages = images;
        } else if (p.settings.visionModel) {
          const parts = [];
          for (let i = 0; i < images.length; i++) {
            status.setText(`Looking at image ${i + 1} of ${images.length} with ${p.settings.visionModel}…`);
            const img = images[i];
            const where = img.source === 'note' ? 'from the open window' : 'attached by the user';
            parts.push(`### Image: ${img.name} (${where})\n${await orStopped(p.describeImage(img.b64, imageQuestionPrompt(question)), signal)}`);
          }
          imageContext = parts.join('\n\n');
          const acts = a.body.createDiv({ cls: 'vco-actions' });
          this.renderAction(acts, { kind: 'read', label: `Looked at ${images.length} image${images.length > 1 ? 's' : ''} with ${p.settings.visionModel}` });
          a.body.appendChild(status);
        } else if (attached.length) {
          throw new Error(`"${p.settings.chatModel}" can't see images. Choose a Vision model in settings, or a chat model that supports images.`);
        }
        // Note images are silently skipped when no model can see them.
      }

      // Tools: reading tools always, write tools when edits are on. Native function calling when the
      // model supports it; otherwise the model writes calls as JSON, which parseTextToolCalls picks up.
      const caps = await p.getModelCaps(p.settings.chatModel);
      vt.canSeeImages = caps && caps.includes('vision') ? 'chat' : p.settings.visionModel ? 'vision' : false;
      const tools = vt.definitions(allowEdits);
      const toolNames = tools.map((t) => t.function.name);
      let native = p.settings.toolMode !== 'text' && !(caps && !caps.includes('tools')) && !(p.noNativeTools || new Set()).has(p.settings.chatModel);
      const buildSystem = () => p.settings.systemPrompt +
        toolReference(tools, { editsOn: allowEdits, disabled: allowEdits ? vt.disabledToolNames() : [], native }) +
        (allowEdits ? AGENT_PROMPT : READONLY_PROMPT) +
        (toolNames.includes('web_search') ? WEB_PROMPT : '');
      const system = buildSystem();
      const msgs = [{ role: 'system', content: system }];
      const recent = Math.max(0, Number(p.settings.historyTurns) || 0);
      msgs.push(...(recent ? conv.history.slice(-recent * 2) : []));
      const blocks = [];
      // Conversation memory: older turns don't come along in full, but a summary of them and the
      // ones related to this message do.
      if (conv.summary && conv.summary.text) blocks.push(`Summary of our conversation before the last ${recent} exchanges:\n${conv.summary.text}`);
      const recalled = await orStopped(this.recallTurns(question, recent), signal);
      if (recalled.length) {
        blocks.push(`Earlier in this conversation (possibly relevant):\n\n${recalled.map((r) => r.text).join('\n\n')}`);
        const acts = a.body.createDiv({ cls: 'vco-actions' });
        this.renderAction(acts, { kind: 'read', label: `Remembered ${recalled.length} earlier exchange${recalled.length > 1 ? 's' : ''} related to this (${recalled.map((r) => `#${r.n}`).join(', ')})` });
        a.body.appendChild(status);
      }
      if (imageContext) blocks.push(`Descriptions of the images:\n\n${imageContext}`);
      if (context) blocks.push(`Context from my vault (cite by [number]):\n\n${context}`);
      let ask = question;
      if (directImages) ask += `\n\n(${directImages.length} image${directImages.length > 1 ? 's' : ''} included: ${directImages.map((i) => `${i.name}, ${i.source === 'note' ? 'from the open window' : 'attached'}`).join('; ')})`;
      const userContent = blocks.length
        ? `${blocks.join('\n\n---\n\n')}\n\n---\n\n${allowEdits ? 'Request' : 'Question'}: ${ask}`
        : ask;
      const userMsg = { role: 'user', content: userContent };
      if (directImages) userMsg.images = directImages.map((i) => i.b64);
      msgs.push(userMsg);
      // Keep image info in the history so follow-up questions still make sense.
      if (imageContext) histQuestion = `${question}\n\n(Images I shared, as described by a vision model:\n${imageContext})`;
      else if (directImages) histQuestion = `${question}\n\n(I shared ${directImages.length} image(s): ${directImages.map((i) => i.name).join(', ')})`;

      const maxFailed = Math.max(1, Number(p.settings.maxFailedCalls) || 3);
      // The status line only says "Thinking" when the model is actually asked to think.
      const waitText = (await p.thinkSetting(p.settings.chatModel)) ? 'Thinking…' : 'Waiting for the model…';
      // Ollama cloud models have their own (large) context: only local Ollama models are trimmed to num_ctx.
      const isOllama = parseRef(p.settings.chatModel).pid === 'ollama' && !p.isOllamaCloudRef(p.settings.chatModel);
      const numCtx = Number(p.settings.numCtx) || 8192;
      const wantsEdit = allowEdits && looksLikeEditRequest(question);
      let nudged = false;
      let warnedCtx = false;
      const failures = {}; // per exact call, to warn the model about repeats
      let failedInARow = 0;
      let stopAfterRound = false;
      const note = (cls, text) => { const el = a.body.createDiv({ cls: `vco-action ${cls}`, text }); this.scrollDown(); return el; };

      // Ollama cuts off the *start* of a prompt that doesn't fit, and that's where the instructions and
      // tools are. Drop old turns first, then warn if it still doesn't fit.
      const fit = () => {
        if (!isOllama) return;
        const budget = Math.floor(numCtx * 0.85);
        let dropped = 0;
        // msgs = [system, ...older turns, this question, ...this message's tool rounds]
        while (estimateTokens(msgs, native ? tools : null) > budget && msgs.indexOf(userMsg) > 1) {
          msgs.splice(1, 1); dropped++;
        }
        const est = estimateTokens(msgs, native ? tools : null);
        if (!warnedCtx && (dropped || est > budget)) {
          warnedCtx = true;
          note('vco-action-warn', est > budget
            ? `This prompt (~${est.toLocaleString()} tokens) is larger than the model's context window (${numCtx.toLocaleString()}). Ollama will cut off the start, including the instructions and tools. Raise "Context window" in settings, turn off tool groups you don't need, or lower "Excerpts per question".`
            : `Left out ${dropped} older message${dropped > 1 ? 's' : ''} so the prompt fits the model's context window (${numCtx.toLocaleString()} tokens).`);
        }
      };
      status.setText(waitText);

      for (let round = 0; ; round++) {
        throwIfStopped(signal);
        fit();
        answer = '';
        seg = a.body.createDiv({ cls: 'vco-seg markdown-rendered' });
        let res;
        const onPiece = (piece) => {
          answer += piece;
          status.hide();
          queue.request(live());
        };
        try {
          res = await p.chat(msgs, onPiece, signal, native ? tools : null);
        } catch (err) {
          // The server refuses function calling for this model: switch to JSON-in-text calls.
          if (native && /does not support tools|tools? (are|is) not supported|tool[_ ]?(use|calling|choice)?.{0,40}not supported|unsupported.{0,20}tool/i.test(err.raw || err.message)) {
            native = false;
            p.noNativeTools = p.noNativeTools || new Set();
            p.noNativeTools.add(p.settings.chatModel);
            msgs[0] = { role: 'system', content: buildSystem() };
            answer = '';
            res = await p.chat(msgs, onPiece, signal, null);
          } else throw err;
        }
        answer = res.content;
        let calls = (res.toolCalls || []).filter((c) => c && c.function && c.function.name);
        // Tool calls written into the reply as text: run them anyway.
        if (!calls.length && tools.length) {
          const parsed = parseTextToolCalls(answer, toolNames);
          if (parsed.calls.length) { calls = parsed.calls; answer = parsed.text; }
        }
        { const el = seg; const text = hideToolMarkup(answer); await queue.flush(() => ({ el, text, final: true })); }
        if (!answer.trim()) { seg.remove(); seg = null; }
        const clean = answer.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

        // Claimed a change without calling a tool: ask once to actually do it.
        if (!calls.length && allowEdits && !actionLog.length && wantsEdit && claimsChange(clean)) {
          if (!nudged) {
            nudged = true;
            if (seg) seg.addClass('vco-seg-retracted');
            note('vco-action-warn', 'The model said it made a change but didn\'t use a tool, so nothing changed. Asking it to actually do it…');
            msgs.push({ role: 'assistant', content: answer });
            msgs.push({ role: 'user', content: NUDGE_PROMPT });
            status.setText(waitText); status.show(); a.body.appendChild(status);
            continue;
          }
          note('vco-action-error', 'Nothing was changed: the model keeps describing changes without using its tools. Try a model with better tool support, such as qwen3:8b or larger, or raise "Context window" in settings.');
        }
        if (!allowEdits && looksLikeEditRequest(question) && claimsChange(clean)) {
          note('vco-action-warn', 'Editing is off, so nothing was changed. Tick "Allow edits" to let the model make changes.');
        }
        if (clean) finalParts.push(clean);

        // OpenAI-compatible servers pair each tool result with its call by id; Ollama doesn't send ids.
        for (const c of calls) if (!c.id) c.id = 'call_' + canvasId();
        if (!calls.length) break;

        // The model's reasoning isn't sent back: it only costs context.
        const noThink = (t) => String(t || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
        if (native) msgs.push({ role: 'assistant', content: noThink(answer), tool_calls: calls });
        else msgs.push({ role: 'assistant', content: noThink(res.content) });
        const actionsEl = a.body.createDiv({ cls: 'vco-actions' });
        for (const call of calls) {
          throwIfStopped(signal); // Stop: the remaining calls don't run
          const name = call.function.name;
          const pendingEl = actionsEl.createDiv({ cls: 'vco-action vco-action-read', text: `${name}…` });
          this.scrollDown();
          let { result, action, images: toolImages } = await (isWriteTool(name)
            ? vt.run(name, call.function.arguments, allowEdits) // a change is finished, so it can be shown and undone
            : orStopped(vt.run(name, call.function.arguments, allowEdits), signal)).catch((e) => { pendingEl.remove(); throw e; });
          const failed = /^Error:/.test(result);
          p.logToolCall({ model: p.settings.chatModel, name, args: call.function.arguments, result, ok: !failed });
          const key = name + JSON.stringify(call.function.arguments);
          if (failed) {
            failures[key] = (failures[key] || 0) + 1;
            if (failures[key] >= 2) {
              result += '\nThis exact call has now failed twice. Do not repeat it: fix the arguments, try a different tool, or explain the problem to the user.';
            }
            if (++failedInARow >= maxFailed) stopAfterRound = true;
          } else failedInARow = 0;
          pendingEl.remove();
          if (action) { this.renderAction(actionsEl, action); shownActions.push({ kind: action.kind, label: action.label, path: action.path }); }
          if (action && action.kind === 'edit') { actionLog.push(action.label); changedFiles.add(action.path || ''); }
          if (native) msgs.push({ role: 'tool', content: result, tool_name: name, tool_call_id: call.id });
          else msgs.push({ role: 'user', content: `Result of ${name}:\n${result}`, images: toolImages });
          // Tool messages can't carry images on every server, so the picture follows as a user message.
          if (native && toolImages && toolImages.length) msgs.push({ role: 'user', content: `(The image ${name} downloaded, for you to look at.)`, images: toolImages });
        }
        if (stopAfterRound) {
          note('vco-action-error', `Stopped after ${failedInARow} failed tool calls in a row. See "Show recent tool calls" in the command palette for details.`);
          break;
        }
        status.setText(waitText);
        status.show();
        a.body.appendChild(status);
        this.scrollDown();
      }
      status.remove();

      if (!finalParts.length && !actionLog.length) {
        a.body.createDiv({ cls: 'vco-pending', text: '(no answer)' });
      }
      const finalText = finalParts.join('\n\n');
      const used = this.usedSources(finalText, register, [...changedFiles].filter(Boolean), activeRelevant ? openWindow : null);
      if (used.any) this.renderSources(a.wrap, used);
      this.linkCitations(a.body, register);
      conv.history.push({ role: 'user', content: histQuestion });
      // Numbers restart each answer: keep the file names in the history instead.
      let histAnswer = namedCitations(finalText, register);
      if (actionLog.length) histAnswer += `\n\n(Changes made: ${actionLog.join('; ')})`;
      conv.history.push({ role: 'assistant', content: histAnswer.trim() || '(no answer)' });
      this.updateSummary(conv);
      await this.recordExchange(
        { role: 'user', text: question, images: attached.length ? attached.map((x) => x.name) : undefined },
        { role: 'assistant', text: finalText, sources: register.items.map(slimSource), cited: used.cited, guessed: used.guessed, read: used.read, changed: used.changed, openWindow: used.openWindow, actions: shownActions },
        conv,
      );
      const bar = this.answerBar(a.wrap);
      if (finalText) this.answerButton(bar, 'copy', 'Copy', () => this.copyAnswer(finalText));
      if (!actionLog.length) this.offerRetry(bar, turn);
    } catch (e) {
      status.remove();
      const stopped = e.name === 'AbortError' || signal.aborted;
      if (stopped) {
        if (answer && seg) { const el = seg; const text = hideToolMarkup(answer); await queue.flush(() => ({ el, text, suffix: '\n\n*(stopped)*', final: true })); }
        else a.body.createDiv({ cls: 'vco-pending', text: '(stopped)' });
      } else {
        a.body.createDiv({ cls: 'vco-error', text: `Error: ${e.message}` });
        console.error('[vault-chat]', e);
      }
      const part = finalParts.join('\n\n') || (stopped ? answer : '');
      if (actionLog.length || (stopped && part)) {
        const why = stopped ? '(stopped)' : `(failed: ${e.message.split('\n')[0]})`;
        conv.history.push({ role: 'user', content: histQuestion });
        conv.history.push({ role: 'assistant', content: `${part || why}${actionLog.length ? `\n\n(Changes made: ${actionLog.join('; ')})` : ''}` });
        await this.recordExchange({ role: 'user', text: question }, { role: 'assistant', text: `${part}\n\n*${why}*`.trim(), actions: shownActions }, conv);
      }
      const bar = this.answerBar(a.wrap);
      if (part) this.answerButton(bar, 'copy', 'Copy', () => this.copyAnswer(part));
      turn.failed = !part;
      if (!actionLog.length) this.offerRetry(bar, turn);
    } finally {
      if (this.abort === ctrl) { this.abort = null; this.sendBtn.setText('Send'); }
      this.scrollDown();
    }
  }

  /* ------------------------- conversation memory ------------------------- */

  /** Question/answer pair starting at history index i, as one text. */
  pairText(i, maxAnswer = 1500, conv = this.conv) {
    const q = String(conv.history[i].content || '');
    let ans = String((conv.history[i + 1] || {}).content || '');
    if (ans.length > maxAnswer) ans = ans.slice(0, maxAnswer) + '…';
    return `Exchange #${i / 2 + 1}\nMe: ${q.length > 1500 ? q.slice(0, 1500) + '…' : q}\nYou: ${ans}`;
  }

  /**
   * Older exchanges (before the `recent` ones sent in full) that relate to the new message, found by
   * embedding each exchange once and comparing it with the message. Returns [{ n, text }], oldest first.
   */
  async recallTurns(question, recent) {
    const p = this.plugin;
    const conv = this.conv;
    const k = Math.max(0, Number(p.settings.memoryRecallTurns) || 0);
    if (!p.settings.memoryRecall || !k) return [];
    const starts = [];
    for (let i = 0; i + 1 < conv.history.length; i += 2) starts.push(i);
    const older = starts.slice(0, Math.max(0, starts.length - recent));
    if (!older.length) return [];
    const { doc, query } = embedPrefixes(p.settings.embedModel);
    let qv;
    try {
      const todo = older.filter((i) => !conv.turnVecs.has(i));
      if (todo.length) {
        const vecs = await p.embed(todo.map((i) => doc + this.pairText(i, 1200, conv)));
        todo.forEach((i, j) => conv.turnVecs.set(i, vecs[j]));
      }
      qv = await p.embedQuery(query + question);
    } catch (e) {
      console.warn('[vault-chat] conversation memory skipped:', e.message);
      return [];
    }
    const scored = older.map((i) => ({ i, s: dot(qv, conv.turnVecs.get(i)) })).sort((x, y) => y.s - x.s);
    // The clear matches only: close to the best one and, when there are enough exchanges to tell,
    // clearly above the typical one (an unrelated message then brings nothing back).
    const best = scored[0].s;
    const mid = scored.length >= 4 ? scored[Math.floor(scored.length / 2)].s + 0.04 : -Infinity;
    const keep = scored.filter((x) => x.s >= best - 0.08 && x.s >= mid).slice(0, k);
    return keep.sort((x, y) => x.i - y.i).map((x) => ({ n: x.i / 2 + 1, text: this.pairText(x.i, 1500, conv) }));
  }

  /**
   * With "Running summary" on: once two or more exchanges have dropped out of the recent ones,
   * fold them into a short summary (one small model call, in the background).
   */
  async updateSummary(conv = this.conv) {
    const p = this.plugin;
    if (!p.settings.memorySummary || this.summarizing) return;
    const recent = Math.max(0, Number(p.settings.historyTurns) || 0);
    const pairs = Math.floor(conv.history.length / 2);
    const upTo = Math.max(0, pairs - recent); // exchanges no longer sent in full
    const from = conv.summary ? conv.summary.upTo : 0;
    if (upTo - from < 2) return;
    this.summarizing = true;
    try {
      const exchanges = [];
      for (let k = from; k < upTo; k++) exchanges.push(this.pairText(k * 2, 800, conv));
      const res = await p.chat([{ role: 'user', content: MEMORY_SUMMARY_PROMPT(conv.summary && conv.summary.text, exchanges.join('\n\n')) }], () => {}, undefined, null, { think: false });
      const text = String(res.content || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
      // Skip if exchanges were taken back meanwhile ("Regenerate").
      if (text && conv.history.length >= upTo * 2) conv.summary = { text: text.slice(0, 1500), upTo };
    } catch (e) {
      console.warn('[vault-chat] summary update failed:', e.message);
    } finally {
      this.summarizing = false;
    }
  }

  /* ------------------------------ research ------------------------------ */

  /**
   * Deep research for small models: plan → (you edit) → per sub-question: search the vault and
   * the web, read pages, pull out the relevant facts one source at a time → condense → report.
   * Every model call is small and stands alone, so a 2–4B model with a 16k window can do it.
   */
  async research(question) {
    const p = this.plugin;
    if (this.abort) return;
    this.clearRetry();
    const conv = this.conv;
    conv.urls.addUserText(question);
    const u = this.addMessage('user');
    u.body.setText(question);
    const a = this.addMessage('assistant');
    a.body.removeClass('markdown-rendered');
    const status = a.body.createDiv({ cls: 'vco-pending vco-live', text: 'Planning the research…' });
    this.scrollDown(true);
    // One stand-alone model call, cancelled by Stop. A fresh controller per phase: between planning
    // and running, the Send button is free again while the plan waits for you.
    const turn = { conv, question, attached: [], research: true, els: [u.wrap, a.wrap], history: conv.history.length, transcript: conv.transcript.length, failed: true };
    let ctrl = null;
    const begin = () => {
      ctrl = new AbortController(); this.abort = ctrl; this.sendBtn.setText('Stop');
      const { signal } = ctrl;
      const check = () => throwIfStopped(signal);
      const ask = async (content, opts = {}, onPiece) => {
        check();
        const res = await p.chat([{ role: 'user', content }], onPiece || (() => {}), opts.signal || signal, null, opts);
        return String(res.content || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
      };
      return { ask, check, signal };
    };
    /** @type {{ register: SourceRegister, subs: { q: string, notes: string[], text: string | null }[], seg: any }} what was gathered, for the report */
    const found = { register: new SourceRegister(), subs: [], seg: null };
    /** Run one phase; when it's stopped or fails, offer to go on from what's there. */
    const attempt = async (job) => {
      try { await job(); } catch (e) {
        status.remove();
        const why = e.name === 'AbortError' ? a.body.createDiv({ cls: 'vco-pending', text: '(stopped)' }) : a.body.createDiv({ cls: 'vco-error', text: `Error: ${e.message}` });
        if (e.name !== 'AbortError') console.error('[vault-chat] research', e);
        // Not once another question was asked while the plan was waiting.
        if (this.messagesEl.lastElementChild !== a.wrap || this.conv !== conv) return;
        const bar = this.answerBar(a.wrap);
        this.offerRetry(bar, turn);
        if (!found.subs.some((x) => x.notes.length)) return;
        const write = this.answerButton(bar, 'file-text', 'Write the report with what\'s found', () => {
          if (this.abort || this.conv !== conv) return;
          this.clearRetry();
          why.remove();
          const run = begin();
          attempt(() => this.writeResearchReport(a, question, found, run, conv));
        });
        this.lastTurn.buttons.push(write);
      } finally {
        if (this.abort === ctrl) { this.abort = null; this.sendBtn.setText('Send'); }
        this.scrollDown();
      }
    };
    const { ask } = begin();
    const max = Math.max(2, Math.min(8, Number(p.settings.researchQuestions) || 5));
    await attempt(async () => {
      // 1. Plan. Without thinking and with a cap: small models can reason for minutes about a
      // five-line list, and on a CPU that's a long, silent wait. The plan streams in as it's written.
      const today = new Date().toISOString().slice(0, 10);
      const started = Date.now(); let draft = '';
      const show = () => {
        const secs = Math.round((Date.now() - started) / 1000);
        const lines = parseResearchPlan(draft, max).map((x) => x.q);
        status.setText(lines.length ? `Planning (${secs} s): ${lines.length} sub-question${lines.length > 1 ? 's' : ''} so far, latest: ${lines[lines.length - 1]}` : `Planning the research… ${secs} s${secs > 20 ? ' (the first message also loads the model)' : ''}`);
      };
      const tick = window.setInterval(show, 1000);
      let planText;
      try {
        planText = await ask(RESEARCH_PLAN_PROMPT(question, today, max), { think: false, maxTokens: 400 }, (piece) => { draft += piece; show(); });
      } finally { window.clearInterval(tick); }
      let plan = parseResearchPlan(planText, max);
      if (!plan.length) plan = [{ q: question, search: question }];
      status.remove();
      if (this.abort === ctrl) { this.abort = null; this.sendBtn.setText('Send'); }

      // 2. Let the user edit it.
      const choice = await this.showResearchPlan(a, question, plan);
      if (!choice) { a.body.createDiv({ cls: 'vco-pending', text: '(research cancelled)' }); return; }
      const run = begin();
      await this.gatherResearch(a, choice, run, found);
      await this.writeResearchReport(a, question, found, run, conv);
    });
  }

  /** The plan as an editable card. Resolves { plan, web, vault } on Start, null on Cancel. */
  showResearchPlan(a, question, plan) {
    const p = this.plugin;
    const box = a.body.createDiv({ cls: 'vco-plan' });
    box.createDiv({ cls: 'vco-plan-title', text: 'Research plan' });
    box.createDiv({ cls: 'vco-plan-hint', text: 'One sub-question per line, optionally with "| search: words". Edit, add or remove lines, then start.' });
    const ta = box.createEl('textarea', { cls: 'vco-plan-text' });
    ta.value = plan.map((x, i) => `${i + 1}. ${x.q}${x.search && x.search !== x.q ? ` | search: ${x.search}` : ''}`).join('\n');
    ta.rows = Math.min(10, plan.length + 1);
    const opts = box.createDiv({ cls: 'vco-toggles' });
    const cb = (label, on, disabled, title) => {
      const l = opts.createEl('label', title ? { attr: { title } } : {}); const c = l.createEl('input', { type: 'checkbox' });
      c.checked = on && !disabled; c.disabled = !!disabled; l.appendText(' ' + label); return c;
    };
    const vaultCb = cb('Search vault', true, !p.stats().files, p.stats().files ? '' : 'The vault isn\'t indexed yet.');
    const webCb = cb('Search the web', p.settings.webSearch !== false, false, 'Uses the search service from settings → Web search.');
    const row = box.createDiv({ cls: 'vco-plan-buttons' });
    const est = row.createSpan({ cls: 'vco-plan-est' });
    const update = () => {
      const n = parseResearchPlan(ta.value, 8).length;
      const calls = n * ((webCb.checked ? Number(p.settings.researchWebPages) || 3 : 0) + (vaultCb.checked ? 1 : 0) + 1) + 1;
      est.setText(n ? `${n} sub-question${n > 1 ? 's' : ''}, about ${calls} model calls` : 'No sub-questions');
    };
    ta.oninput = update; vaultCb.onchange = update; webCb.onchange = update; update();
    const cancel = row.createEl('button', { text: 'Cancel' });
    const start = row.createEl('button', { text: 'Start research', cls: 'mod-cta' });
    this.scrollDown();
    return new Promise((resolve) => {
      cancel.onclick = () => { box.remove(); resolve(null); };
      start.onclick = () => {
        if (this.abort) { new Notice('Vault chat: another answer is still being written. Wait for it or press Stop first.'); return; }
        const edited = parseResearchPlan(ta.value, 8);
        if (!edited.length) { new Notice('Vault chat: the plan has no sub-questions (one numbered line each).'); return; }
        if (!vaultCb.checked && !webCb.checked) { new Notice('Vault chat: pick the vault, the web, or both.'); return; }
        box.remove();
        const done = a.body.createDiv({ cls: 'vco-plan-done' });
        done.createDiv({ cls: 'vco-plan-title', text: 'Research plan' });
        const ol = done.createEl('ol');
        for (const x of edited) ol.createEl('li', { text: x.q });
        resolve({ plan: edited, web: webCb.checked, vault: vaultCb.checked });
      };
    });
  }

  /**
   * Search and read for each sub-question; the notes go in found.subs as they're made. The model
   * works on one source at a time while the pages it needs next are loading. A source whose notes
   * fail is skipped; only when the model fails several times in a row does the run end.
   */
  async gatherResearch(a, { plan, web, vault }, { ask, check, signal }, found) {
    const p = this.plugin;
    const { register } = found;
    const vt = new VaultTools(p);
    vt.signal = signal;
    const acts = a.body.createDiv({ cls: 'vco-actions' });
    const status = a.body.createDiv({ cls: 'vco-pending vco-live' });
    const step = (text) => { status.setText(text); this.scrollDown(); };
    const done = (label, kind = 'read') => this.renderAction(acts, { kind, label });
    const webPages = Math.max(1, Math.min(6, Number(p.settings.researchWebPages) || 3));
    const vaultHits = Math.max(1, Math.min(10, Number(p.settings.researchVaultHits) || 4));
    // What one extraction call may hold: most of the window, minus prompt and answer.
    const srcChars = Math.max(3000, Math.min(24000, Math.round((Number(p.settings.numCtx) || 32768) * 0.55 * 3.5)));
    const seenUrls = new Set();
    let failures = 0; // model calls in a row
    /** A model call that may fail: tried twice, then null. */
    const tryAsk = async (content, opts, what) => {
      for (let attempt = 1; ; attempt++) {
        try { const out = await ask(content, opts); failures = 0; return out; } catch (e) {
          check();
          if (attempt === 1) continue;
          done(`${what}: the model call failed (${e.message})`, 'error');
          if (++failures >= 3) throw e;
          return null;
        }
      }
    };
    try {
      for (const { q } of plan) found.subs.push({ q, notes: [], text: null });
      for (let i = 0; i < plan.length; i++) {
        const sub = plan[i];
        const tag = `${i + 1}/${plan.length}`;
        const { notes } = found.subs[i];
        const extract = async (label, text, nums) => {
          const out = await tryAsk(RESEARCH_EXTRACT_PROMPT(sub.q, label, text.slice(0, srcChars), nums), { think: false, maxTokens: 500 }, `${tag} Taking notes`);
          if (out && !/^\W*NONE\b/i.test(out)) notes.push(out);
          return out !== null;
        };
        // The web search and the first pages load while the model reads the vault excerpts.
        const searching = web ? this.researchPages(vt, sub.search, webPages, seenUrls, signal) : null;
        if (vault) {
          step(`${tag} Searching your vault: ${sub.q}`);
          let hits = [];
          try { hits = await orStopped(p.search(sub.q, vaultHits, { relevance: 'balanced', perNote: 2 }), signal); } catch (e) { check(); done(`${tag} Vault search failed: ${e.message}`, 'error'); }
          if (hits.length) {
            const blocks = hits.map((h) => { const n = register.add({ path: h.path, heading: h.heading, kind: h.kind, text: h.text, score: h.score, via: 'researched' }); return { n, text: `[${n}] ${h.path}${h.heading ? ' > ' + h.heading : ''}\n${h.text}` }; });
            step(`${tag} Reading ${hits.length} excerpt${hits.length > 1 ? 's' : ''} from your vault…`);
            await extract('excerpts from the user\'s notes', blocks.map((b) => b.text).join('\n\n'), blocks.map((b) => `[${b.n}]`).join(', '));
            done(`${tag} Vault: ${hits.length} excerpt${hits.length > 1 ? 's' : ''} for “${sub.q}”`);
          } else done(`${tag} Vault: nothing relevant for “${sub.q}”`);
        }
        if (searching) {
          step(`${tag} Searching the web: ${sub.search}`);
          const { count, via, error, next } = await orStopped(searching, signal);
          if (error) done(`${tag} Web search failed: ${error.message}`, 'error');
          else done(`${tag} Searched the web for “${sub.search}”${via}: ${count} result${count === 1 ? '' : 's'}`);
          for (let item = next(); item; item = next()) {
            const { r, host } = item;
            step(`${tag} Reading ${host}…`);
            const { page, error: failed } = await orStopped(item.loading, signal);
            if (!page) { done(`${tag} Couldn't read ${host}: ${failed.message}`, 'error'); continue; }
            const n = register.add({ url: page.u, title: page.title || r.title, text: page.text.slice(0, 2000), via: 'researched' });
            step(`${tag} Taking notes from ${host}…`);
            const before = notes.length;
            const ok = await extract(`[${n}] ${page.title || r.title} (${page.u})`, page.text, `[${n}]`);
            if (ok) done(`${tag} Read ${host}${notes.length > before ? '' : ' (nothing relevant)'}`);
          }
        }
        check();
        const text = notes.join('\n');
        if (text.length > 1800) {
          step(`${tag} Summing up: ${sub.q}`);
          found.subs[i].text = await tryAsk(RESEARCH_CONDENSE_PROMPT(sub.q, text), { think: false, maxTokens: 400 }, `${tag} Summing up`);
        }
        found.subs[i].text = found.subs[i].text || text.slice(0, 4000) || '(No relevant information found.)';
      }
    } finally { status.remove(); }
  }

  /**
   * Search the web and start loading the first `want` pages at once. next() gives the pages in
   * the order of the results, as { r, host, loading: Promise<{ page?, error? }> }; for each one
   * that couldn't be read, another result is loaded. Never rejects.
   */
  async researchPages(vt, query, want, seenUrls, signal) {
    let results = []; let via = ''; let error = null;
    try { ({ results, via } = await vt.searchWith(query, false)); } catch (e) { error = e; }
    results = results.filter((r) => /^https?:\/\//i.test(r.url) && !seenUrls.has(r.url));
    const count = results.length;
    const queue = [];
    const load = () => {
      if (signal.aborted) return;
      let r = results.shift();
      while (r && seenUrls.has(r.url)) r = results.shift();
      if (!r) return;
      seenUrls.add(r.url);
      let host = r.url; try { host = new URL(r.url).hostname.replace(/^www\./, ''); } catch (_) { /* keep */ }
      const loading = vt.fetchPage(r.url).then((page) => ({ page }), (e) => { load(); return { error: e }; });
      queue.push({ r, host, loading });
    };
    for (let i = 0; i < want; i++) load();
    return { count, via, error, next: () => queue.shift() };
  }

  /** The report from what was gathered, also when that was stopped halfway. */
  async writeResearchReport(a, question, found, { ask, signal }, conv) {
    const p = this.plugin;
    const { register } = found;
    if (found.seg) found.seg.remove(); // an unfinished one
    const findings = found.subs.map((x) => `### ${x.q}\n${x.text || x.notes.join('\n').slice(0, 4000) || '(Not researched.)'}`);
    const status = a.body.createDiv({ cls: 'vco-pending vco-live' });
    const step = (text) => { status.setText(text); this.scrollDown(); };
    // The report. Thinking (when the chat panel's toggle is on) is kept short by default: with all
    // the findings in front of it, a small model can reason for many minutes. Ollama has no limit for
    // that, so the plugin stops the reasoning at a budget and asks again without thinking, handing
    // over what it reasoned so far.
    step('Writing the report…');
    const seg = a.body.createDiv({ cls: 'vco-seg markdown-rendered' });
    found.seg = seg;
    let md = '';
    const queue = this.answerQueue();
    const schedule = () => queue.request(() => ({ el: seg, text: md }));
    const render = (final = false) => { const text = md; return queue.flush(() => ({ el: seg, text, final })); };
    const prompt = RESEARCH_REPORT_PROMPT(question, findings.join('\n\n'));
    const mode = p.settings.researchReportThinking || 'short';
    const thinkingOn = mode !== 'off' && !!(await p.thinkSetting(p.settings.chatModel));
    const BUDGET = 1800; // characters of reasoning, about 450 tokens
    const reasoning = () => splitThinking(md).thinking.map((t) => t.text).join('\n\n');
    let cut = false;
    let sub = null;
    const onPiece = (piece) => {
      md += piece; status.hide(); schedule();
      if (sub && !cut) {
        const { rest } = splitThinking(md);
        if (!rest && reasoning().length > BUDGET) { cut = true; sub.abort(); }
      }
    };
    let report;
    try {
      if (!thinkingOn) report = await ask(prompt, { think: false }, onPiece);
      else if (mode === 'full') report = await ask(prompt, {}, onPiece);
      else {
        sub = new AbortController();
        const parent = signal;
        parent.addEventListener('abort', () => sub.abort(), { once: true });
        try {
          report = await ask(prompt, { think: true, signal: sub.signal }, onPiece);
        } catch (e) {
          if (!cut || parent.aborted) throw e;
        }
        if (cut) {
          const notes = reasoning();
          md = `<think>${notes}\n\n(Thinking cut short here to save time.)</think>`;
          await render();
          step('Writing the report…');
          report = await ask(`${prompt}\n\nYour notes from thinking about this report so far (use them; don't repeat them):\n${notes}`, { think: false }, (piece) => { md += piece; status.hide(); schedule(); });
        }
      }
    } finally { status.remove(); }
    const thought = reasoning();
    md = (thought ? `<think>${thought}</think>` : '') + report;
    await render(true);

    const used = this.usedSources(report, register, [], null);
    if (used.any) this.renderSources(a.wrap, used);
    this.linkCitations(a.body, register);
    conv.urls.add(...register.items.map((x) => x.url));
    conv.history.push({ role: 'user', content: `(Research request) ${question}` });
    conv.history.push({ role: 'assistant', content: namedCitations(report, register) });
    await this.recordExchange(
      { role: 'user', text: question, research: true },
      { role: 'assistant', text: report, sources: register.items.map(slimSource), cited: used.cited, guessed: used.guessed, read: used.read, changed: [] },
      conv,
    );

    // Save as note: the report with a numbered source list.
    const bar = this.answerBar(a.wrap);
    this.answerButton(bar, 'copy', 'Copy', () => this.copyAnswer(report));
    const save = this.answerButton(bar, 'save', 'Save as note', () => {});
    const saveText = save.querySelector('.vco-action-btn-text');
    save.onclick = async () => {
      save.disabled = true;
      try {
        const f = await this.saveResearchNote(question, report, register);
        saveText.setText('Saved'); new Notice(`Vault chat: saved ${f.path}`);
        this.app.workspace.openLinkText(f.path, '', true);
      } catch (e) { save.disabled = false; new Notice(`Vault chat: couldn't save: ${e.message}`); }
    };
  }

  async saveResearchNote(question, report, register) {
    const folder = normalizePath(String(this.plugin.settings.researchFolder || 'Research').trim() || 'Research');
    const name = question.replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Research';
    let path = normalizePath(`${folder}/${name}.md`);
    for (let i = 2; this.app.vault.getAbstractFileByPath(path); i++) path = normalizePath(`${folder}/${name} ${i}.md`);
    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder).catch(() => {});
    const cited = new Set(citedNumbers(report));
    const lines = register.items.map((src, i) => ({ src, n: i + 1 })).filter((x) => cited.has(x.n))
      .map(({ src, n }) => `${n}. ${src.url ? `[${(src.title || src.url).replace(/[[\]]/g, '')}](${src.url})` : `[[${src.path.replace(/\.md$/, '')}${src.heading && (src.kind || 'note') === 'note' ? '#' + src.heading.split(' > ').pop() : ''}]]`}`);
    const body = `---\ntype: research\ncreated: ${new Date().toISOString().slice(0, 10)}\nquestion: ${JSON.stringify(question)}\n---\n\n${safeAnswerMarkdown(report, (u) => register.items.some((x) => x.url && urlKey(x.url) === urlKey(u)))}\n\n## Sources\n${lines.join('\n') || '(none cited)'}\n`;
    return this.app.vault.create(path, body);
  }

  /**
   * What this answer actually drew on: sources it cites, files the model read or changed with
   * tools, and the open window. Excerpts that were provided but not used are kept apart.
   */
  usedSources(answer, register, changed, openWindow) {
    const cited = citedNumbers(answer).filter((n) => register.get(n));
    const guessed = cited.length ? [] : likelyUsed(answer, register);
    const shown = new Set([...cited, ...guessed]);
    const read = register.items.map((x, i) => i + 1).filter((n) => ['read', 'webpage', 'image'].includes(register.get(n).via) && !shown.has(n));
    const notUsed = register.items.map((x, i) => i + 1).filter((n) => !shown.has(n) && !read.includes(n));
    const win = openWindow && openWindow.file ? openWindow.file.path : null;
    return {
      register, cited, guessed, read, changed, notUsed, openWindow: win,
      any: cited.length + guessed.length + read.length + changed.length + (win ? 1 : 0) + notUsed.length > 0,
      count: cited.length + guessed.length + read.length + changed.length + (win ? 1 : 0),
    };
  }

  openSource(src, evt) {
    if (src.url) { window.open(src.url); return; }
    const kind = src.kind || 'note';
    const section = src.heading ? src.heading.split(' > ').pop() : '';
    const page = kind === 'pdf' && /^Page (\d+)$/.exec(section);
    let target = src.path;
    if (kind === 'note' && section) target = `${src.path}#${section}`;
    if (page) target = `${src.path}#page=${page[1]}`;
    this.app.workspace.openLinkText(target, '', !!(evt && (evt.ctrlKey || evt.metaKey)));
  }

  sourceLabel(src) {
    if (src.url) {
      let host = src.url; try { host = new URL(src.url).hostname.replace(/^www\./, ''); } catch (_) { /* keep */ }
      return '🌐 ' + (src.title && src.title !== src.url ? `${src.title} · ${host}` : host);
    }
    const kind = src.kind || 'note';
    const section = src.heading ? src.heading.split(' > ').pop() : '';
    const icon = { image: '🖼 ', canvas: '▦ ', pdf: '📄 ', base: '▤ ' }[kind] || '';
    return icon + src.path.replace(/\.md$/, '') + (section && kind !== 'image' ? ' › ' + section : '');
  }

  /** Turn [n] in the rendered answer into links to that source. */
  linkCitations(root, register) {
    if (typeof document === 'undefined' || !document.createTreeWalker || !root || !root.nodeType) return;
    const walker = document.createTreeWalker(root, 4 /* text */);
    const nodes = [];
    const CITE = /\[\d{1,3}(?:\s*[,–-]\s*\d{1,3})*\]/g;
    while (walker.nextNode()) if (walker.currentNode.nodeValue.search(CITE) >= 0 && !walker.currentNode.parentElement.closest('code, pre, a')) nodes.push(walker.currentNode);
    for (const t of nodes) {
      const frag = document.createDocumentFragment();
      const link = (label, n) => {
        const src = register.get(n);
        if (!src) { frag.append(label); return; }
        const a = document.createElement('a');
        a.className = 'vco-cite';
        a.textContent = label;
        a.title = this.sourceLabel(src);
        a.onclick = (evt) => { evt.preventDefault(); this.openSource(src, evt); };
        frag.append(a);
      };
      let last = 0;
      for (const m of t.nodeValue.matchAll(CITE)) {
        frag.append(t.nodeValue.slice(last, m.index));
        if (/^\[\d+\]$/.test(m[0])) link(m[0], Number(m[0].slice(1, -1)));
        else for (const part of m[0].split(/(\d+)/)) { if (/^\d+$/.test(part)) link(part, Number(part)); else frag.append(part); } // [1, 4]: each number is a link
        last = m.index + m[0].length;
      }
      frag.append(t.nodeValue.slice(last));
      t.replaceWith(frag);
    }
  }

  renderAction(container, action) {
    const conv = this.conv;
    const icons = { read: 'search', edit: 'pencil', rejected: 'x-circle', error: 'alert-triangle' };
    const row = container.createDiv({ cls: `vco-action vco-action-${action.kind}` });
    const icon = row.createSpan({ cls: 'vco-action-icon' });
    try { setIcon(icon, icons[action.kind] || 'dot'); } catch (_) { /* ignore */ }
    row.createSpan({ cls: 'vco-action-label', text: action.label });
    if (action.image) {
      const img = row.createEl('img', { cls: 'vco-action-thumb', attr: { src: `data:${mimeFromB64(action.image)};base64,${action.image}`, alt: '' } });
      img.onclick = () => img.toggleClass('vco-action-thumb-big', !img.hasClass('vco-action-thumb-big'));
    }
    const btn = (icon, label) => {
      const b = row.createEl('button', { cls: 'clickable-icon vco-action-btn', attr: { 'aria-label': label } });
      const i = b.createSpan({ cls: 'vco-action-btn-icon' });
      try { setIcon(i, icon); } catch (_) { /* text only */ }
      b.createSpan({ cls: 'vco-action-btn-text', text: label });
      return b;
    };
    if (action.path && action.kind === 'edit') {
      const open = btn('external-link', 'Open');
      open.onclick = () => this.app.workspace.openLinkText(action.path, '', false);
    }
    if (action.undo) {
      const undo = btn('undo-2', 'Undo');
      undo.onclick = async () => {
        undo.disabled = true;
        try {
          await action.undo();
          row.addClass('vco-undone');
          undo.querySelector('.vco-action-btn-text').setText('Undone');
          conv.history.push({ role: 'user', content: `(I undid this change: ${action.label})` });
          conv.history.push({ role: 'assistant', content: 'Understood, that change was reverted.' });
          if (conv.chatId) await this.recordExchange({ role: 'note', text: `Undone: ${action.label}` }, null, conv);
        } catch (err) {
          undo.disabled = false;
          new Notice(`Undo failed: ${err.message}`);
        }
      };
    }
  }

  renderSources(wrap, used) {
    const det = wrap.createEl('details', { cls: 'vco-sources' });
    det.createEl('summary', { text: used.count ? `Sources (${used.count})` : 'Sources: none used' });
    const reg = used.register;
    const item = (list, src, n, note) => {
      const li = list.createEl('li');
      if (n) li.createSpan({ cls: 'vco-cite-num', text: `[${n}] ` });
      const link = li.createEl('a', { cls: 'vco-source-link', text: this.sourceLabel(src) });
      link.onclick = (evt) => { evt.preventDefault(); this.openSource(src, evt); };
      if (note) li.createSpan({ cls: 'vco-score', text: ` ${note}` });
    };
    const section = (title, entries) => {
      if (!entries.length) return;
      det.createDiv({ cls: 'vco-sources-title', text: title });
      const ul = det.createEl('ul');
      for (const e of entries) item(ul, e.src, e.n, e.note);
    };
    section('Cited in the answer', used.cited.map((n) => ({ src: reg.get(n), n, note: { search: '(found by search)', read: '(read by the model)', web: '(web search)', webpage: '(web page read by the model)', image: '(image viewed by the model)' }[reg.get(n).via] || '' })));
    section('Probably used (the answer has no citations)', used.guessed.map((n) => ({ src: reg.get(n), n, note: '(matched by wording)' })));
    section('Read by the model', used.read.map((n) => ({ src: reg.get(n), n })));
    section('Changed', used.changed.map((path) => ({ src: { path, kind: fileKind({ extension: path.split('.').pop() }) || 'note' } })));
    if (used.openWindow && !reg.items.some((x) => x.path === used.openWindow)) section('Open window', [{ src: { path: used.openWindow, kind: fileKind({ extension: used.openWindow.split('.').pop() }) || 'note' } }]);
    if (used.notUsed.length) {
      const more = det.createEl('details', { cls: 'vco-sources-more' });
      more.createEl('summary', { text: `Also provided, not used (${used.notUsed.length})` });
      const ul = more.createEl('ul');
      for (const n of used.notUsed) item(ul, reg.get(n), n, reg.get(n).score != null ? `${(reg.get(n).score * 100).toFixed(0)}%` : '');
    }
  }
}
