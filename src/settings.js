import { Notice, PluginSettingTab, Setting } from 'obsidian';
import { canvasId } from './canvas.js';
import { parseNumber } from './helpers.js';
import { DEFAULT_SETTINGS, DEFAULT_SYSTEM_PROMPT, VIEW_TYPE } from './constants.js';
import { OllamaSetupModal, SETUP_CHAT_MODEL, SETUP_EMBED_MODEL, canOfferOllamaSetup } from './installer.js';
import { ToolListModal } from './modals.js';
import { OPENAI_PRESETS, normalizeUrl, parseRef } from './providers.js';
import { toolReference } from './tool-args.js';
import { VaultTools } from './vault-tools.js';

/* ---------------------------- settings tab ---------------------------- */

export function textSetting(containerEl, p, name, desc, key, opts = {}) {
  return new Setting(containerEl).setName(name).setDesc(desc).addText((t) => {
    t.setValue(String(p.settings[key])).onChange(async (v) => {
      p.settings[key] = opts.number ? parseNumber(v, DEFAULT_SETTINGS[key], opts.min) : v.trim();
      await p.saveSettings();
    });
    if (opts.number) t.inputEl.type = 'number';
  });
}

export class VaultChatSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.refreshing = false;
    this.loadedOnce = false;
    this.shown = false;
    this.openSections = new Set(['Model providers', 'Models']);
  }

  hide() {
    this.shown = false;
    // Load models again next time the settings tab is opened.
    this.loadedOnce = false;
  }

  /** Reload every provider's model list, then re-check setup. */
  async refreshAll({ silent = false } = {}) {
    const p = this.plugin;
    if (this.refreshing) { this.refreshAgain = true; return; }
    this.refreshing = true;
    if (!silent) this.display();
    try {
      await p.refreshModels();
      await this.validateSetup();
    } finally {
      this.refreshing = false;
      this.loadedOnce = true;
      this.display();
      if (this.refreshAgain) { this.refreshAgain = false; this.refreshAll({ silent: true }); }
    }
  }

  /** Setup is complete when the chosen chat and embedding models are available. */
  async validateSetup() {
    const p = this.plugin;
    const s = p.settings;
    const available = (ref, test) => {
      if (!ref) return false;
      const { pid } = parseRef(ref);
      const prov = p.getProvider(pid);
      if (!prov || !prov.usable) return false;
      const st = (p.providerStatus || {})[pid];
      // If the provider couldn't be reached right now, don't throw away a working setup.
      if (st && !st.ok && !st.skipped) return s.setupComplete;
      const m = (p.availableModels || []).find((x) => x.ref === ref);
      return !!(m && test(m));
    };
    const ok = available(s.chatModel, this.filters.chat) &&
      available(s.embedModel, (m) => this.filters.embed(m));
    const wasConfigured = p.isConfigured();
    if (s.setupComplete !== ok) { s.setupComplete = ok; await p.saveSettings(); }
    if (ok && !wasConfigured) {
      new Notice('Vault chat is set up.' + (s.autoIndex ? ' Indexing your vault…' : ''));
      p.setStatus(p.statusLine());
      if (s.autoIndex) p.buildIndex({ full: false });
    }
    if (!ok && wasConfigured) p.setStatus('Vault chat: setup needed');
    p.refreshViews();
  }

  get filters() {
    const p = this.plugin;
    return {
      chat: (m) => m.caps.includes('completion'),
      embed: (m) => m.caps.includes('embedding') && (p.settings.allowCloudEmbeddings || !m.cloud),
      // Must be able to chat AND see. Multimodal *embedding* models also report "vision" but can't chat.
      vision: (m) => m.caps.includes('vision') && m.caps.includes('completion'),
      // Dedicated rerankers (bge-reranker, jina-reranker …) or any chat model (asked to order the passages).
      rerank: (m) => /rerank/i.test(m.name) || m.caps.includes('completion'),
    };
  }

  /**
   * @param {HTMLElement} containerEl
   * @param {{ name: string, desc: any, key: string, filter: (m: any) => boolean, empty: string, optional?: boolean, after?: (s: any) => void }} opts
   */
  modelDropdown(containerEl, { name, desc, key, filter, empty, optional = false, after }) {
    const p = this.plugin;
    const models = p.availableModels;
    const setting = new Setting(containerEl).setName(name);
    if (!models) {
      setting.setDesc(this.refreshing ? 'Loading models…' : 'Set up a provider above to choose a model.');
      setting.addDropdown((d) => { d.addOption('', p.settings[key] ? p.modelLabel(p.settings[key]) : '—'); d.setDisabled(true); });
      return setting;
    }
    const usable = models.filter(filter);
    const current = p.settings[key];
    const gb = (n) => (n ? ` · ${(n / 1e9).toFixed(1)} GB` : '');
    const multi = new Set(models.map((m) => m.pid)).size > 1;
    setting.addDropdown((d) => {
      d.addOption('', optional ? 'None' : (usable.length ? 'Select a model…' : 'No suitable models available'));
      for (const m of usable) {
        const tools = key === 'chatModel' && m.caps.includes('tools') ? ' · tools' : '';
        const vision = key === 'chatModel' && m.caps.includes('vision') ? ' · images' : '';
        const label = m.label && m.label !== m.name ? `${m.label} (${m.name})` : m.name;
        d.addOption(m.ref, `${multi ? m.provider + ': ' : ''}${label}${tools}${vision}${gb(m.size)}${m.cloud ? ' · 🌐 remote' : ''}`);
      }
      const known = current && models.find((m) => m.ref === current);
      if (current && !usable.some((m) => m.ref === current)) {
        d.addOption(current, `${parseRef(current).model} (${known ? 'not suitable' : 'not available'})`);
      }
      d.setValue(current || '');
      d.onChange(async (v) => {
        const prevEmbed = p.index.embedModel;
        p.settings[key] = v;
        await p.saveSettings();
        if (key === 'embedModel' && v && prevEmbed && prevEmbed !== v && p.stats().files) {
          new Notice('Embedding model changed: the vault will be re-indexed.');
          if (p.isConfigured() && p.settings.autoIndex) p.buildIndex({ full: true });
        }
        await this.validateSetup();
        if (after) await after(v);
        this.display();
      });
    });
    let d = desc;
    const missing = current && !usable.some((m) => m.ref === current);
    if (!usable.length && !current) d = optional ? `${desc} ${empty}` : empty;
    else if (missing) {
      const { pid, model } = parseRef(current);
      const prov = p.getProvider(pid);
      const known = models.find((m) => m.ref === current);
      if (!prov) d = `"${model}" belonged to a provider that was removed. Pick another model.`;
      else if (!prov.usable) d = `"${model}" is from ${prov.name}, which has no URL now. Enter it or pick another model.`;
      else if (known && key === 'embedModel' && known.cloud && !p.settings.allowCloudEmbeddings) d = `"${model}" runs on a remote server, and remote embedding models are turned off below.`;
      else if (known && key === 'visionModel') d = `"${model}" can't be used here: it can't chat about images (embedding models can't). Pick a vision model.`;
      else if (known) d = `"${model}" isn't suitable for this. Pick another model.`;
      else if ((p.providerStatus || {})[pid] && !p.providerStatus[pid].ok) d = `Couldn't reach ${prov.name} to check "${model}". See the provider status above.`;
      else d = `"${model}" is not available from ${prov.name}. Pick another or install it.`;
    } else if (!current && !optional) d = `Required. ${desc}`;
    else if (current && p.isCloudRef(current)) d = `${desc} 🌐 ${p.isOllamaCloudRef(current) ? 'Ollama cloud model (runs on ollama.com)' : 'Remote server'}: ${key === 'embedModel' ? 'your notes are sent to it when indexing.' : 'the text and images it needs are sent to it.'}`;
    setting.setDesc(d);
    if (missing || (!current && !optional)) setting.settingEl.addClass('vco-setting-missing');
    return setting;
  }

  statusDesc(setting, pid, idle) {
    const st = (this.plugin.providerStatus || {})[pid];
    if (this.refreshing) { setting.setDesc('Loading models…'); return; }
    if (!st || st.skipped) { setting.setDesc(idle); return; }
    if (st.ok) {
      setting.setDesc(`Connected — ${st.count} model${st.count === 1 ? '' : 's'}.${st.warning ? ` (Model list failed, using the names you typed: ${st.warning})` : ''}`);
      setting.descEl.addClass('vco-ok');
    } else {
      setting.setDesc(st.error);
      setting.descEl.addClass('vco-error');
    }
  }

  /** Text/password field that saves on input and reloads models when you leave the field. */
  field(setting, { value, placeholder, password = false, onSave }) {
    setting.addText((t) => {
      t.setPlaceholder(placeholder || '').setValue(value || '').onChange(async (v) => { await onSave(v.trim()); });
      if (password) { t.inputEl.type = 'password'; t.inputEl.autocomplete = 'off'; }
      t.inputEl.addEventListener('change', () => this.refreshAll());
      t.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') t.inputEl.blur(); });
    });
    return setting;
  }

  renderProvidersSection(containerEl) {
    const p = this.plugin;
    const s = p.settings;
    containerEl.createEl('h3', { text: 'Model providers' });
    if (!p.isConfigured()) {
      const banner = containerEl.createDiv({ cls: 'vco-setup-banner' });
      banner.createEl('strong', { text: 'Setup required. ' });
      banner.appendText('Make sure Ollama (or another model server) is running, then choose a chat model and an embedding model below. Nothing is indexed or sent anywhere until this is done.');
    }
    if (!this.loadedOnce && !this.refreshing && p.providers().some((x) => x.usable)) {
      window.setTimeout(() => this.refreshAll({ silent: true }), 0);
    }

    // ---- Ollama ----
    const ol = new Setting(containerEl).setName('Ollama URL');
    this.field(ol, { value: s.ollamaUrl, placeholder: 'http://127.0.0.1:11434', onSave: async (v) => { s.ollamaUrl = normalizeUrl(v); await p.saveSettings(); } });
    this.statusDesc(ol, 'ollama', 'Local models. E.g. http://127.0.0.1:11434 for this computer or http://192.168.1.10:11434 for another machine. Leave empty if you don\'t use Ollama.');
    if (!this.refreshing && canOfferOllamaSetup(p)) {
      new Setting(containerEl).setName('No Ollama on this computer?')
        .setDesc(`Install Ollama with ${SETUP_CHAT_MODEL} and ${SETUP_EMBED_MODEL}, set everything up and test it, in one go. About 5 GB.`)
        .addButton((b) => b.setButtonText('Install Ollama…').setCta().onClick(() => new OllamaSetupModal(this.app, p).open()));
    }

    // ---- OpenAI-compatible endpoints ----
    containerEl.createEl('h4', { text: 'Other model servers' });
    containerEl.createDiv({ cls: 'setting-item-description vco-section-note', text: 'Optional. Any server with an OpenAI-compatible API, such as LM Studio, llama.cpp, OpenVINO Model Server (for Intel NPUs/GPUs), vLLM or Jan, on this computer or another one. An API key is only needed if your server asks for one.' });
    s.openaiEndpoints.forEach((ep, i) => {
      const box = containerEl.createDiv({ cls: 'vco-endpoint' });
      const prov = p.getProvider(ep.id);
      const head = new Setting(box).setName(ep.name || 'Provider');
      head.addText((t) => t.setPlaceholder('Name').setValue(ep.name || '').onChange(async (v) => { ep.name = v.trim(); await p.saveSettings(); }));
      head.addExtraButton((b) => b.setIcon('trash').setTooltip('Remove').onClick(async () => {
        p.forgetEndpointKey(ep);
        s.openaiEndpoints.splice(i, 1);
        await p.saveSettings();
        await this.refreshAll();
      }));
      const local = prov && prov.local;
      head.setDesc(local ? 'On this computer or your local network.' : '🌐 Remote server: what the model needs is sent over the internet.');
      this.field(new Setting(box).setName('Base URL'), {
        value: ep.baseUrl, placeholder: 'https://…/v1',
        onSave: async (v) => { ep.baseUrl = normalizeUrl(v); await p.saveSettings(); },
      });
      const key = new Setting(box).setName('API key');
      const secure = !!p.secretStore();
      this.field(key, { value: p.endpointKey(ep), placeholder: 'optional', password: true, onSave: async (v) => { await p.setEndpointKey(ep, v); } });
      const plain = !!ep.apiKey;
      const keyNote = plain && secure
        ? 'Optional. ⚠️ This key is stored as plain text in data.json, which syncs with your vault. Move it to Obsidian\'s secure storage (kept on this device only: enter it again on your other devices).'
        : plain ? 'Optional. ⚠️ Stored as plain text in data.json. Obsidian 1.11.4 or later keeps keys in secure storage instead.'
          : ep.secretId ? 'Optional. Kept in Obsidian\'s secure storage on this device (not in your vault).'
            : 'Optional. Only needed if the server asks for one.' + (secure ? ' Kept in Obsidian\'s secure storage, not in your vault.' : '');
      this.statusDesc(key, ep.id, keyNote);
      if (plain && secure) {
        key.addButton((b) => b.setButtonText('Move to secure storage').onClick(async () => {
          await p.moveKeyToSecretStorage(ep);
          new Notice('Vault chat: API key moved to secure storage.');
          this.display();
        }));
      }
      this.field(new Setting(box).setName('Extra model names').setDesc('Optional, comma separated. For servers that don\'t list their models.'), {
        value: ep.extraModels, placeholder: 'model-a, model-b',
        onSave: async (v) => { ep.extraModels = v; await p.saveSettings(); },
      });
    });
    let preset = 0;
    new Setting(containerEl).setName('Add a server')
      .addDropdown((d) => {
        OPENAI_PRESETS.forEach((pr, i) => d.addOption(String(i), pr.name));
        d.setValue('0').onChange((v) => { preset = Number(v); });
      })
      .addButton((b) => b.setButtonText('Add').onClick(async () => {
        const pr = OPENAI_PRESETS[preset];
        s.openaiEndpoints.push({ id: 'oai-' + canvasId().slice(0, 8), name: pr.baseUrl ? pr.name : 'Model server', baseUrl: pr.baseUrl, apiKey: '', extraModels: '' });
        await p.saveSettings();
        this.display();
      }));

    new Setting(containerEl).setName('Reload models')
      .setDesc('Load the model lists again, e.g. after installing a model.' + (p.secretStore() ? '' : ' API keys are stored unencrypted in .obsidian/plugins/vault-chat-ollama/data.json (Obsidian 1.11.4+ keeps them in secure storage).'))
      .addButton((b) => b.setButtonText(this.refreshing ? 'Loading…' : 'Reload').setCta().setDisabled(!!this.refreshing).onClick(() => this.refreshAll()));
  }

  renderModelsSection(containerEl) {
    const p = this.plugin;
    containerEl.createEl('h3', { text: 'Models' });
    this.modelDropdown(containerEl, {
      name: 'Chat model',
      key: 'chatModel',
      desc: 'The model that answers you. Models marked "tools" can also edit notes.',
      empty: 'No chat models available. Install one in Ollama (e.g. "ollama pull qwen3:8b"), then Reload.',
      filter: this.filters.chat,
    });
    this.modelDropdown(containerEl, {
      name: 'Embedding model',
      key: 'embedModel',
      desc: 'Used to index and search your vault. Changing it re-indexes everything.',
      empty: p.settings.allowCloudEmbeddings
        ? 'No embedding models available. Run "ollama pull nomic-embed-text", then Reload.'
        : 'No local embedding models available. Run "ollama pull nomic-embed-text" and Reload.',
      filter: (m) => this.filters.embed(m),
    });
    new Setting(containerEl).setName('Allow remote embedding models')
      .setDesc('Off by default. Only matters if you added a server outside your own network. When on, its embedding models are offered too, and indexing sends the text of every note, canvas and PDF in the vault to it.')
      .addToggle((t) => t.setValue(p.settings.allowCloudEmbeddings).onChange(async (v) => {
        p.settings.allowCloudEmbeddings = v;
        await p.saveSettings();
        await this.validateSetup();
        this.display();
      }));
  }

  renderVisionSection(containerEl) {
    const p = this.plugin;
    containerEl.createEl('h3', { text: 'Images' });
    this.modelDropdown(containerEl, {
      name: 'Vision model',
      key: 'visionModel',
      optional: true,
      desc: 'Optional. Looks at images you attach (paste, drop or the image button) and images in the open window, and describes them for the chat model. Not needed if your chat model already supports images.',
      empty: 'No vision models available. Try "ollama pull gemma3:4b" or "ollama pull qwen2.5vl:7b", then Reload.',
      filter: this.filters.vision,
      after: async () => {
        if (p.isConfigured() && p.settings.indexImages) p.buildIndex({ full: false });
      },
    });
    const cloudVision = p.settings.visionModel && p.isCloudRef(p.settings.visionModel);
    new Setting(containerEl).setName('Index images')
      .setDesc('Describe every image in the vault (PNG, JPEG, WebP) with the vision model so images can be found by searching. Slow the first time — a few seconds per image. Descriptions are cached and only redone when an image changes.' +
        (cloudVision ? ' 🌐 Your vision model runs on a remote server: every image would be uploaded to it.' : ''))
      .addToggle((t) => t.setValue(p.settings.indexImages).onChange(async (v) => {
        if (v && !p.settings.visionModel) {
          new Notice('Choose a vision model first.');
          t.setValue(false);
          return;
        }
        p.settings.indexImages = v;
        await p.saveSettings();
        if (p.isConfigured()) p.buildIndex({ full: false }); // adds images, or removes them when turned off
        this.display();
      }));
    textSetting(containerEl, p, 'Max image size (MB)', 'Larger images are skipped.', 'maxImageMB', { number: true });
    textSetting(containerEl, p, 'Max images per message', 'Attached images plus images from the open window.', 'maxChatImages', { number: true });
    const n = Object.keys(p.index.imageDescs || {}).length;
    new Setting(containerEl).setName('Image descriptions')
      .setDesc(`${n} cached. Clear them to describe all images again, e.g. after switching to a better vision model.`)
      .addButton((b) => b.setButtonText('Clear').setDisabled(!n).onClick(async () => {
        await p.clearImageDescriptions();
        new Notice('Vault chat: image descriptions cleared.');
        if (p.isConfigured() && p.imagesEnabled()) p.buildIndex({ full: false });
        this.display();
      }));
  }

  /** Draw the page; when it was open already, at the same place and with the same sections open. */
  display() {
    const { containerEl } = this;
    const top = this.shown ? containerEl.scrollTop : 0;
    this.shown = true;
    containerEl.empty();
    this.renderAll(containerEl);
    this.foldSections(containerEl);
    containerEl.scrollTop = top;
  }

  /** Put everything from each h3 up to the next one in a section that can be closed. */
  foldSections(containerEl) {
    let body = null;
    for (const el of Array.from(containerEl.children)) {
      if (el.tagName === 'H3') {
        const name = el.textContent;
        const box = containerEl.createEl('details', { cls: 'vco-section' });
        containerEl.insertBefore(box, el);
        box.open = this.openSections.has(name);
        box.addEventListener('toggle', () => { if (box.open) this.openSections.add(name); else this.openSections.delete(name); });
        box.createEl('summary').appendChild(el);
        body = box.createDiv({ cls: 'vco-section-body' });
      } else if (body) body.appendChild(el);
    }
  }

  renderAll(containerEl) {
    const p = this.plugin;

    const text = (name, desc, key, opts = {}) => textSetting(containerEl, p, name, desc, key, opts);

    this.renderProvidersSection(containerEl);
    this.renderModelsSection(containerEl);
    this.renderVisionSection(containerEl);
    containerEl.createEl('h3', { text: 'Generation' });
    text('Temperature', '0 = focused, 1 = creative.', 'temperature', { number: true });
    text('Context window (num_ctx)', 'Local Ollama models only (cloud models use their own): tokens the model may use per request. 32768 leaves room for the tools and plenty of notes; lower it if the model loads slowly or runs out of memory.', 'numCtx', { number: true, min: 512 });
    text('Keep model loaded (minutes)', 'Ollama only. While the model stays loaded, the instructions and tools at the start of the prompt are reused from its cache instead of being processed again for every message. -1 = always.', 'keepAliveMinutes', { number: true, min: -1 });

    containerEl.createEl('h3', { text: 'Retrieval' });
    new Setting(containerEl).setName('Only relevant excerpts')
      .setDesc('Send only excerpts that clearly match the question, instead of always the top matches. The open window (and its images) is only sent when the question is about it. Strict sends the least.')
      .addDropdown((d) => d.addOption('strict', 'Strict').addOption('balanced', 'Balanced').addOption('off', 'Off (always the top matches)')
        .setValue(p.settings.relevance || 'balanced').onChange(async (v) => { p.settings.relevance = v; await p.saveSettings(); }));
    text('Excerpts per question', 'The most excerpts to send to the model.', 'topK', { number: true });
    new Setting(containerEl).setName('Keyword search')
      .setDesc('Also find exact words: names, tags, codes, identifiers and acronyms that semantic search can miss. Keyword and semantic matches are combined into one ranking.')
      .addToggle((t) => t.setValue(p.settings.keywordSearch !== false).onChange(async (v) => { p.settings.keywordSearch = v; await p.saveSettings(); this.display(); }));
    if (p.settings.keywordSearch !== false) {
      new Setting(containerEl).setName('Keyword weight').setDesc('How much keyword matches count against semantic ones. 1 = equal.')
        .addSlider((sl) => sl.setLimits(0.25, 2, 0.25).setValue(Number(p.settings.keywordWeight ?? 1)).setDynamicTooltip()
          .onChange(async (v) => { p.settings.keywordWeight = v; await p.saveSettings(); }));
    }
    new Setting(containerEl).setName('Follow links')
      .setDesc('Lift notes that link to, or are linked from, the best matches. 0 = off.')
      .addSlider((sl) => sl.setLimits(0, 2, 0.25).setValue(Number(p.settings.linkBoost ?? 0.5)).setDynamicTooltip()
        .onChange(async (v) => { p.settings.linkBoost = v; await p.saveSettings(); }));
    this.modelDropdown(containerEl, {
      name: 'Reranking model',
      key: 'rerankModel',
      optional: true,
      desc: 'Optional. Reorders the best candidates before they are sent, for more precise excerpts. A dedicated reranker (e.g. bge-reranker on llama.cpp server, vLLM or Infinity, using /rerank) is fast; any chat model also works (one extra call per question, slower). Tip: filter a search by typing folder:Name, tag:#tag, after:30d, before:2024-01-01 or kind:pdf in your message.',
      empty: 'No models available.',
      filter: this.filters.rerank,
    });
    if (p.settings.rerankModel) text('Candidates to rerank', 'How many of the best matches the reranking model looks at.', 'rerankCandidates', { number: true });
    text('Excerpts per note', 'The most excerpts from a single note, so one long note can\'t crowd out the rest.', 'maxPerNote', { number: true });
    text('Max context characters', 'Upper bound on vault text sent per question.', 'maxContextChars', { number: true });
    text('Recent turns kept in full', 'The last question/answer pairs sent word for word with each message.', 'historyTurns', { number: true });
    new Setting(containerEl).setName('Remember older turns').setDesc('Older exchanges are embedded with your embedding model; the ones related to a new message are sent with it, so the model can still refer to them without the whole conversation filling the context window.')
      .addToggle((t) => t.setValue(p.settings.memoryRecall !== false).onChange(async (v) => { p.settings.memoryRecall = v; await p.saveSettings(); }));
    text('Older turns to bring back', 'At most this many related earlier exchanges per message.', 'memoryRecallTurns', { number: true });
    new Setting(containerEl).setName('Running summary').setDesc('Also keep a short summary (up to 150 words) of everything older than the recent turns, so the model keeps the thread of a long conversation. Costs one small extra model call every few messages.')
      .addToggle((t) => t.setValue(!!p.settings.memorySummary).onChange(async (v) => { p.settings.memorySummary = v; await p.saveSettings(); }));
    new Setting(containerEl).setName('Include open window').setDesc('Also send what you\'re looking at: the open note, canvas, base, PDF or image, plus any text or canvas cards you\'ve selected. Only sent when your message is about it (selecting something counts).')
      .addToggle((t) => t.setValue(p.settings.includeActiveNote).onChange(async (v) => { p.settings.includeActiveNote = v; await p.saveSettings(); }));
    new Setting(containerEl).setName('System prompt').setDesc('Instructions given to the chat model.')
      .addTextArea((t) => {
        t.setValue(p.settings.systemPrompt).onChange(async (v) => { p.settings.systemPrompt = v; await p.saveSettings(); });
        t.inputEl.rows = 6; t.inputEl.addClass('vco-wide');
      })
      .addExtraButton((b) => b.setIcon('reset').setTooltip('Restore default').onClick(async () => {
        p.settings.systemPrompt = DEFAULT_SYSTEM_PROMPT; await p.saveSettings(); this.display();
      }));

    containerEl.createEl('h3', { text: 'Editing' });
    new Setting(containerEl).setName('Allow edits').setDesc('Let the model create, edit, append to and move notes using tools. Needs a tool-capable model (e.g. qwen3, llama3.1, mistral-nemo). Also toggleable in the chat panel.')
      .addToggle((t) => t.setValue(p.settings.allowEdits).onChange(async (v) => {
        p.settings.allowEdits = v; await p.saveSettings();
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) { const view = /** @type {any} */ (leaf.view); if (view.editCb) view.editCb.checked = v; }
      }));
    new Setting(containerEl).setName('Ask before each edit').setDesc('Show a diff and wait for approval before any change is written. Strongly recommended.')
      .addToggle((t) => t.setValue(p.settings.confirmEdits).onChange(async (v) => { p.settings.confirmEdits = v; await p.saveSettings(); }));
    text('Failed tool calls before stopping', 'Stop when this many tool calls fail in a row. Successful tool calls are unlimited; press Stop to end a long run.', 'maxFailedCalls', { number: true });
    containerEl.createEl('h3', { text: 'Web search' });
    new Setting(containerEl).setName('Let the model search the web').setDesc('Adds web_search and read_web_page. Also toggleable in the chat panel. Search terms go to the service below; pages are fetched directly. Pages on your own computer or network are never read.')
      .addToggle((t) => t.setValue(p.settings.webSearch !== false).onChange(async (v) => {
        p.settings.webSearch = v; await p.saveSettings();
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) { const view = /** @type {any} */ (leaf.view); if (view.webCb) view.webCb.checked = v; }
      }));
    new Setting(containerEl).setName('Search service').setDesc('DuckDuckGo (default): no setup; it may block automated searches now and then. My own SearXNG: a search engine you host yourself, for example in Docker. Public SearXNG: the fastest public instance on searx.space with A+ TLS, A+ CSP and unmodified HTML, tested from this computer; results vary by instance, and it falls back to DuckDuckGo if none answers.')
      .addDropdown((d) => d.addOption('duckduckgo', 'DuckDuckGo').addOption('searxng', 'My own SearXNG').addOption('searxng-public', 'Public SearXNG (picked automatically)').setValue(p.settings.webProvider || 'duckduckgo')
        .onChange(async (v) => { p.settings.webProvider = v; p.settings.webProviderChosen = true; await p.saveSettings(); this.display(); }));
    if (p.settings.webProvider === 'searxng') text('SearXNG address', 'e.g. http://192.168.1.10:8080. JSON output (search: formats: [html, json] in settings.yml) is fastest, but the normal results page works too.', 'searxngUrl');
    if (p.settings.webProvider === 'searxng-public') {
      const st = p.settings.searxPublic;
      const cur = st && st.ranked && st.ranked[0];
      const desc = cur
        ? `Using ${cur} (${st.ms && st.ms[cur] ? `${(st.ms[cur] / 1000).toFixed(1)} s test search, ` : ''}picked ${new Date(st.at).toLocaleString()}). ${st.ranked.length - 1} backup${st.ranked.length === 2 ? '' : 's'}. Re-picked every 24 hours, or sooner when it stops answering. The instance's operator can see your search terms.`
        : 'Not picked yet: happens at the first web search. The instance\'s operator can see your search terms.';
      const report = st && st.report ? ` Last test: ${st.report}` : '';
      const row = new Setting(containerEl).setName('Public instance').setDesc(desc + report);
      row.addButton((b) => b.setButtonText('Pick again now').onClick(async () => {
        b.setDisabled(true); b.setButtonText('Testing instances…');
        try { await p.pickPublicSearx(); new Notice(`Vault chat: using ${p.settings.searxPublic.ranked[0]}`); } catch (e) { new Notice(`Vault chat: ${e.message}`, 10000); }
        this.display();
      }));
    }
    containerEl.createEl('h3', { text: 'Chats' });
    new Setting(containerEl).setName('Save chats')
      .setDesc('Keep conversations so you can reopen and continue them (history button in the chat panel). Stored in the plugin folder, not in your notes.')
      .addToggle((t) => t.setValue(p.settings.saveChats !== false).onChange(async (v) => { p.settings.saveChats = v; await p.saveSettings(); }));
    text('Saved chats to keep', 'The oldest are deleted beyond this number.', 'maxSavedChats', { number: true });
    text('Folder for chats saved as notes', '"Save chat as note" puts notes here.', 'chatExportFolder');

    containerEl.createEl('h3', { text: 'Research' });
    containerEl.createEl('p', { cls: 'setting-item-description vco-section-note', text: 'Tick "Research" in the chat panel for a planned, multi-step answer: the model proposes sub-questions, you edit them, then each is searched in your vault and on the web, every source is read in its own small model call, and the model writes a cited report you can save as a note. Works with small models and without tool support.' });
    text('Sub-questions in a plan', 'At most this many (2–8). More means a more thorough report and a longer run.', 'researchQuestions', { number: true });
    text('Web pages per sub-question', 'Pages read for each sub-question (1–6). Each one is a model call.', 'researchWebPages', { number: true });
    text('Vault excerpts per sub-question', 'Read together in one model call (1–10).', 'researchVaultHits', { number: true });
    new Setting(containerEl).setName('Thinking before the report').setDesc('Only when the chat panel\'s Thinking toggle is on. Short: the model thinks for a moment (about 450 tokens), then writes the report with what it reasoned so far. Full: as long as it wants, which can take many minutes on small models.')
      .addDropdown((d) => d.addOption('short', 'Short (default)').addOption('off', 'Off').addOption('full', 'Full').setValue(p.settings.researchReportThinking || 'short')
        .onChange(async (v) => { p.settings.researchReportThinking = v; await p.saveSettings(); }));
    text('Folder for saved reports', '"Save as note" under a report puts it here, with its sources as links.', 'researchFolder');
    containerEl.createEl('h3', { text: 'Tools' });
    const groupInfo = {
      notes: ['Tools for notes', 'Create, edit, append to, rewrite and move notes, and set their properties.'],
      folders: ['Tools for folders', 'Create, rename and move folders.'],
      canvas: ['Tools for canvases', 'Create canvases; add, edit, move, connect and delete cards and groups.'],
      bases: ['Tools for bases', 'Create and edit bases (.base views of your notes).'],
    };
    for (const [g, [name, desc]] of Object.entries(groupInfo)) {
      new Setting(containerEl).setName(name).setDesc(desc + ' Turning tools off makes the instructions shorter, which helps small models.')
        .addToggle((t) => t.setValue(p.settings.toolGroups[g] !== false).onChange(async (v) => { p.settings.toolGroups[g] = v; await p.saveSettings(); this.display(); }));
    }
    const vt = new VaultTools(p);
    const defsOn = vt.definitions(true);
    // What's actually sent: function definitions + short index (functions), or the compact written list (text).
    const nativeChars = JSON.stringify(defsOn).length + toolReference(defsOn, { native: true }).length;
    const textChars = toolReference(defsOn, { native: false }).length;
    const toolTokens = Math.round((p.settings.toolMode === 'text' ? textChars : nativeChars) / 3.5);
    new Setting(containerEl).setName('Tool format')
      .setDesc(`How the tools are given to the model. Functions: uses the model's built-in tool calling (about ${Math.round(nativeChars / 3.5).toLocaleString()} tokens; models without tool calling get the list automatically). ` +
        `Compact list: a short written list and the model replies with JSON (about ${Math.round(textChars / 3.5).toLocaleString()} tokens, works with any model, but some models call tools less reliably this way).`)
      .addDropdown((d) => d.addOption('functions', 'Functions').addOption('text', 'Compact list').setValue(p.settings.toolMode === 'text' ? 'text' : 'functions')
        .onChange(async (v) => { p.settings.toolMode = v; await p.saveSettings(); this.display(); }));
    const ctx = Number(p.settings.numCtx) || 32768;
    const share = Math.round((toolTokens / ctx) * 100);
    const toolList = new Setting(containerEl).setName('Tool list')
      .setDesc(`Every function the model can call, with its exact parameters. This list is part of the model's instructions on every message. ` +
        `The ${defsOn.length} enabled tools take about ${toolTokens.toLocaleString()} tokens, ${share}% of the ${ctx.toLocaleString()}-token context window (Ollama).` +
        (share > 30 ? ' That leaves little room for your notes: raise "Context window" (32768 or more) or turn off tool groups you don\'t need.' : ''))
      .addButton((b) => b.setButtonText('Show').onClick(() => new ToolListModal(this.app, p).open()));
    if (share > 30) toolList.descEl.addClass('vco-warn-text');

    containerEl.createEl('h3', { text: 'Indexing' });
    const rerun = () => { if (p.isConfigured()) p.buildIndex({ full: false }); };
    new Setting(containerEl).setName('Index canvases')
      .setDesc('Include .canvas files: text cards, group names, note cards and connections.')
      .addToggle((t) => t.setValue(p.settings.indexCanvases).onChange(async (v) => { p.settings.indexCanvases = v; await p.saveSettings(); rerun(); }));
    const st = p.stats();
    new Setting(containerEl).setName('Index PDFs')
      .setDesc('Include the text of PDF files. Images inside PDFs are ignored, so scanned PDFs (no text layer) are skipped.' +
        (st.scannedPdfs ? ` Skipped so far: ${st.scannedPdfs} PDF${st.scannedPdfs > 1 ? 's' : ''} with no text (scanned) or that couldn't be opened.` : ''))
      .addToggle((t) => t.setValue(p.settings.indexPdfs).onChange(async (v) => { p.settings.indexPdfs = v; await p.saveSettings(); rerun(); }));
    text('Max PDF size (MB)', 'Larger PDFs are skipped.', 'maxPdfMB', { number: true });
    new Setting(containerEl).setName('Quick first pass').setDesc('On a big first index (30+ new files), index names and properties first so search works within minutes, then the contents. Results that only have the name say so, and the model can still read the note.')
      .addToggle((t) => t.setValue(p.settings.quickFirst !== false).onChange(async (v) => { p.settings.quickFirst = v; await p.saveSettings(); }));
    text('Parallel embedding requests', 'How many batches are sent to the embedding model at once while indexing. 2–4 is usually fastest; with Ollama, also set OLLAMA_NUM_PARALLEL to the same number or higher.', 'embedParallel', { number: true });
    text('Chunk size (characters)', 'Changes apply to notes indexed afterwards; rebuild to apply everywhere.', 'chunkSize', { number: true });
    text('Chunk overlap (characters)', '', 'chunkOverlap', { number: true });
    new Setting(containerEl).setName('Excluded folders').setDesc('One per line (or comma separated). Notes in these folders are not indexed.')
      .addTextArea((t) => {
        t.setPlaceholder('Templates\nArchive/Old').setValue(p.settings.excludedFolders)
          .onChange(async (v) => { p.settings.excludedFolders = v; p.flat = null; await p.saveSettings(); }); // hidden from search right away
        t.inputEl.addEventListener('change', rerun); // leaving the field: update the index
        t.inputEl.rows = 3;
      });
    new Setting(containerEl).setName('Compact index')
      .setDesc('Keep vectors as 8-bit numbers: a quarter of the memory and disk space, with practically the same search results. Turning it off needs an index rebuild to get exact vectors back.')
      .addToggle((t) => t.setValue(p.settings.indexQuantize !== 'f32').onChange(async (v) => { p.settings.indexQuantize = v ? 'int8' : 'f32'; await p.saveSettings(); }));
    new Setting(containerEl).setName('Keep index up to date automatically').setDesc('Index changes on startup and as you edit.')
      .addToggle((t) => t.setValue(p.settings.autoIndex).onChange(async (v) => { p.settings.autoIndex = v; await p.saveSettings(); }));
    const s = p.stats();
    new Setting(containerEl).setName('Index').setDesc(`${p.countsText(s)}, ${s.chunks} chunks (embedding model: ${p.index.embedModel || 'none'}).`)
      .addButton((b) => b.setButtonText('Update').onClick(() => p.buildIndex({ full: false })))
      .addButton((b) => b.setButtonText('Rebuild').setWarning().onClick(() => p.buildIndex({ full: true })));
  }
}
