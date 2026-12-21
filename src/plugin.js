import { Notice, Platform, Plugin, TFile, normalizePath, requestUrl } from 'obsidian';
import { canvasToText } from './canvas.js';
import { ChatView } from './chat-view.js';
import { DEFAULT_SETTINGS, DEFAULT_SYSTEM_PROMPT, EMBED_BATCH, INDEX_VERSION, OLD_DEFAULT_PROMPTS, VIEW_TYPE } from './constants.js';
import { IMAGE_INDEX_PROMPT, isImageExt, settingsToSave } from './helpers.js';
import { NAME_ONLY, b64ToF32, bytesToB64, chunkMarkdown, embedPrefixes, embedTextFor, extractPdfText, fileKind, normalizeVec, pdfHasText, pdfPagesToMarkdown, propertiesChunk } from './indexing.js';
import { Bm25Index, decodeVectors, encodeVectors, fuseRankings, matchesFilters, normalizeFilters, scoreVectors } from './search.js';
import { OllamaSetupModal } from './installer.js';
import { RewriteModal, ToolListModal, ToolLogModal } from './modals.js';
import { OllamaProvider, OpenAIProvider, guessCaps, isOllamaCloudModel, makeRef, parseRef } from './providers.js';
import { VaultChatSettingTab } from './settings.js';
import { ChatStore, chatToMarkdown } from './chats.js';
import { KnownUrls, safeAnswerMarkdown } from './web-safety.js';
import { SEARX_LIST_URL, WEB_UA, browserHeaders, parseSearxHtml, rankSearxInstances, withTimeout } from './web.js';

/* ------------------------------ plugin ----------------------------- */

const SELECTION_ACTIONS = { ask: 'Ask about selection', explain: 'Explain selection', summarize: 'Summarize selection', related: 'Find related notes', rewrite: 'Rewrite selection…' };
const SELECTION_ICONS = { ask: 'message-square', explain: 'lightbulb', summarize: 'list', related: 'link', rewrite: 'pencil' };

