'use strict';
// Minimal stand-in for the `obsidian` module so source files can be loaded under Node for tests.
class Component { registerEvent() {} register() {} registerDomEvent() {} registerInterval(i) { return i; } addChild(c) { return c; } removeChild(c) { return c; } load() {} unload() {} }
class Plugin extends Component { constructor(app, manifest) { super(); this.app = app; this.manifest = manifest; } addCommand() {} addRibbonIcon() {} addSettingTab() {} registerView() {} loadData() { return Promise.resolve(null); } saveData() { return Promise.resolve(); } }
class ItemView extends Component { constructor(leaf) { super(); this.leaf = leaf; this.app = leaf && leaf.app; this.contentEl = typeof document !== 'undefined' ? document.createElement('div') : null; } getState() { return {}; } async setState() {} }
class Modal { constructor(app) { this.app = app; if (typeof document !== 'undefined') { this.modalEl = document.createElement('div'); this.contentEl = this.modalEl.appendChild(document.createElement('div')); } } open() { if (this.onOpen) return this.onOpen(); } close() { if (this.onClose) this.onClose(); } }
class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; } }
class Setting { constructor() { return new Proxy(this, { get: (t, k) => (k in t ? t[k] : () => t) }); } }
class Notice { constructor(msg) { this.message = msg; Notice.shown.push(msg); } setMessage() { return this; } hide() {} }
Notice.shown = [];
class TAbstractFile {}
class TFile extends TAbstractFile { constructor(path = '', extra = {}) { super(); this.path = path; this.name = path.split('/').pop(); this.basename = this.name.replace(/\.[^.]+$/, ''); this.extension = (this.name.match(/\.([^.]+)$/) || [])[1] || ''; Object.assign(this, extra); } }
class TFolder extends TAbstractFile { constructor(path = '') { super(); this.path = path; this.children = []; } }
class SuggestModal extends Modal {}
class FuzzySuggestModal extends Modal {}
class EditorSuggest { constructor(app) { this.app = app; } }
const MarkdownRenderer = { render: async (_app, md, el) => { if (el) el.textContent = md; } };
const Platform = { isDesktopApp: false, isMobile: false };
const requestUrl = async () => { throw new Error('requestUrl is not available in tests'); };
const normalizePath = (p) => String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
const setIcon = () => {};
const loadPdfJs = async () => { throw new Error('pdf.js is not available in tests'); };
const parseYaml = (s) => JSON.parse(s);
const stringifyYaml = (o) => JSON.stringify(o, null, 2);
module.exports = {
  Component, Plugin, ItemView, Modal, PluginSettingTab, Setting, Notice, TAbstractFile, TFile, TFolder,
  SuggestModal, FuzzySuggestModal, EditorSuggest, MarkdownRenderer, Platform, requestUrl, normalizePath,
  setIcon, loadPdfJs, parseYaml, stringifyYaml,
};