export class VaultChatPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    await this.migrateKeys();
    this.index = { version: INDEX_VERSION, embedModel: this.settings.embedModel, files: {}, imageDescs: {} };
    this.flat = null; // cached flat array of chunks for search
    this.indexing = false;
    this.pendingPaths = new Set();
    this.pendingTimer = null;
    this.stopRequested = false;
    this.queryVecs = new Map(); // recent query embeddings (search and conversation recall share them)
    this.retryDelay = 0;
    this.retryTimer = null;
    this.register(() => { if (this.retryTimer) window.clearTimeout(this.retryTimer); });
    this.chats = new ChatStore(this);

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('vco-status');

    this.registerView(VIEW_TYPE, (leaf) => new ChatView(leaf, this));
    this.addRibbonIcon('message-square', 'Open vault chat', () => this.activateView());

    this.addCommand({ id: 'open-chat', name: 'Open chat', callback: () => this.activateView() });
    if (Platform && Platform.isDesktopApp) this.addCommand({ id: 'install-ollama', name: 'Install Ollama and models', callback: () => new OllamaSetupModal(this.app, this).open() });
    this.addCommand({ id: 'update-index', name: 'Update index (changed notes only)', callback: () => this.buildIndex({ full: false }) });
    this.addCommand({ id: 'rebuild-index', name: 'Rebuild index from scratch', callback: () => this.buildIndex({ full: true }) });
    this.addCommand({ id: 'stop-indexing', name: 'Stop indexing', callback: () => this.stopIndexing() });
    this.addCommand({ id: 'show-tools', name: 'Show the tools the model can use', callback: () => new ToolListModal(this.app, this).open() });
    this.addCommand({ id: 'show-tool-log', name: 'Show recent tool calls', callback: () => new ToolLogModal(this.app, this).open() });

    // Selected text in a note: ask, explain, summarize, find related notes, rewrite.
    for (const [kind, name] of Object.entries(SELECTION_ACTIONS)) {
      this.addCommand({
        id: `selection-${kind}`, name: `Selection: ${name}`,
        editorCheckCallback: (checking, editor, view) => {
          if (!editor.getSelection().trim()) return false;
          if (!checking) this.selectionAction(kind, editor, view);
          return true;
        },
      });
    }
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      if (!editor.getSelection().trim()) return;
      menu.addSeparator();
      for (const [kind, name] of Object.entries(SELECTION_ACTIONS)) {
        menu.addItem((item) => item.setTitle(`Vault chat: ${name}`).setIcon(SELECTION_ICONS[kind]).onClick(() => this.selectionAction(kind, editor, view)));
      }
    }));

    this.addSettingTab(new VaultChatSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(async () => {
      await this.loadIndex();
      this.registerVaultEvents();
      if (this.getFlat().length) this.buildKeywordIndexInBackground();
      if (!this.isConfigured()) {
        this.setStatus('Vault chat: setup needed');
        new Notice('Vault chat needs setup: connect to Ollama and choose your models in the plugin settings.', 10000);
        return;
      }
      if (this.settings.autoIndex) this.buildIndex({ full: false, quiet: true });
    });
  }

  /** Write a chat as a Markdown note (in the chat export folder); returns the new file. */
  async exportChatNote(chat) {
    const folder = normalizePath(String(this.settings.chatExportFolder || 'Vault Chat').trim() || 'Vault Chat');
    const name = String(chat.title || 'Chat').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Chat';
    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder).catch(() => {});
    let path = normalizePath(`${folder}/${name}.md`);
    for (let i = 2; this.app.vault.getAbstractFileByPath(path); i++) path = normalizePath(`${folder}/${name} ${i}.md`);
    const known = new KnownUrls();
    known.addTranscript(chat.transcript);
    const transcript = (chat.transcript || []).map((m) => (m.role === 'assistant' ? Object.assign({}, m, { text: safeAnswerMarkdown(m.text, (u) => known.has(u)) }) : m));
    return this.app.vault.create(path, chatToMarkdown(Object.assign({}, chat, { transcript })));
  }

  /* ------------------------------ setup ------------------------------ */

  isConfigured() {
    const s = this.settings;
    return !!(s.setupComplete && s.chatModel && s.embedModel);
  }

  missingSetup() {
    const s = this.settings;
    const out = [];
    if (!this.providers().some((p) => p.usable)) out.push('enter the address of Ollama or another model server');
    if (!s.chatModel) out.push('choose a chat model');
    if (!s.embedModel) out.push('choose an embedding model');
    for (const [ref, role] of [[s.chatModel, 'chat'], [s.embedModel, 'embedding']]) {
      if (!ref) continue;
      const prov = this.getProvider(parseRef(ref).pid);
      if (!prov) out.push(`choose a new ${role} model (its provider was removed)`);
      else if (!prov.usable) out.push(`enter the ${prov.name} URL for the ${role} model, or choose another`);
    }
    if (!out.length && !s.setupComplete) out.push('check that the chosen models are available');
    return out;
  }

  /** Keep the last 100 tool calls, to see what went wrong ("Show recent tool calls"). */
  logToolCall(entry) {
    this.toolLog = this.toolLog || [];
    let args = entry.args;
    try { if (typeof args === 'string') args = JSON.parse(args); } catch (_) { /* keep as text */ }
    this.toolLog.push(Object.assign({ time: new Date() }, entry, { args, result: String(entry.result || '').slice(0, 600) }));
    if (this.toolLog.length > 100) this.toolLog.shift();
  }

  /* ---------------------------- providers ---------------------------- */

  providers() {
    const key = JSON.stringify([this.settings.ollamaUrl, this.settings.openaiEndpoints]);
    if (this._providersKey !== key) {
      const keep = this._providers && this._providers.find((p) => p.id === 'ollama');
      const ollama = new OllamaProvider(this);
      if (keep && keep.base === ollama.base) /** @type {any} */ (ollama).capsCache = /** @type {any} */ (keep).capsCache;
      this._providers = [ollama, ...this.settings.openaiEndpoints.map((ep) => new OpenAIProvider(this, ep))];
      this._providersKey = key;
    }
    return this._providers;
  }

  getProvider(pid) { return this.providers().find((p) => p.id === pid) || null; }

  /* ----------------------------- API keys ----------------------------- */
  // With Obsidian 1.11.4+, API keys live in Obsidian's secret storage (on this device, outside
  // the vault); data.json keeps only the secret's id. Older versions keep the key in data.json.

  secretStore() {
    const ss = /** @type {any} */ (this.app).secretStorage;
    return ss && typeof ss.getSecret === 'function' && typeof ss.setSecret === 'function' ? ss : null;
  }

  secretIdFor(ep) {
    return `vault-chat-${String(ep.id || 'server').toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`.slice(0, 64);
  }

  /** The API key of an OpenAI-compatible endpoint ('' when none). */
  endpointKey(ep) {
    if (ep.secretId) {
      const ss = this.secretStore();
      return ss ? String(ss.getSecret(ep.secretId) || '') : '';
    }
    return String(ep.apiKey || '');
  }

  /** Store an endpoint's API key: in secret storage when available, otherwise in data.json. */
  async setEndpointKey(ep, value) {
    const v = String(value || '').trim();
    const ss = this.secretStore();
    if (ss) {
      const id = ep.secretId || this.secretIdFor(ep);
      ss.setSecret(id, v);
      ep.secretId = id;
      ep.apiKey = '';
    } else {
      ep.apiKey = v;
    }
    await this.saveSettings();
  }

  /** Move a key that is still in data.json into secret storage. */
  async moveKeyToSecretStorage(ep) {
    if (!this.secretStore() || !ep.apiKey) return false;
    await this.setEndpointKey(ep, ep.apiKey);
    return true;
  }

  /**
   * On load: move every key still in data.json into secret storage (when Obsidian has it).
   * A key is cleared from data.json only once secret storage returns it; failures keep it there.
   * @returns {Promise<number>} how many keys were moved
   */
  async migrateKeys() {
    const ss = this.secretStore();
    if (!ss) return 0;
    let moved = 0;
    for (const ep of this.settings.openaiEndpoints || []) {
      const v = String(ep.apiKey || '').trim();
      if (!v) continue;
      try {
        const id = ep.secretId || this.secretIdFor(ep);
        ss.setSecret(id, v);
        if (String(ss.getSecret(id) || '') !== v) continue;
        ep.secretId = id;
        ep.apiKey = '';
        moved++;
      } catch (e) {
        console.warn('[vault-chat] could not move API key to secure storage', e);
      }
    }
    if (moved) await this.saveSettings();
    return moved;
  }

  /** Forget an endpoint's stored key (when the endpoint is removed). */
  forgetEndpointKey(ep) {
    const ss = this.secretStore();
    if (ss && ep.secretId) { try { ss.setSecret(ep.secretId, ''); } catch (_) { /* gone */ } }
  }

  /** Provider + model name for a ref, or throws a readable error. */
  resolveRef(ref, role) {
    const { pid, model } = parseRef(ref);
    const prov = this.getProvider(pid);
    if (!model) throw new Error(`No ${role} model is selected in settings.`);
    if (!prov) throw new Error(`The provider for the ${role} model "${model}" was removed. Choose another model in settings.`);
    if (!prov.usable) throw new Error(`${prov.name} has no URL set, so the ${role} model "${model}" can't be used.`);
    return { prov, model };
  }

  /** True when prompts for this model leave the computer: a remote server, or an Ollama cloud model. */
  isCloudRef(ref) {
    if (!ref) return false;
    const { pid, model } = parseRef(ref);
    const prov = this.getProvider(pid);
    if (!prov) return false;
    if (prov.cloud) return true;
    const known = (this.availableModels || []).find((m) => m.ref === ref);
    return !!(known && known.cloud) || (prov instanceof OllamaProvider && isOllamaCloudModel(model));
  }

  /** An Ollama cloud model on a local Ollama (runs on ollama.com). */
  isOllamaCloudRef(ref) {
    if (!ref) return false;
    const prov = this.getProvider(parseRef(ref).pid);
    return prov instanceof OllamaProvider && !prov.cloud && this.isCloudRef(ref);
  }

  modelLabel(ref) {
    if (!ref) return '';
    return `${parseRef(ref).model}${this.isCloudRef(ref) ? ' 🌐' : ''}`;
  }

  /**
   * Load models from every usable provider. Result: this.availableModels = [{ ref, pid, provider,
   * name, label, caps, size, cloud }] and this.providerStatus = { pid: { ok, count, error } }.
   * Providers without a URL are skipped.
   */
  async refreshModels() {
    const all = [];
    const status = {};
    await Promise.all(this.providers().map(async (prov) => {
      if (!prov.usable) { status[prov.id] = { ok: false, skipped: true }; return; }
      try {
        const list = await prov.listModels();
        for (const m of list) {
          all.push({ ref: makeRef(prov.id, m.name), pid: prov.id, provider: prov.name, name: m.name, label: m.label || m.name, caps: m.caps || [], size: m.size || 0, cloud: !!(prov.cloud || m.cloud) });
        }
        status[prov.id] = { ok: true, count: list.length, warning: /** @type {any} */ (list).partialError || null };
      } catch (e) {
        const where = prov.base ? ` at ${prov.base}` : '';
        const hint = prov instanceof OllamaProvider ? ' Is Ollama running and reachable from this device?' : ' Check the URL and your internet connection.';
        status[prov.id] = { ok: false, error: e.status ? e.message : `Could not reach ${prov.name}${where}: ${e.message}.${hint}` };
      }
    }));
    const order = new Map(this.providers().map((p, i) => [p.id, i]));
    all.sort((a, b) => (order.get(a.pid) - order.get(b.pid)) || a.name.localeCompare(b.name));
    this.availableModels = all;
    this.providerStatus = status;
    return all;
  }

  /** Embedding models on remote (non-local) servers only when the user allowed it. */
  embedAllowed(ref) {
    return this.settings.allowCloudEmbeddings || !this.isCloudRef(ref);
  }

  /** Returns true if configured; otherwise tells the user and opens settings. */
  requireConfigured() {
    if (this.isConfigured()) return true;
    new Notice(`Vault chat isn't set up yet: ${this.missingSetup().join(', ')}.`, 8000);
    this.openSettings();
    return false;
  }

  openSettings() {
    try {
      const setting = /** @type {any} */ (this.app).setting;
      setting.open();
      setting.openTabById(this.manifest.id);
    } catch (_) {
      new Notice('Open Settings → Vault Chat to finish setup.');
    }
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const v = /** @type {any} */ (leaf.view);
      if (v && v.refreshStats) v.refreshStats();
      if (v && v.onSetupChanged) v.onSetupChanged();
    }
  }

  onunload() {
    if (this.pendingTimer) window.clearTimeout(this.pendingTimer);
    if (this.saveTimer) { window.clearTimeout(this.saveTimer); this.saveIndex().catch(() => {}); }
  }

  /**
   * Save the index soon. Saving writes the whole index, which in a large vault takes a moment and
   * briefly holds up Obsidian, so updates while you type are saved at most every 30 seconds.
   */
  saveIndexSoon() {
    if (this.saveTimer) return;
    this.saveTimer = window.setTimeout(async () => {
      this.saveTimer = null;
      if (this.indexing) { this.saveIndexSoon(); return; }
      try { await this.saveIndex(); } catch (e) { console.warn('[vault-chat] saving the index failed', e); }
    }, 30000);
  }

  async loadSettings() {
    /** @type {import('./constants.js').VaultChatSettings} */
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.openaiEndpoints = (Array.isArray(this.settings.openaiEndpoints) ? this.settings.openaiEndpoints : []).map((e) => Object.assign({}, e));
    this.settings.toolGroups = Object.assign({}, DEFAULT_SETTINGS.toolGroups, this.settings.toolGroups || {});
    if (OLD_DEFAULT_PROMPTS.includes(this.settings.systemPrompt)) this.settings.systemPrompt = DEFAULT_SYSTEM_PROMPT;
    // 8192 was the old default context window; 16k leaves room for the tools. Done once.
    if (!this.settings.ctxMigrated) {
      if (Number(this.settings.numCtx) === 8192) this.settings.numCtx = 16384;
      this.settings.ctxMigrated = true;
      await this.saveSettings();
    }
    // 1.28 raised the default to 32k. Earlier versions saved every setting, so installs still on
    // the old default of 16384 have it stored: move them up once.
    if (!this.settings.ctx32Migrated) {
      if (Number(this.settings.numCtx) === 16384) this.settings.numCtx = 32768;
      this.settings.ctx32Migrated = true;
      await this.saveSettings();
    }
    // Claude API support was removed: don't keep an old key lying around in data.json.
    if (!this.settings.memoryMigrated) {
      // Before conversation memory, 6 full turns was the default; with recall, 3 is enough.
      if (this.settings.historyTurns === 6) this.settings.historyTurns = 3;
      this.settings.memoryMigrated = true;
      await this.saveSettings();
    }
    if (!this.settings.ddgDefaultRestored) {
      // 1.20 switched everyone to public SearXNG; its results were often poor, so DuckDuckGo is the
      // default again. Move those installs back once (public SearXNG stays available in settings).
      if (this.settings.webProvider === 'searxng-public') this.settings.webProvider = 'duckduckgo';
      this.settings.ddgDefaultRestored = true;
      await this.saveSettings();
    }
    if ('anthropicKey' in this.settings || 'maxOutputTokens' in this.settings || 'maxToolRounds' in this.settings) {
      delete this.settings.anthropicKey;
      delete this.settings.maxOutputTokens;
      delete this.settings.maxToolRounds;
      await this.saveSettings();
    }
  }

  /** Only values that differ from the defaults are written, so a later default change reaches you. */
  async saveSettings() {
    await this.saveData(settingsToSave(this.settings, DEFAULT_SETTINGS));
  }

  get indexPath() {
    return normalizePath(`${this.manifest.dir}/index.json`);
  }

  get indexBinPath() {
    return normalizePath(`${this.manifest.dir}/index.bin`);
  }

  /** Open (or show) the chat panel; returns its ChatView. */
  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await workspace.revealLeaf(leaf);
    return /** @type {ChatView} */ (leaf.view);
  }

  /** Act on the text selected in an editor (editor menu and commands). */
  async selectionAction(kind, editor, view) {
    const sel = editor.getSelection().trim();
    if (!sel || !this.requireConfigured()) return;
    if (kind === 'rewrite') { new RewriteModal(this.app, this, editor, view && view.file).open(); return; }
    const chat = await this.activateView();
    if (!chat || typeof chat.askWith !== 'function') return;
    const from = view && view.file ? ` (from ${view.file.basename})` : '';
    const quote = (sel.length > 6000 ? sel.slice(0, 6000) + '…' : sel).replace(/\n/g, '\n> ');
    const lead = {
      ask: `About this passage${from}:`,
      explain: `Explain this passage${from}:`,
      summarize: `Summarize this passage${from} in a few bullet points:`,
      related: `Which notes in my vault are related to this passage${from}, and how? Cite them.`,
    }[kind];
    chat.askWith(`${lead}\n\n> ${quote}\n\n`, { send: kind !== 'ask' });
  }

  setStatus(text) {
    this.statusEl.setText(text);
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = /** @type {any} */ (leaf.view);
      if (view && view.refreshStats) view.refreshStats();
    }
  }

  stats() {
    const c = { notes: 0, canvases: 0, pdfs: 0, images: 0, chunks: 0, scannedPdfs: 0 };
    for (const f of Object.values(this.index.files)) {
      const k = f.kind || 'note';
      if (k === 'image') c.images++;
      else if (k === 'canvas') c.canvases++;
      else if (k === 'pdf') { if (f.noText) c.scannedPdfs++; else c.pdfs++; }
      else c.notes++;
      c.chunks += f.chunks.length;
    }
    c.files = c.notes + c.canvases + c.pdfs + c.images; // scanned PDFs have nothing searchable
    return c;
  }

  /** "12 notes, 2 canvases, 3 PDFs" — leaves out kinds with zero. */
  /** @param {{ notes: number, canvases: number, pdfs: number, images: number, [k: string]: any }} [s] */
  countsText(s = this.stats()) {
    const parts = [`${s.notes} notes`];
    if (s.canvases) parts.push(`${s.canvases} canvas${s.canvases > 1 ? 'es' : ''}`);
    if (s.pdfs) parts.push(`${s.pdfs} PDF${s.pdfs > 1 ? 's' : ''}`);
    if (s.images) parts.push(`${s.images} images`);
    return parts.join(', ');
  }

  statusLine() {
    return `Vault chat: ${this.countsText()} indexed${this.kwBuild ? ' · keyword search warming up…' : ''}`;
  }

  /** The idle status line, unless indexing is showing its progress. */
  refreshIdleStatus() {
    if (!this.indexing && this.isConfigured()) this.setStatus(this.statusLine());
  }

  imagesEnabled() {
    return !!(this.settings.indexImages && this.settings.visionModel);
  }

  isIndexable(file) {
    if (!(file instanceof TFile) || this.isExcluded(file.path)) return false;
    const kind = fileKind(file);
    if (kind === 'note') return true;
    if (kind === 'canvas') return !!this.settings.indexCanvases;
    if (kind === 'pdf') return this.isIndexablePdf(file);
    if (kind === 'image') return this.imagesEnabled() && this.isIndexableImage(file);
    return false;
  }

  isIndexablePdf(file) {
    const maxMB = Number(this.settings.maxPdfMB) || 50;
    return !!this.settings.indexPdfs && !this.isExcluded(file.path) && !(file.stat && file.stat.size > maxMB * 1e6);
  }

  /** Readable text of a note, canvas or PDF (for indexing, chat context and tools). */
  /**
   * @param {any} file
   * @param {{ ids?: boolean, maxChars?: number }} [opts]
   */
  async readAsText(file, { ids = false, maxChars } = {}) {
    const kind = fileKind(file);
    if (kind === 'note') return this.app.vault.cachedRead(file);
    if (kind === 'canvas') {
      const t = canvasToText(await this.app.vault.cachedRead(file), { ids });
      if (t === null) throw new Error(`${file.path} is not a valid canvas file.`);
      return t || '(empty canvas)';
    }
    if (kind === 'pdf') {
      const maxMB = Number(this.settings.maxPdfMB) || 50;
      if (file.stat && file.stat.size > maxMB * 1e6) throw new Error(`${file.path} is larger than ${maxMB} MB.`);
      const { pages } = await extractPdfText(await this.app.vault.readBinary(file), { maxChars });
      if (!pdfHasText(pages)) return '';
      return pdfPagesToMarkdown(pages);
    }
    if (kind === 'base') return this.app.vault.cachedRead(file);
    throw new Error(`${file.path} is not a note, canvas, base or PDF.`);
  }

  /** Image files are indexed only if they're a supported type and within the size limit. */
  isIndexableImage(file) {
    const maxMB = Number(this.settings.maxImageMB) || 10;
    return isImageExt(file.extension) && !this.isExcluded(file.path) && !(file.stat && file.stat.size > maxMB * 1e6);
  }

  isExcluded(path) {
    const raw = String(this.settings.excludedFolders || '');
    if (this.excludedFor !== raw) {
      this.excludedFor = raw;
      this.excludedPrefixes = raw.split(/[\n,]/).map((s) => s.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
    }
    return this.excludedPrefixes.some((p) => path === p || path.startsWith(p + '/'));
  }

  /* ---------------------------- index I/O ---------------------------- */

  async loadIndex() {
    try {
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(this.indexPath))) return;
      const raw = JSON.parse(await adapter.read(this.indexPath));
      let rows = null;
      if (raw.version === 2) {
        if (!(await adapter.exists(this.indexBinPath))) throw new Error('index.bin is missing');
        const bin = decodeVectors(await adapter.readBinary(this.indexBinPath));
        // Saved together: a different token means one of the two files is from another save.
        if (bin.token !== raw.token) throw new Error('index.json and index.bin are from different saves');
        rows = bin.rows;
      } else if (raw.version !== 1) {
        return;
      }
      let r = 0;
      const files = {};
      for (const [path, f] of Object.entries(raw.files || {})) {
        files[path] = {
          mtime: f.mtime,
          kind: f.kind || 'note',
          noText: !!f.noText,
          quick: !!f.quick,
          // Version 1 kept each vector as base64 in the JSON; version 2 keeps them in order in index.bin.
          chunks: f.chunks.map((c) => ({ heading: c.heading, text: c.text, vec: rows ? rows[r++] : b64ToF32(c.vec) })),
        };
      }
      if (rows && r !== rows.length) throw new Error(`index.bin has ${rows.length} vectors for ${r} chunks`);
      this.index = { version: INDEX_VERSION, embedModel: raw.embedModel, files, imageDescs: raw.imageDescs || {} };
      this.flat = null;
      this.setStatus(this.statusLine());
      if (raw.version === 1) await this.saveIndex(); // convert to the compact format once
    } catch (e) {
      console.error('[vault-chat] failed to load index', e);
      new Notice('Vault chat: could not load the saved index, it will be rebuilt.');
    }
  }

  /**
   * Save the index: chunk text and file info in index.json, vectors in index.bin (int8 by default,
   * a quarter of the size of float32 with practically the same search results). Both carry the
   * same random token so a half-finished save is detected on load.
   */
  saveIndex() {
    if (this.saveTimer) { window.clearTimeout(this.saveTimer); this.saveTimer = null; }
    // One save at a time: two saves writing at once could pair index.json from one with index.bin
    // from the other.
    const run = (this.saveChain || Promise.resolve()).then(() => this.writeIndex());
    this.saveChain = run.catch(() => {});
    return run;
  }

  async writeIndex() {
    // Serialized file by file, pausing every few milliseconds so a large index doesn't freeze
    // Obsidian while it's saved. The list of files is taken first: each file's entry is replaced
    // whole when it changes, so its chunks and vectors stay consistent with each other.
    const entries = Object.entries(this.index.files);
    const parts = [];
    const vecs = [];
    let dims = 0;
    let slice = Date.now();
    for (const [path, f] of entries) {
      const chunks = f.chunks.filter((c) => c.vec && c.vec.length);
      for (const c of chunks) {
        if (!dims) dims = c.vec.length;
        if (c.vec.length !== dims) throw new Error('The index has vectors of different sizes; rebuild it from scratch.');
        vecs.push(c.vec);
      }
      parts.push(`${JSON.stringify(path)}:${JSON.stringify({
        mtime: f.mtime,
        kind: f.kind || 'note',
        noText: f.noText || undefined,
        quick: f.quick || undefined,
        chunks: chunks.map((c) => ({ heading: c.heading, text: c.text })),
      })}`);
      if (Date.now() - slice > 12) { await new Promise((r) => setTimeout(r, 0)); slice = Date.now(); }
    }
    const token = Math.floor(Math.random() * 0xffffffff) >>> 0;
    const quant = this.settings.indexQuantize === 'f32' ? 'f32' : 'int8';
    await this.app.vault.adapter.writeBinary(this.indexBinPath, encodeVectors(vecs, dims, quant, token));
    const head = JSON.stringify({ version: INDEX_VERSION, token, dims, quant, embedModel: this.index.embedModel, imageDescs: this.index.imageDescs || {} });
    await this.app.vault.adapter.write(this.indexPath, `${head.slice(0, -1)},"files":{${parts.join(',')}}}`);
  }

  /* ------------------------------ models ----------------------------- */

  async embed(texts) {
    const ref = this.settings.embedModel;
    if (!this.embedAllowed(ref)) {
      throw new Error(`"${parseRef(ref).model}" runs on a remote server, but remote embedding models are turned off in settings. Choose a local embedding model or allow remote ones.`);
    }
    const { prov, model } = this.resolveRef(ref, 'embedding');
    // A server that stops answering would otherwise hold up indexing forever. Loading a large
    // model can take a while, so the limit is generous, and a timeout is retried once.
    const limit = 120000;
    let vecs;
    for (let attempt = 0; ; attempt++) {
      try {
        vecs = await withTimeout(prov.embed(model, texts), limit, `The embedding model "${model}" didn't answer within ${limit / 60000} minutes.`);
        break;
      } catch (e) {
        if (!e.timeout || attempt >= 1) throw e;
        console.warn('[vault-chat] embedding timed out, trying once more');
      }
    }
    return vecs.map(normalizeVec);
  }

  /** Embedding of a search query (with the model's query prefix already added); recent ones are reused. */
  async embedQuery(text) {
    if (!this.queryVecs) this.queryVecs = new Map();
    const key = `${this.settings.embedModel}\n${text}`;
    const hit = this.queryVecs.get(key);
    if (hit) { this.queryVecs.delete(key); this.queryVecs.set(key, hit); return hit; }
    const [v] = await this.embed([text]);
    this.queryVecs.set(key, v);
    if (this.queryVecs.size > 16) this.queryVecs.delete(this.queryVecs.keys().next().value);
    return v;
  }

  /**
   * Streams a chat completion with the chosen chat model; calls onToken(text) per piece.
   * Returns { content, toolCalls }.
   */
  /**
   * @param {any[]} messages
   * @param {(t: string) => void} onToken
   * @param {AbortSignal} signal
   * @param {any[]} tools
   * @param {{ think?: any, maxTokens?: number }} [opts]
   */
  async chat(messages, onToken, signal, tools, { think, maxTokens } = {}) {
    const { prov, model } = this.resolveRef(this.settings.chatModel, 'chat');
    const t = think === undefined ? await this.thinkSetting(this.settings.chatModel) : ((await this.supportsThinking(this.settings.chatModel)) ? !!think : undefined);
    return prov.chat(model, messages, { onToken, signal, tools, temperature: this.settings.temperature, think: t, maxTokens });
  }

  /* ------------------------------ vision ----------------------------- */

  async supportsThinking(ref) {
    const caps = await this.getModelCaps(ref);
    return !!(caps && caps.includes('thinking'));
  }

  /** true/false for models that can think (the chat toggle), undefined for others (nothing sent). */
  async thinkSetting(ref) {
    return (await this.supportsThinking(ref)) ? !!this.settings.thinking : undefined;
  }

  /** Capabilities of a model ref (e.g. ['completion','tools','vision']), or null if unknown. */
  async getModelCaps(ref) {
    if (!ref) return null;
    const known = (this.availableModels || []).find((m) => m.ref === ref);
    if (known) return known.caps;
    const { pid, model } = parseRef(ref);
    const prov = this.getProvider(pid);
    if (!prov) return null;
    if (prov instanceof OllamaProvider) return prov.caps(model);
    return guessCaps(model);
  }

  async readImageB64(file) {
    const maxMB = Number(this.settings.maxImageMB) || 10;
    if (file.stat && file.stat.size > maxMB * 1e6) throw new Error(`${file.name} is larger than ${maxMB} MB`);
    return bytesToB64(await this.app.vault.readBinary(file));
  }

  /** Ask the vision model about one image. */
  async describeImage(b64, prompt) {
    const ref = this.settings.visionModel;
    if (!ref) throw new Error('No vision model is selected in settings.');
    const model = parseRef(ref).model;
    const unsuitable = () => Object.assign(new Error(
      `"${model}" is an embedding model, so it can't look at images. In settings → Images, choose a vision model ` +
      'that can chat, such as gemma3, qwen2.5vl or llama3.2-vision. (Your embedding model stays as it is: it indexes ' +
      'the descriptions the vision model writes.)'), { fatal: true });
    const caps = await this.getModelCaps(ref);
    if (caps && (!caps.includes('completion') || !caps.includes('vision'))) {
      if (!caps.includes('completion')) throw unsuitable();
      throw Object.assign(new Error(`"${model}" can't see images. Choose a vision model in settings → Images.`), { fatal: true });
    }
    let res;
    try {
      const { prov, model: name } = this.resolveRef(ref, 'vision');
      // Describing an image doesn't need reasoning: keep it fast.
      const think = (await this.supportsThinking(ref)) ? false : undefined;
      res = await prov.chat(name, [{ role: 'user', content: prompt, images: [b64] }], { temperature: 0.1, stream: false, think });
    } catch (e) {
      if (/does not support (chat|generate)/i.test(e.raw || e.message)) throw unsuitable();
      if (/isn't set up|was removed|No vision model/.test(e.message)) throw Object.assign(e, { fatal: true });
      if (e.status === 401 || e.status === 403) throw Object.assign(e, { fatal: true });
      throw new Error(`Vision model failed: ${e.message}`);
    }
    const text = String(res.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    if (!text) throw new Error('Vision model returned an empty description.');
    return text;
  }

  /** Images embedded in a note (![[...]] or ![](...)), as { name, b64, source }. */
  async getNoteImages(file, max) {
    const cache = this.app.metadataCache.getFileCache(file);
    const out = [];
    const seen = new Set();
    for (const e of (cache && cache.embeds) || []) {
      if (out.length >= max) break;
      const link = String(e.link || '').split('#')[0].split('|')[0];
      const target = this.app.metadataCache.getFirstLinkpathDest(link, file.path);
      if (!(target instanceof TFile) || !isImageExt(target.extension) || seen.has(target.path)) continue;
      seen.add(target.path);
      try { out.push({ name: target.path, b64: await this.readImageB64(target), source: 'note' }); } catch (err) { console.warn('[vault-chat]', err.message); }
    }
    return out;
  }

  /** Image file cards on a canvas, as { name, b64, source }. */
  async getCanvasImages(file, max, onlyIds = []) {
    let data;
    try { data = JSON.parse(await this.app.vault.cachedRead(file)); } catch (_) { return []; }
    const out = [];
    const only = new Set(onlyIds || []);
    for (const n of (data.nodes || [])) {
      if (out.length >= max) break;
      if (only.size && !only.has(n.id)) continue; // cards are selected: just their images
      if (n.type !== 'file' || !isImageExt(String(n.file || '').split('.').pop())) continue;
      const f = this.app.vault.getAbstractFileByPath(n.file);
      if (!(f instanceof TFile)) continue;
      try { out.push({ name: f.path, b64: await this.readImageB64(f), source: 'note' }); } catch (_) { /* too large */ }
    }
    return out;
  }

  /** Names of notes that embed or link to this file. */
  linkingNotes(path) {
    const out = [];
    const resolved = this.app.metadataCache.resolvedLinks || {};
    for (const [src, targets] of Object.entries(resolved)) {
      if (targets && targets[path]) out.push(src.replace(/\.md$/, '').split('/').pop());
      if (out.length >= 5) break;
    }
    return out;
  }

  /** Cached description of a vault image, created with the vision model when missing or stale. */
  async getImageDescription(file) {
    const descs = this.index.imageDescs || (this.index.imageDescs = {});
    const cached = descs[file.path];
    if (cached && cached.mtime === file.stat.mtime && cached.text) return cached.text;
    const text = await this.describeImage(await this.readImageB64(file), IMAGE_INDEX_PROMPT);
    descs[file.path] = { mtime: file.stat.mtime, model: this.settings.visionModel, text };
    return text;
  }

  async clearImageDescriptions() {
    this.index.imageDescs = {};
    for (const [path, f] of Object.entries(this.index.files)) if (f.kind === 'image') delete this.index.files[path];
    this.flat = null;
    await this.saveIndex();
    this.setStatus(this.statusLine());
  }

  /* ----------------------------- indexing ---------------------------- */

  async buildIndex({ full = false, quiet = false } = {}) {
    if (!this.isConfigured()) { if (!quiet) this.requireConfigured(); return; }
    if (this.indexing) { if (!quiet) new Notice('Vault chat: indexing already in progress.'); return; }
    this.indexing = true;
    this.stopRequested = false;
    if (this.retryTimer) { window.clearTimeout(this.retryTimer); this.retryTimer = null; }
    let notice = null;
    let reached = false;
    let changed = full;
    try {
      if (this.index.embedModel !== this.settings.embedModel) {
        changed = true;
        full = true; // vectors from a different model are not comparable
      }
      if (full) {
        // Check the model answers before the current index is thrown away.
        await this.embed(['ping']);
        reached = true;
        this.checkStop();
      }
      if (this.index.embedModel !== this.settings.embedModel) {
        // Image descriptions don't depend on the embedding model, so keep them.
        this.index = { version: INDEX_VERSION, embedModel: this.settings.embedModel, files: {}, imageDescs: this.index.imageDescs || {} };
      }
      if (full) this.index.files = {};
      this.reuseVectors = !full;

      const notes = this.app.vault.getMarkdownFiles().filter((f) => !this.isExcluded(f.path));
      const others = this.app.vault.getFiles().filter((f) => {
        const k = fileKind(f);
        return (k === 'canvas' || k === 'pdf' || k === 'image') && this.isIndexable(f);
      });
      const files = [...notes, ...others];
      const present = new Set(files.map((f) => f.path));
      for (const p of Object.keys(this.index.files)) if (!present.has(p)) { delete this.index.files[p]; changed = true; }

      const todo = files.filter((f) => {
        const e = this.index.files[f.path];
        return !e || e.quick || e.mtime !== f.stat.mtime;
      });
      this.flat = null;
      if (!todo.length) {
        // Saving rewrites the whole index: only when something was removed or reset.
        if (changed) await this.saveIndex();
        const s = this.stats();
        this.setStatus(this.statusLine());
        if (!quiet) new Notice('Vault chat: index is up to date.');
        return;
      }

      // Check Ollama is reachable before a long run.
      if (!reached) await this.embed(['ping']);
      reached = true;
      this.retryDelay = 0;

      const n = { note: 0, canvas: 0, pdf: 0, image: 0 };
      for (const f of todo) n[fileKind(f)]++;
      const todoImages = n.image;
      const what = this.countsText({ notes: n.note, canvases: n.canvas, pdfs: n.pdf, images: n.image });
      if (!quiet || todo.length > 20 || todoImages) notice = this.progressNotice(`Vault chat: indexing ${what}…`);
      // A big first run: names and properties first (one short embedding per file), so search
      // works within a minute or two; the contents follow and replace them.
      const fresh = todo.filter((f) => !this.index.files[f.path]);
      if (this.settings.quickFirst !== false && fresh.length >= 30) {
        if (notice) notice.set(`Vault chat: quick index of ${fresh.length} names and properties…`);
        await this.quickIndex(fresh, (done, total) => {
          const msg = `Vault chat: names and properties ${done}/${total}`;
          this.setStatus(msg);
          if (notice) notice.set(msg + '…');
        });
        await this.saveIndex();
        this.flat = null;
        new Notice(`Vault chat: names and properties of ${fresh.length} files are searchable. Now indexing the contents in the background.`, 8000);
      }

      const started = Date.now();
      await this.indexFiles(todo, (done, total, frac) => {
        const secs = (Date.now() - started) / 1000;
        const left = frac > 0.01 && secs > 8 ? Math.round((secs / frac) * (1 - frac)) : null;
        const eta = left == null ? '' : left < 60 ? ', under a minute left' : `, about ${Math.round(left / 60)} min left`;
        const msg = `Vault chat: indexing ${done}/${total} (${Math.floor(frac * 100)}%${eta})`;
        this.setStatus(msg);
        if (notice) notice.set(msg + '…');
      });
      await this.saveIndex();
      const s = this.stats();
      this.setStatus(this.statusLine());
      if (notice) { notice.hide(); notice = null; }
      if (!quiet || todo.length > 20 || todoImages) new Notice(`Vault chat: indexed ${what} (${s.chunks} chunks total).`);
    } catch (e) {
      if (notice) notice.hide();
      if (e.stopped) {
        try { await this.saveIndex(); } catch (_) { /* ignore */ }
        this.setStatus(this.statusLine());
        new Notice('Vault chat: indexing stopped. What was done is kept; "Update index" continues from there.', 8000);
        return;
      }
      if (quiet && !reached) {
        // Startup or background run and the model server isn't answering (often: Ollama isn't
        // running yet). No pop-up: say so in the status bar and try again later.
        this.retryDelay = Math.min(10, (this.retryDelay || 0.5) * 2); // 1, 2, 4, 8, 10 minutes
        console.warn(`[vault-chat] model server not reachable, retrying in ${this.retryDelay} min:`, e.message);
        this.setStatus(`Vault chat: model server not reachable (retrying in ${this.retryDelay} min)`);
        this.statusEl.setAttr('aria-label', e.message);
        this.retryTimer = window.setTimeout(() => { this.retryTimer = null; this.buildIndex({ quiet: true }); }, this.retryDelay * 60000);
        return;
      }
      console.error('[vault-chat] indexing failed', e);
      // Keep what was indexed before the failure; the next run continues from there.
      if (reached) try { await this.saveIndex(); } catch (_) { /* ignore */ }
      this.setStatus('Vault chat: index error');
      new Notice(`Vault chat: indexing failed — ${e.message}\nIs Ollama running and is "${this.settings.embedModel}" pulled?`, 10000);
    } finally {
      this.flat = null;
      this.indexing = false;
      this.stopRequested = false;
    }
  }

  /** Ask a running index build or update to stop at the next step (what's done is kept). */
  stopIndexing() {
    if (!this.indexing) { new Notice('Vault chat: not indexing right now.'); return; }
    this.stopRequested = true;
    this.setStatus('Vault chat: stopping indexing…');
  }

  /** Throws when stopIndexing() was called. */
  checkStop() {
    if (this.stopRequested) throw Object.assign(new Error('Indexing stopped.'), { stopped: true });
  }

  /** A notice that stays while indexing runs, with its progress and a Stop button. */
  progressNotice(text) {
    if (typeof document === 'undefined') {
      const n = new Notice(text, 0);
      return { set: (t) => n.setMessage(t), hide: () => n.hide() };
    }
    const frag = document.createDocumentFragment();
    const msg = document.createElement('div');
    msg.textContent = text;
    const btn = document.createElement('button');
    btn.textContent = 'Stop';
    btn.className = 'vco-notice-stop';
    btn.addEventListener('click', (e) => { e.stopPropagation(); this.stopIndexing(); btn.disabled = true; btn.textContent = 'Stopping…'; });
    frag.append(msg, btn);
    const n = new Notice(frag, 0);
    return { set: (t) => { msg.textContent = t; }, hide: () => n.hide() };
  }

  /* ---------------------------- web search ---------------------------- */

  /**
   * One SearXNG search. Public instances only get what a browser sends: the results page, with
   * browser headers, after loading the start page and its client CSS (the "link token" that marks
   * a visitor as not-a-bot). JSON counts as an API call there (4 an hour) and flags the IP, so it's
   * only tried on your own instance. Errors carry .reason (short, for reports) and .blocked.
   */
  async searxQuery(base, q, { images = false, timeout = 15000, json = false } = {}) {
    const url = `${base}/search?q=${encodeURIComponent(q)}${images ? '&categories=images' : ''}`;
    const fail = (reason, msg, blocked = true) => Object.assign(new Error(msg || `${base}: ${reason}.`), { reason, blocked });
    const get = async (u, headers) => {
      try {
        return await withTimeout(requestUrl({ url: u, headers, throw: false }), timeout, 'timeout');
      } catch (e) {
        if (e.timeout) throw fail('timeout', `${base} didn't answer in time.`);
        throw fail(`network error (${String(e.message || e).slice(0, 60)})`, `${base} couldn't be reached: ${e.message || e}`);
      }
    };
    if (json) {
      const res = await get(url + '&format=json', { 'User-Agent': WEB_UA, Accept: 'application/json', 'Accept-Language': 'en-US,en;q=0.8' });
      let data = null;
      if (res.status === 200) { try { data = res.json; } catch (_) { data = null; } }
      if (data && Array.isArray(data.results)) {
        return images
          ? data.results.map((r) => ({ title: String(r.title || ''), image: String(r.img_src || ''), page: String(r.url || ''), size: r.resolution || '' }))
          : data.results.map((r) => ({ title: String(r.title || ''), url: String(r.url || ''), snippet: String(r.content || '') }));
      }
    }
    await this.searxSession(base, get);
    const res = await get(url, Object.assign(browserHeaders('document'), { Referer: base + '/', 'Sec-Fetch-Site': 'same-origin' }));
    if (res.status === 429) throw fail('rate limited (HTTP 429)', `${base} is limiting automated searches (HTTP 429).`);
    if (res.status === 403) throw fail('refused (HTTP 403)', `${base} refused the search (HTTP 403).`);
    if (res.status >= 400) throw fail(`HTTP ${res.status}`, `${base} returned HTTP ${res.status}.`);
    const html = String(res.text || '');
    const results = parseSearxHtml(html, base, images);
    if (!results.length && !/id="results"|class="[^"]*\bresults\b|no results|keine ergebnisse|aucun résultat/i.test(html)) {
      throw fail(/captcha|challenge|cloudflare|verify you are human|just a moment/i.test(html) ? 'bot check page' : 'no results page', `${base} didn't return a results page (probably a bot check).`);
    }
    return results;
  }

  /**
   * Visit an instance like a browser before searching: the start page, then the client CSS it
   * links to. Instances with link_token treat visitors who skip that as bots. Kept for 9 minutes
   * (tokens live 10).
   */
  async searxSession(base, get) {
    this.searxSessions = this.searxSessions || new Map();
    const at = this.searxSessions.get(base);
    if (at && Date.now() - at < 9 * 60e3) return;
    const home = await get(base + '/', browserHeaders('document'));
    if (home.status === 429) throw Object.assign(new Error(`${base} is limiting this computer (HTTP 429).`), { reason: 'rate limited (HTTP 429)', blocked: true });
    if (home.status >= 400) throw Object.assign(new Error(`${base} returned HTTP ${home.status}.`), { reason: `HTTP ${home.status}`, blocked: true });
    const css = /["'(](\/client[a-z0-9]+\.css)/i.exec(String(home.text || ''));
    if (css) await get(base + css[1], Object.assign(browserHeaders('style'), { Referer: base + '/' }));
    this.searxSessions.set(base, Date.now());
  }

  /**
   * Pick public SearXNG instances: the best-graded ones from searx.space, test-searched from here
   * at the same time; the fastest that really returns results comes first.
   */
  async pickPublicSearx() {
    const res = await withTimeout(requestUrl({ url: SEARX_LIST_URL, headers: { 'User-Agent': WEB_UA }, throw: false }), 20000, 'searx.space didn\'t answer in time.');
    let data = null;
    if (res.status === 200) { try { data = res.json; } catch (_) { data = null; } }
    if (!data) throw new Error(`Couldn't load the list of public SearXNG instances from searx.space (HTTP ${res.status}).`);
    const all = rankSearxInstances(data);
    const candidates = all.slice(0, 12);
    if (!candidates.length) throw new Error(`searx.space lists ${Object.keys(data.instances || {}).length} instances, but none has A+ TLS, A+ CSP and vanilla HTML right now.`);
    // Test them all at once. Once one answers, give the others 3 more seconds, then stop waiting:
    // what answered by then is the ranking (slower ones wouldn't be picked anyway).
    const ok = []; const failed = new Map();
    await new Promise((/** @type {(v?: any) => void} */ resolve) => {
      let pending = candidates.length; let timer = null;
      const finish = () => { if (timer) clearTimeout(timer); resolve(); };
      for (const c of candidates) {
        this.searxQuery(c.url, 'weather', { timeout: 10000 })
          .then(async (r) => {
            if (!r.length) { failed.set(c.url, 'no results'); return; }
            // Time a second search: the visit before the first one isn't repeated later.
            const t = Date.now();
            try { await this.searxQuery(c.url, 'news', { timeout: 10000 }); } catch (_) { /* the first one worked */ }
            ok.push({ url: c.url, ms: Date.now() - t });
            if (!timer) timer = setTimeout(finish, 3000);
          })
          .catch((e) => failed.set(c.url, e.reason || e.message))
          .finally(() => { if (--pending === 0) finish(); });
      }
    });
    ok.sort((a, b) => a.ms - b.ms);
    const counts = {};
    for (const r of failed.values()) counts[r] = (counts[r] || 0) + 1;
    const report = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${n}× ${r}`).join(', ');
    if (!ok.length) {
      this.settings.searxPublic = Object.assign({}, this.settings.searxPublic || {}, { report: `${new Date().toLocaleString()}: ${candidates.length} tested, none worked (${report}).` });
      await this.saveSettings();
      throw new Error(`None of the ${candidates.length} best public SearXNG instances worked from here: ${report}.` +
        (/429|403|bot check/.test(report) ? ' They are limiting automated searches from your IP address; this usually clears within an hour. Meanwhile DuckDuckGo is used.' : ''));
    }
    this.settings.searxPublic = {
      ranked: ok.map((x) => x.url), ms: Object.fromEntries(ok.map((x) => [x.url, x.ms])), at: Date.now(),
      report: `${candidates.length} tested: ${ok.length} worked${report ? `; ${report}` : ''}.`,
    };
    await this.saveSettings();
    return this.settings.searxPublic;
  }

  /** Search with the picked public instance; on failure try the next ones, and re-pick once. */
  async publicSearxSearch(q, opts) {
    let st = this.settings.searxPublic;
    let fresh = false;
    if (!st || !Array.isArray(st.ranked) || !st.ranked.length || Date.now() - (st.at || 0) > 24 * 3600e3) { st = await this.pickPublicSearx(); fresh = true; }
    let lastErr = null;
    for (let round = 0; round < 2; round++) {
      for (const base of st.ranked.slice(0, 4)) {
        try {
          const results = await this.searxQuery(base, q, opts);
          if (base !== st.ranked[0]) {
            // Keep using the one that works.
            st.ranked = [base, ...st.ranked.filter((u) => u !== base)];
            await this.saveSettings();
          }
          return { results, via: base };
        } catch (e) { lastErr = e; }
      }
      if (fresh) break;
      st = await this.pickPublicSearx(); fresh = true;
    }
    throw lastErr || new Error('No public SearXNG instance answered.');
  }

  /**
   * Embed items ({ text }) in batches, `parallel` requests at a time. onBatch(batch, vecs) runs
   * after each batch. Stops at the first error and throws it.
   */
  async embedInParallel(items, onBatch) {
    const parallel = Math.max(1, Math.min(8, Number(this.settings.embedParallel) || 2));
    const batches = [];
    for (let i = 0; i < items.length; i += EMBED_BATCH) batches.push(items.slice(i, i + EMBED_BATCH));
    let next = 0; let failed = null;
    const worker = async () => {
      while (!failed && next < batches.length) {
        if (this.stopRequested) { try { this.checkStop(); } catch (e) { failed = failed || e; } return; }
        const batch = batches[next++];
        let vecs;
        try { vecs = await this.embed(batch.map((x) => x.text)); } catch (e) { failed = failed || e; return; }
        if (!vecs || vecs.length !== batch.length) { failed = failed || new Error(`The embedding model returned ${vecs ? vecs.length : 0} vectors for ${batch.length} texts.`); return; }
        try { await onBatch(batch, vecs); } catch (e) { failed = failed || e; return; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(parallel, batches.length) }, worker));
    if (failed) throw failed;
  }

  /** First pass for a big run: one chunk per file with its name and, for notes, its properties. */
  async quickIndex(files, onProgress) {
    const { doc } = embedPrefixes(this.settings.embedModel);
    const items = [];
    for (const file of files) {
      const kind = fileKind(file);
      let chunk = null;
      if (kind === 'note') { try { chunk = propertiesChunk(await this.app.vault.cachedRead(file)); } catch (_) { /* name only */ } }
      if (!chunk) chunk = { heading: '', text: NAME_ONLY };
      const title = kind === 'note' ? file.basename : file.path;
      items.push({ file, kind, chunk, text: embedTextFor(doc, kind, title, chunk) });
    }
    let done = 0;
    await this.embedInParallel(items, (batch, vecs) => {
      batch.forEach((x, i) => {
        // Don't overwrite a file that got fully indexed meanwhile.
        if (this.index.files[x.file.path] && !this.index.files[x.file.path].quick) return;
        this.index.files[x.file.path] = { mtime: x.file.stat.mtime, kind: x.kind, quick: true, chunks: [Object.assign({ vec: vecs[i] }, x.chunk)] };
      });
      done += batch.length;
      this.touchFlat();
      onProgress(done, items.length);
    });
  }

  async indexFiles(files, onProgress) {
    const { doc } = embedPrefixes(this.settings.embedModel);
    const size = Math.max(200, Number(this.settings.chunkSize));
    const overlap = Math.max(0, Math.min(Number(this.settings.chunkOverlap), size / 2));
    const parallel = Math.max(1, Math.min(8, Number(this.settings.embedParallel) || 2));
    const reuse = this.reuseVectors !== false;
    this.reuseVectors = true;
    let done = 0;
    // Progress by size, so one huge note moves the bar as its chunks are embedded.
    const weight = (f) => (fileKind(f) === 'image' ? 50000 : Math.max(500, (f.stat && f.stat.size) || 0));
    const totalW = files.reduce((n, f) => n + weight(f), 0) || 1;
    let doneW = 0;
    const progress = () => onProgress(done, files.length, Math.min(1, doneW / totalW));
    const skip = (f) => { done++; doneW += weight(f); };
    let lastSave = Date.now();
    let saving = null;
    // Saving writes the whole index, so do it by time rather than after every few files.
    const maybeSave = async (force) => {
      if (saving) return saving;
      if (!force && Date.now() - lastSave < 60000) return;
      lastSave = Date.now();
      saving = this.saveIndex().finally(() => { saving = null; });
      return saving;
    };
    const store = (job) => {
      // Deleted (or excluded) while its chunks were being embedded.
      if (!this.app.vault.getAbstractFileByPath(job.file.path)) { done++; doneW += (job.w || 0) - (job.credited || 0); return; }
      this.index.files[job.file.path] = {
        mtime: job.file.stat.mtime, kind: job.kind, noText: job.noText || undefined,
        chunks: job.chunks.map((c, i) => ({ heading: c.heading, text: c.text, vec: job.vecs[i] })),
      };
      done++;
      doneW += (job.w || 0) - (job.credited || 0);
      this.touchFlat();
    };

    // Text files go through in windows: read and chunk a window, embed what's new in parallel
    // batches, store, repeat. Chunks whose text didn't change keep their vectors.
    const textFiles = files.filter((f) => fileKind(f) !== 'image');
    const imageFiles = files.filter((f) => fileKind(f) === 'image');
    const WINDOW = EMBED_BATCH * parallel * 8;
    let reused = 0; let embedded = 0;
    for (let at = 0; at < textFiles.length;) {
      this.checkStop();
      const jobs = []; const queue = [];
      while (at < textFiles.length && queue.length < WINDOW) {
        const file = textFiles[at++];
        const kind = fileKind(file);
        let content;
        try {
          content = await this.readAsText(file);
        } catch (e) {
          console.warn(`[vault-chat] could not read ${file.path}:`, e.message);
          // Remember the failure so a broken file isn't re-read on every run.
          this.index.files[file.path] = { mtime: file.stat.mtime, kind, noText: kind === 'pdf' || undefined, chunks: [] };
          skip(file);
          continue;
        }
        if (kind === 'pdf' && !content) {
          // Scanned PDF (only images inside): nothing to index.
          this.index.files[file.path] = { mtime: file.stat.mtime, kind, noText: true, chunks: [] };
          skip(file);
          continue;
        }
        let chunks = chunkMarkdown(content, size, overlap);
        // Properties are their own chunk, so they're searchable (and match the quick first pass).
        const props = kind === 'note' ? propertiesChunk(content) : null;
        if (props) chunks.unshift(props);
        if (!chunks.length) chunks = [{ heading: '', text: kind === 'canvas' ? '(empty canvas)' : '(empty note)' }];
        const title = kind === 'note' ? file.basename : file.path;
        const embedText = (c) => embedTextFor(doc, kind, title, c);
        const texts = chunks.map(embedText);
        // Vectors already made for this file, by the exact text they were made from.
        const known = new Map();
        // Quick-pass entries were just made with this model, so they're reused even on a full rebuild.
        const prev = this.index.files[file.path] && (reuse || this.index.files[file.path].quick) ? this.index.files[file.path] : null;
        if (prev && prev.chunks) for (const c of prev.chunks) if (c.vec) known.set(embedText(c), c);
        const job = { file, kind, chunks, vecs: new Array(chunks.length), left: 0, w: weight(file), credited: 0 };
        texts.forEach((t, i) => {
          const k = known.get(t);
          if (k) { job.vecs[i] = k.vec; reused++; } else { job.left++; queue.push({ job, i, text: t }); }
        });
        job.credited = job.w * (1 - job.left / chunks.length); doneW += job.credited;
        if (job.left) jobs.push(job); else store(job);
      }
      progress();

      try {
        await this.embedInParallel(queue, async (batch, vecs) => {
          batch.forEach((x, i) => {
            x.job.vecs[x.i] = vecs[i];
            const c = x.job.w / x.job.chunks.length; x.job.credited += c; doneW += c;
            if (--x.job.left === 0) store(x.job);
          });
          embedded += batch.length;
          progress();
          await maybeSave(false);
        });
      } finally {
        if (saving) await saving;
      }
    }
    if (reused) console.log(`[vault-chat] indexing: ${embedded} chunks embedded, ${reused} unchanged chunks reused`);

    let pending = []; // images: { file, chunks, texts }
    let pendingCount = 0;
    const flush = async () => {
      if (!pending.length) return;
      const vecs = await this.embed(pending.map((p) => p.texts[0]));
      pending.forEach((p, i) => store({ file: p.file, kind: 'image', chunks: p.chunks, vecs: [vecs[i]], w: weight(p.file) }));
      pending = [];
      pendingCount = 0;
      progress();
    };

    // Images are slow (one vision call each), so flush and save in small steps.
    let failuresInARow = 0;
    let lastError = '';
    let sinceImageSave = 0;
    for (const file of imageFiles) {
      if (!this.imagesEnabled()) break; // turned off mid-run
      if (this.stopRequested) { await flush(); this.checkStop(); }
      let desc;
      try {
        desc = await this.getImageDescription(file);
        failuresInARow = 0;
      } catch (e) {
        console.warn(`[vault-chat] could not describe ${file.path}:`, e.message);
        lastError = e.message;
        skip(file);
        progress();
        if (e.fatal) {
          new Notice(`Vault chat: image indexing stopped.\n${e.message}`, 15000);
          break;
        }
        if (++failuresInARow >= 3) {
          new Notice(`Vault chat: stopped describing images after 3 failures in a row.\n${lastError}`, 10000);
          break;
        }
        continue;
      }
      const used = this.linkingNotes(file.path);
      const chunk = { heading: 'Image description', text: desc };
      const text = `${doc}Image: ${file.path}${used.length ? `\nEmbedded in: ${used.join(', ')}` : ''}\n\n${desc}`;
      pending.push({ file, chunks: [chunk], texts: [text], kind: 'image' });
      pendingCount++;
      if (pendingCount >= 5) await flush();
      if (++sinceImageSave >= 10) { sinceImageSave = 0; await this.saveIndex(); }
    }
    await flush();
  }

  registerVaultEvents() {
    const queue = (path) => {
      if (!this.settings.autoIndex || !this.isConfigured()) return;
      this.pendingPaths.add(path);
      if (this.pendingTimer) window.clearTimeout(this.pendingTimer);
      this.pendingTimer = window.setTimeout(() => this.processPending(), 4000);
    };
    this.registerEvent(this.app.vault.on('modify', (f) => { if (this.isIndexable(f)) queue(f.path); }));
    this.registerEvent(this.app.vault.on('create', (f) => { if (this.isIndexable(f)) queue(f.path); }));
    this.registerEvent(this.app.vault.on('delete', (f) => {
      const descs = this.index.imageDescs || {};
      if (descs[f.path]) delete descs[f.path];
      if (this.index.files[f.path]) { delete this.index.files[f.path]; this.flat = null; this.saveIndexSoon(); queue(null); }
    }));
    this.registerEvent(this.app.vault.on('rename', (f, oldPath) => {
      const descs = this.index.imageDescs || {};
      if (descs[oldPath]) { descs[f.path] = descs[oldPath]; delete descs[oldPath]; }
      if (this.index.files[oldPath]) {
        // Moved into an excluded folder: it leaves the index.
        if (this.isIndexable(f)) this.index.files[f.path] = this.index.files[oldPath];
        delete this.index.files[oldPath];
        this.flat = null;
        this.saveIndexSoon();
      }
      if (this.isIndexable(f)) queue(f.path);
    }));
  }

  async processPending() {
    this.pendingTimer = null;
    if (!this.isConfigured()) { this.pendingPaths.clear(); return; }
    if (this.indexing) { this.pendingTimer = window.setTimeout(() => this.processPending(), 4000); return; }
    const paths = [...this.pendingPaths].filter(Boolean);
    this.pendingPaths.clear();
    const files = paths
      .map((p) => this.app.vault.getAbstractFileByPath(p))
      .filter((f) => this.isIndexable(f));
    this.indexing = true;
    this.stopRequested = false;
    try {
      if (files.length) await this.indexFiles(files, () => {});
      this.pendingRetry = 0;
      this.saveIndexSoon();
      this.setStatus(this.statusLine());
    } catch (e) {
      this.saveIndexSoon();
      // Not forgotten: these files are tried again with the next change, or after a while.
      for (const f of files) this.pendingPaths.add(f.path);
      if (e.stopped) { this.setStatus(this.statusLine()); return; }
      console.warn('[vault-chat] background update failed', e);
      this.pendingRetry = Math.min(10, (this.pendingRetry || 0.5) * 2); // 1, 2, 4, 8, 10 minutes
      this.setStatus(`Vault chat: update failed, model server not reachable? (retrying in ${this.pendingRetry} min)`);
      if (this.pendingTimer) window.clearTimeout(this.pendingTimer); // an edit meanwhile
      this.pendingTimer = window.setTimeout(() => this.processPending(), this.pendingRetry * 60000);
    } finally {
      this.flat = null;
      this.indexing = false;
      this.stopRequested = false;
    }
  }

  /* ------------------------------ search ----------------------------- */

  /**
   * The searchable view of the index, rebuilt after the index changes: one entry per chunk, the
   * vectors in the same order, and a keyword index built the first time it's needed.
   */
  /**
   * The index changed, but a slightly old search view is fine for a few seconds: while indexing
   * stores file after file, searches would otherwise rebuild it each time.
   */
  touchFlat() {
    if (this.flat) this.flatStale = true;
  }

  getFlat() {
    if (this.flat && this.flatStale && !(this.indexing && Date.now() - (this.flatBuilt || 0) < 5000)) this.flat = null;
    if (!this.flat) {
      this.flatStale = false;
      this.flatBuilt = Date.now();
      const flat = [];
      for (const [path, f] of Object.entries(this.index.files)) {
        if (this.isExcluded(path)) continue; // excluded since it was indexed
        // Files from the quick first pass: say that the contents aren't indexed yet.
        const hint = f.quick ? '\n(Only the name and properties are indexed so far. Use read_note for the contents.)' : '';
        f.chunks.forEach((c, idx) => flat.push({ path, idx, kind: f.kind || 'note', heading: c.heading, text: (c.text === NAME_ONLY ? '' : c.text) + hint, vec: c.vec, chunk: c }));
      }
      this.flat = flat;
      this.flatVecs = flat.map((c) => c.vec);
    }
    return this.flat;
  }

  /**
   * The keyword index, in step with the current chunks, or null while a large build is still
   * running in the background (search is semantic-only until then). The index is keyed by chunk
   * objects, which survive index changes, so after an edit only new chunks are tokenized.
   */
  async keywordIndex() {
    const flat = this.getFlat();
    if (!this.kw) this.kw = new Bm25Index();
    if (this.kwFor === flat) return this.kw;
    const kw = this.kw;
    const keys = flat.map((f) => f.chunk);
    let missing = 0;
    for (const k of keys) if (!kw.has(k)) missing++;
    if (missing <= 2000) {
      // Small change: update right away (tens of milliseconds).
      await kw.sync(keys, (c) => this.keywordText(c, flat));
      this.kwFor = flat;
      return kw;
    }
    this.buildKeywordIndexInBackground();
    return null;
  }

  /** Text a chunk is keyword-indexed as: file name, heading, text. */
  keywordText(chunk, flat) {
    if (!this.kwPaths || this.kwPathsFor !== flat) {
      this.kwPaths = new Map(flat.map((f) => [f.chunk, f.path]));
      this.kwPathsFor = flat;
    }
    const path = this.kwPaths.get(chunk) || '';
    const name = path.split('/').pop().replace(/\.[^.]+$/, '');
    return `${name}\n${chunk.heading || ''}\n${chunk.text === NAME_ONLY ? '' : chunk.text}`;
  }

  /** Build the keyword index in slices, yielding to Obsidian between them; resumes where it stopped if the index changes meanwhile. */
  buildKeywordIndexInBackground() {
    if (this.kwBuild || this.settings.keywordSearch === false) return this.kwBuild;
    this.kwBuild = (async () => {
      await Promise.resolve();
      this.refreshIdleStatus();
      const started = Date.now();
      if (!this.kw) this.kw = new Bm25Index();
      for (;;) {
        const target = this.getFlat();
        const ok = await this.kw.sync(target.map((f) => f.chunk), (c) => this.keywordText(c, target), {
          yieldFn: () => new Promise((r) => window.setTimeout(r, 0)),
          isStale: () => this.flat !== target,
        });
        if (ok && this.flat === target) { this.kwFor = target; break; }
      }
      console.log(`[vault-chat] keyword index ready: ${this.kw.n} chunks in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    })().catch((e) => console.warn('[vault-chat] keyword index failed', e)).finally(() => { this.kwBuild = null; this.refreshIdleStatus(); });
    return this.kwBuild;
  }

  /** What filters look at for one file: kind, modified time, tags and properties from Obsidian's cache. */
  fileInfo(path, kind) {
    const file = this.app.vault.getAbstractFileByPath(path);
    const cache = file instanceof TFile ? this.app.metadataCache.getFileCache(file) : null;
    const fm = (cache && cache.frontmatter) || {};
    const tags = new Set();
    for (const t of (cache && cache.tags) || []) tags.add(String(t.tag).replace(/^#/, '').toLowerCase());
    const fmTags = fm.tags || fm.tag;
    for (const t of Array.isArray(fmTags) ? fmTags : fmTags ? String(fmTags).split(/[,\s]+/) : []) if (t) tags.add(String(t).replace(/^#/, '').toLowerCase());
    return { path, kind, mtime: file instanceof TFile ? file.stat.mtime : 0, tags: [...tags], frontmatter: fm };
  }

  /** 1 for chunks whose file passes the filters, 0 for the rest; null when there are no filters. */
  filterMask(flat, filters) {
    const f = normalizeFilters(filters);
    if (!f) return null;
    const mask = new Uint8Array(flat.length);
    const byPath = new Map();
    flat.forEach((c, i) => {
      let ok = byPath.get(c.path);
      if (ok === undefined) { ok = matchesFilters(this.fileInfo(c.path, c.kind), f); byPath.set(c.path, ok); }
      mask[i] = ok ? 1 : 0;
    });
    return mask;
  }

  /**
   * Find the chunks that best answer `query`: semantic (embedding) matches and keyword (BM25)
   * matches, combined by rank, with notes linked to the best matches lifted a little, and
   * optionally reordered by a reranking model.
   * relevance 'strict' / 'balanced': keep only matches that stand out for this query (semantic:
   * z-score against all chunks and closeness to the best match; keyword: close to the best keyword
   * match); 'off': plain top-k. perNote: at most this many chunks from one file. filters: see
   * normalizeFilters (folder, tag, after, before, property, kind).
   * The result has a `.meta` with the semantic score statistics and each file's best score, used
   * to judge whether the open window is related.
   */
  /**
   * @param {string} query
   * @param {number} k
   * @param {{ relevance?: string, perNote?: number, filters?: any, onStatus?: (text: string) => void }} [opts]
   */
  async search(query, k, { relevance = 'off', perNote = 0, filters = null, onStatus } = {}) {
    const empty = Object.assign([], { meta: { n: 0, bestByPath: new Map(), z: () => 0, best: 0 } });
    const s = this.settings;
    // Vectors of another embedding model can't be compared with this query.
    if (!this.getFlat().length || this.index.embedModel !== s.embedModel) return empty;
    if (filters) { const m = this.filterMask(this.getFlat(), filters); if (m && !m.some((x) => x)) return empty; }
    const { query: qp } = embedPrefixes(s.embedModel);
    const qv = await this.embedQuery(qp + query);
    const kwWeight = s.keywordSearch === false ? 0 : Math.max(0, Math.min(2, Number(s.keywordWeight ?? 1)));
    let kwIndex = kwWeight > 0 ? await this.keywordIndex() : null;
    // The index may have changed while waiting for the embedding: take the chunks only now, and
    // score everything against this one list without waiting in between.
    const flat = this.getFlat();
    if (kwIndex && this.kwFor !== flat) kwIndex = null;
    if (!flat.length) return empty;
    const mask = this.filterMask(flat, filters);
    const vec = scoreVectors(qv, this.flatVecs, mask);
    const kw = kwIndex ? kwIndex.score(query, mask) : null;
    const rerankOn = !!s.rerankModel;
    const pool = Math.max(k * (perNote > 0 ? 4 : 2), rerankOn ? Number(s.rerankCandidates) || 30 : 0, 20);
    const { ids, stats } = fuseRankings({
      vec, kw, relevance, kwWeight, limit: pool,
      pathOf: (i) => flat[i].path,
      linkGraph: this.app.metadataCache.resolvedLinks,
      linkBoost: Math.max(0, Number(s.linkBoost ?? 0)),
    });
    let list = ids;
    if (perNote > 0) {
      const count = new Map();
      list = list.filter((i) => { const c = (count.get(flat[i].path) || 0) + 1; count.set(flat[i].path, c); return c <= perNote; });
    }
    if (rerankOn && list.length > 1) {
      if (onStatus) onStatus('Reranking the matches…');
      list = await this.rerank(query, list.map((i) => flat[i]), list);
    }
    const bestByPath = new Map();
    flat.forEach((c, i) => { const v = vec[i]; if (Number.isFinite(v) && !(bestByPath.get(c.path) >= v)) bestByPath.set(c.path, v); });
    const hits = /** @type {any} */ (list.slice(0, k).map((i) => Object.assign({ score: vec[i], keywordScore: kw ? kw[i] : 0 }, flat[i])));
    hits.meta = { n: stats.n, median: stats.median, spread: stats.spread, best: stats.best, bestByPath, z: stats.z };
    return hits;
  }

  /**
   * Reorder candidates with the reranking model. OpenAI-compatible servers with a /rerank endpoint
   * use it; other models (e.g. on Ollama, which has no rerank API) are asked once to order the
   * passages. On any failure the order is kept as it was.
   */
  async rerank(query, chunks, ids) {
    const ref = this.settings.rerankModel;
    try {
      const { prov, model } = this.resolveRef(ref, 'reranking');
      const docs = chunks.map((c) => `${c.path}${c.heading ? ' > ' + c.heading : ''}\n${c.text}`.slice(0, 1500));
      let order = null;
      // Dedicated reranking models answer on /rerank; chat models on the same server don't.
      if (prov instanceof OpenAIProvider) {
        try {
          const scores = await prov.rerank(model, query, docs);
          order = scores.map((sc, i) => [sc, i]).sort((a, b) => b[0] - a[0]).map((x) => x[1]);
        } catch (e) {
          if (!/no rerank endpoint/.test(e.message)) throw e;
        }
      }
      if (!order) {
        const list = docs.map((d, i) => `[${i}] ${d.slice(0, 600).replace(/\s+/g, ' ')}`).join('\n\n');
        const think = (await this.supportsThinking(ref)) ? false : undefined;
        const res = await prov.chat(model, [
          { role: 'system', content: 'You rank passages by how well they answer a search query. Reply with only a JSON array of passage numbers, most relevant first, leaving out irrelevant ones.' },
          { role: 'user', content: `Query: ${query}\n\nPassages:\n${list}` },
        ], { temperature: 0, stream: false, think });
        const m = /\[[\d,\s]*\]/.exec(String(res.content || '').replace(/<think>[\s\S]*?<\/think>/g, ''));
        const picked = m ? JSON.parse(m[0]).filter((i) => Number.isInteger(i) && i >= 0 && i < docs.length) : [];
        if (!picked.length) return ids;
        // Passages the model left out keep their order, after the ones it picked.
        order = [...new Set([...picked, ...docs.map((_, i) => i)])];
      }
      return order.map((i) => ids[i]);
    } catch (e) {
      console.warn('[vault-chat] reranking failed, keeping the original order:', e.message);
      return ids;
    }
  }
}
