import { Modal, Platform, setIcon } from 'obsidian';
import { isLocalUrl, normalizeUrl } from './providers.js';

/* --------------------------- Ollama installer --------------------------- */
/*
 * One-click setup for people without Ollama: install it the way Ollama's own install scripts do
 * (same downloads from ollama.com, same signature checks), start it, pull a chat and an embedding
 * model, point the plugin at them and check that both really answer. Desktop only.
 */

export const SETUP_CHAT_MODEL = 'qwen3.5:4b';

export const SETUP_EMBED_MODEL = 'nomic-embed-text:latest';

export const OLLAMA_LOCAL = 'http://127.0.0.1:11434';

export const LINUX_INSTALL_CMD = 'curl -fsSL https://ollama.com/install.sh | sh';

/** The bits of the operating system the installer needs (Node APIs; swapped out in tests). */
export function nodeSystem() {
  const cp = require('child_process'); const fs = require('fs'); const os = require('os'); const path = require('path');
  const http = require('http'); const https = require('https');
  const abortErr = () => Object.assign(new Error('cancelled'), { name: 'AbortError' });
  return {
    platform: process.platform, arch: process.arch, env: process.env, tmp: os.tmpdir(), home: os.homedir(), path,
    exists: (p) => { try { return fs.existsSync(p); } catch (_) { return false; } },
    mkdir: (p) => fs.mkdirSync(p, { recursive: true }),
    mkdtemp: (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix)),
    write: (p, text) => fs.writeFileSync(p, text),
    remove: (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) { /* ignore */ } },
    writable: (dir) => { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch (_) { return false; } },
    /** Run a program (no shell). Resolves { code, stdout, stderr }; never rejects for a non-zero exit. */
    run: (cmd, args, { timeout = 120000 } = {}) => new Promise((resolve) => {
      cp.execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8e6 }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || (err && err.code === 'ENOENT' ? `${cmd} not found` : '')) });
      });
    }),
    spawnDetached: (cmd, args) => { const c = cp.spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.on('error', () => {}); c.unref(); },
    /** Download to a file, following redirects. onProgress(bytes, total). */
    download: (url, dest, onProgress, signal) => new Promise((resolve, reject) => {
      const go = (u, hops) => {
        const req = (u.startsWith('https:') ? https : http).get(u, { headers: { 'User-Agent': 'obsidian-vault-chat' } }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            if (hops > 8) { reject(new Error('Too many redirects.')); return; }
            go(new URL(res.headers.location, u).href, hops + 1); return;
          }
          if (res.statusCode !== 200) { res.resume(); reject(new Error(`Download failed (HTTP ${res.statusCode}).`)); return; }
          const total = Number(res.headers['content-length']) || 0; let got = 0;
          const out = fs.createWriteStream(dest);
          res.on('data', (c) => { got += c.length; onProgress(got, total); });
          res.on('error', reject); out.on('error', reject);
          out.on('finish', () => out.close(() => resolve(got)));
          res.pipe(out);
        });
        req.on('error', (e) => reject(signal && signal.aborted ? abortErr() : e));
        if (signal) signal.addEventListener('abort', () => req.destroy(abortErr()), { once: true });
      };
      if (signal && signal.aborted) { reject(abortErr()); return; }
      go(url, 0);
    }),
    /** POST JSON and read the NDJSON stream line by line (Ollama's /api/pull). */
    streamJson: (url, body, onLine, signal) => new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          buf += c; let i;
          while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) { try { onLine(JSON.parse(line)); } catch (e) { if (e.fromLine) { req.destroy(); reject(e); return; } } } }
        });
        res.on('end', () => { if (buf.trim()) { try { onLine(JSON.parse(buf)); } catch (e) { if (e.fromLine) { reject(e); return; } } } resolve(res.statusCode); });
        res.on('error', reject);
      });
      req.on('error', (e) => reject(signal && signal.aborted ? abortErr() : e));
      if (signal) signal.addEventListener('abort', () => req.destroy(abortErr()), { once: true });
      req.end(JSON.stringify(body));
    }),
    getJson: (url, timeout = 3000) => new Promise((resolve) => {
      const req = http.get(url, { timeout }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(d) }); } catch (_) { resolve({ status: res.statusCode, json: null }); } }); });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.on('error', () => resolve(null));
    }),
  };
}

export class OllamaInstaller {
  constructor(plugin, sys, ui) {
    this.plugin = plugin; this.sys = sys; this.ui = ui; // ui: step(id, state, detail), progress(id, fraction, text), log(text)
    this.abort = new AbortController();
    this.base = OLLAMA_LOCAL;
  }

  cancel() { this.abort.abort(); }

  check() { if (this.abort.signal.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' }); }

  async running() {
    const r = await this.sys.getJson(`${this.base}/api/version`);
    return !!(r && r.status === 200);
  }

  async waitForServer(seconds = 90) {
    for (let i = 0; i < seconds; i++) {
      this.check();
      if (await this.running()) return true;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  /** Where an existing Ollama is, or null. */
  async findInstalled() {
    const { sys } = this; const p = sys.path;
    if (sys.platform === 'darwin') return ['/Applications/Ollama.app', p.join(sys.home, 'Applications', 'Ollama.app')].find((x) => sys.exists(x)) || null;
    if (sys.platform === 'win32') {
      const dir = p.join(sys.env.LOCALAPPDATA || p.join(sys.home, 'AppData', 'Local'), 'Programs', 'Ollama');
      return ['ollama app.exe', 'ollama.exe'].map((f) => p.join(dir, f)).find((x) => sys.exists(x)) || null;
    }
    const w = await sys.run('sh', ['-c', 'command -v ollama']);
    if (w.code === 0 && w.stdout.trim()) return w.stdout.trim();
    return ['/usr/local/bin/ollama', '/usr/bin/ollama'].find((x) => sys.exists(x)) || null;
  }

  async start(where) {
    const { sys } = this;
    if (sys.platform === 'darwin') await sys.run('open', ['-a', where, '--args', 'hidden']);
    else if (sys.platform === 'win32') sys.spawnDetached(where, /ollama\.exe$/i.test(where) && !/app\.exe$/i.test(where) ? ['serve'] : []);
    else sys.spawnDetached(where, ['serve']);
  }

  async download(url, file) {
    await this.sys.download(url, file, (got, total) => {
      const mb = (n) => (n / 1e6).toFixed(0);
      this.ui.progress('install', total ? got / total : 0, total ? `Downloading Ollama: ${mb(got)} of ${mb(total)} MB` : `Downloading Ollama: ${mb(got)} MB`);
    }, this.abort.signal);
  }

  async installMac() {
    const { sys } = this; const p = sys.path;
    const dir = sys.mkdtemp('vault-chat-ollama-');
    try {
      const zip = p.join(dir, 'Ollama-darwin.zip');
      await this.download('https://ollama.com/download/Ollama-darwin.zip', zip);
      this.ui.progress('install', 1, 'Unpacking and checking the signature…');
      const x = await sys.run('ditto', ['-x', '-k', zip, dir], { timeout: 300000 });
      const app = p.join(dir, 'Ollama.app');
      if (x.code !== 0 || !sys.exists(app)) throw new Error(`Couldn't unpack Ollama: ${x.stderr || 'unknown error'}`);
      // Signed by Apple's rules and accepted by Gatekeeper, as the official download is.
      const sig = await sys.run('codesign', ['--verify', '--deep', '--strict', app], { timeout: 300000 });
      const gk = await sys.run('spctl', ['--assess', '--type', 'execute', app], { timeout: 120000 });
      if (sig.code !== 0 || gk.code !== 0) throw new Error(`The downloaded Ollama didn't pass the macOS signature check, so it wasn't installed. ${(sig.stderr || gk.stderr).trim()}`);
      this.check();
      const target = sys.writable('/Applications') ? '/Applications/Ollama.app' : p.join(sys.home, 'Applications', 'Ollama.app');
      if (!target.startsWith('/Applications')) sys.mkdir(p.dirname(target));
      const cp = await sys.run('ditto', [app, target], { timeout: 300000 });
      if (cp.code !== 0) throw new Error(`Couldn't copy Ollama to ${p.dirname(target)}: ${cp.stderr}`);
      return target;
    } finally { sys.remove(dir); }
  }

  async installWindows() {
    const { sys } = this; const p = sys.path;
    const dir = sys.mkdtemp('vault-chat-ollama-');
    try {
      const exe = p.join(dir, 'OllamaSetup.exe');
      await this.download('https://ollama.com/download/OllamaSetup.exe', exe);
      this.ui.progress('install', 1, 'Checking the installer\'s signature…');
      // The same check as Ollama's install.ps1: a valid signature from Ollama Inc.
      const ps = `$s = Get-AuthenticodeSignature -FilePath '${exe.replace(/'/g, "''")}'; Write-Output $s.Status; Write-Output $s.SignerCertificate.Subject`;
      const sig = await sys.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
      const [status, subject] = sig.stdout.split(/\r?\n/).map((l) => l.trim());
      if (status !== 'Valid' || !/(^|, )O=Ollama Inc\.(,|$)/.test(subject || '')) {
        throw new Error(status === 'Valid'
          ? `The downloaded installer is signed by "${subject}" instead of Ollama Inc., so it wasn't run.`
          : `The downloaded installer has no valid signature (${status || sig.stderr || 'unknown'}), so it wasn't run.`);
      }
      this.check();
      // Like install.ps1: this marker makes Ollama start hidden in the tray after installing.
      const marker = p.join(sys.env.LOCALAPPDATA || p.join(sys.home, 'AppData', 'Local'), 'Ollama');
      try { sys.mkdir(marker); sys.write(p.join(marker, 'upgraded'), ''); } catch (_) { /* optional */ }
      this.ui.progress('install', 1, 'Installing Ollama…');
      const r = await sys.run(exe, ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES'], { timeout: 900000 });
      if (r.code !== 0) throw new Error(`The Ollama installer stopped with code ${r.code}.`);
      return await this.findInstalled();
    } finally { sys.remove(dir); }
  }

  async installLinux() {
    const { sys } = this;
    const has = async (c) => (await sys.run('sh', ['-c', `command -v ${c}`])).code === 0;
    if (!(await has('curl'))) throw Object.assign(new Error('Installing Ollama needs curl. Install it with your package manager first (for example: sudo apt install curl).'), { manual: LINUX_INSTALL_CMD });
    if (!(await has('pkexec'))) throw Object.assign(new Error('Installing Ollama on Linux needs administrator rights. Run this in a terminal, then press "Continue":'), { manual: LINUX_INSTALL_CMD });
    this.ui.progress('install', 0, 'Running Ollama\'s install script (your system asks for your password)…');
    const r = await sys.run('pkexec', ['sh', '-c', LINUX_INSTALL_CMD], { timeout: 1800000 });
    if (r.code === 126 || r.code === 127) throw Object.assign(new Error('The password prompt was cancelled. You can also run this in a terminal, then press "Continue":'), { manual: LINUX_INSTALL_CMD });
    if (r.code !== 0) throw Object.assign(new Error(`Ollama's install script failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`), { manual: LINUX_INSTALL_CMD });
    return await this.findInstalled();
  }

  async pull(id, model) {
    const sizes = new Map(); let lastStatus = '';
    const status = await this.sys.streamJson(`${this.base}/api/pull`, { model, stream: true }, (j) => {
      if (j.error) throw Object.assign(new Error(`Couldn't download ${model}: ${j.error}`), { fromLine: true });
      if (j.digest && j.total) sizes.set(j.digest, { total: j.total, completed: j.completed || 0 });
      lastStatus = j.status || lastStatus;
      const total = [...sizes.values()].reduce((n, x) => n + x.total, 0);
      const done = [...sizes.values()].reduce((n, x) => n + x.completed, 0);
      const gb = (n) => (n / 1e9).toFixed(n > 1e9 ? 1 : 2);
      this.ui.progress(id, total ? done / total : 0, total && /pulling/.test(lastStatus) ? `${gb(done)} of ${gb(total)} GB` : lastStatus);
    }, this.abort.signal);
    if (status !== 200) throw new Error(`Couldn't download ${model} (HTTP ${status}).`);
    if (lastStatus !== 'success') throw new Error(`Downloading ${model} didn't finish (${lastStatus || 'no answer'}).`);
  }

  /** The whole setup. Each step reports through ui.step(id, 'running'|'done'|'skipped'|'failed', detail). */
  async run({ afterManual = false } = {}) {
    const p = this.plugin; const { ui } = this;
    // 1. Ollama itself
    ui.step('install', 'running');
    let where = null; let installed = false;
    if (await this.running()) {
      ui.step('install', 'skipped', 'Ollama is already running.');
    } else {
      where = await this.findInstalled();
      if (where) ui.step('install', 'skipped', 'Ollama is already installed.');
      else if (afterManual) throw new Error('Ollama still isn\'t installed. Check the terminal for errors, then try again.');
      else {
        if (this.sys.platform === 'darwin') where = await this.installMac();
        else if (this.sys.platform === 'win32') where = await this.installWindows();
        else if (this.sys.platform === 'linux') where = await this.installLinux();
        else throw new Error(`Automatic installation isn't available on ${this.sys.platform}. Get Ollama from ollama.com/download.`);
        installed = true;
        ui.step('install', 'done', 'Installed.');
      }
    }
    // 2. Running
    this.check();
    ui.step('start', 'running');
    // A fresh install usually starts Ollama by itself: give it a moment before starting it ourselves.
    if (!(await this.running()) && !(installed && await this.waitForServer(15))) {
      if (where) await this.start(where);
      if (!(await this.waitForServer())) throw new Error('Ollama was installed but didn\'t start. Open the Ollama app once, then try again.');
    }
    const v = await this.sys.getJson(`${this.base}/api/version`);
    ui.step('start', 'done', v && v.json && v.json.version ? `Ollama ${v.json.version} is running.` : 'Running.');
    // 3–4. Models
    for (const [id, model] of [['chat', SETUP_CHAT_MODEL], ['embed', SETUP_EMBED_MODEL]]) {
      this.check();
      ui.step(id, 'running');
      await this.pull(id, model);
      ui.step(id, 'done', 'Downloaded.');
    }
    // 5. Point the plugin at them and check both really answer.
    this.check();
    ui.step('check', 'running');
    const s = p.settings;
    s.ollamaUrl = this.base; s.chatModel = SETUP_CHAT_MODEL; s.embedModel = SETUP_EMBED_MODEL;
    await p.saveSettings();
    await p.refreshModels();
    const vecs = await p.embed(['Vault chat setup test']);
    if (!vecs || !vecs[0] || !vecs[0].length) throw new Error(`${SETUP_EMBED_MODEL} returned no embedding.`);
    const res = await p.chat([{ role: 'user', content: 'Reply with only the word OK.' }], () => {}, this.abort.signal, null, { think: false });
    const answer = String(res.content || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
    if (!answer) throw new Error(`${SETUP_CHAT_MODEL} gave an empty answer.`);
    s.setupComplete = true;
    await p.saveSettings();
    ui.step('check', 'done', `Chat and search work (the model said: “${answer.slice(0, 40)}”).`);
    return true;
  }
}

/** The setup window: what will happen, then each step with its progress. */
export class OllamaSetupModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; }

  onOpen() {
    const { contentEl } = this;
    this.modalEl.addClass('vco-setup-modal');
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Install Ollama and models' });
    const intro = contentEl.createDiv({ cls: 'vco-setup-intro' });
    intro.createEl('p', { text: 'This sets up everything Vault chat needs to run on this computer:' });
    const ul = intro.createEl('ul');
    ul.createEl('li', { text: 'Ollama, from ollama.com, with the same checks as its official installer' });
    ul.createEl('li', { text: `${SETUP_CHAT_MODEL}: the chat model (about 3.4 GB; can see images and think)` });
    ul.createEl('li', { text: `${SETUP_EMBED_MODEL}: for searching your notes (about 0.3 GB)` });
    intro.createEl('p', { cls: 'vco-setup-note', text: 'Everything stays on this computer. You need about 5 GB of free space; downloading takes a few minutes on a fast connection.' });
    this.stepsEl = contentEl.createDiv({ cls: 'vco-setup-steps' });
    this.steps = {};
    for (const [id, label] of [['install', 'Install Ollama'], ['start', 'Start Ollama'], ['chat', `Download ${SETUP_CHAT_MODEL}`], ['embed', `Download ${SETUP_EMBED_MODEL}`], ['check', 'Set up Vault chat and test it']]) {
      const row = this.stepsEl.createDiv({ cls: 'vco-setup-step' });
      const icon = row.createSpan({ cls: 'vco-setup-icon' });
      const body = row.createDiv({ cls: 'vco-setup-body' });
      body.createDiv({ cls: 'vco-setup-label', text: label });
      const detail = body.createDiv({ cls: 'vco-setup-detail' });
      const bar = body.createDiv({ cls: 'vco-setup-bar' }); bar.hide();
      const fill = bar.createDiv({ cls: 'vco-setup-fill' });
      this.steps[id] = { row, icon, detail, bar, fill };
    }
    this.errorEl = contentEl.createDiv({ cls: 'vco-setup-error' });
    this.buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    this.showStart();
  }

  showStart() {
    this.buttons.empty();
    this.buttons.createEl('button', { text: 'Cancel' }).onclick = () => this.close();
    this.buttons.createEl('button', { text: 'Install', cls: 'mod-cta' }).onclick = () => this.go();
  }

  step(id, state, detail) {
    const st = this.steps[id]; if (!st) return;
    st.row.className = `vco-setup-step vco-setup-${state}`;
    const icons = { running: '', done: 'check', skipped: 'check', failed: 'x' };
    st.icon.empty();
    if (icons[state]) try { setIcon(st.icon, icons[state]); } catch (_) { st.icon.setText(state === 'failed' ? '✕' : '✓'); }
    if (detail != null) st.detail.setText(detail);
    if (state !== 'running') st.bar.hide();
  }

  progress(id, frac, text) {
    const st = this.steps[id]; if (!st) return;
    if (text != null) st.detail.setText(text);
    st.bar.show();
    st.fill.style.width = `${Math.round(Math.max(0, Math.min(1, frac || 0)) * 100)}%`;
  }

  async go(opts = {}) {
    let sys;
    try { sys = nodeSystem(); } catch (e) { this.errorEl.setText(`Automatic installation needs the desktop app: ${e.message}`); return; }
    this.errorEl.empty();
    this.installer = new OllamaInstaller(this.plugin, sys, this);
    this.buttons.empty();
    this.buttons.createEl('button', { text: 'Cancel' }).onclick = () => { this.installer.cancel(); };
    let current = null;
    const origStep = this.step.bind(this);
    this.step = (id, state, detail) => { if (state === 'running') current = id; origStep(id, state, detail); };
    try {
      await this.installer.run(opts);
      this.buttons.empty();
      this.errorEl.empty();
      this.errorEl.createDiv({ cls: 'vco-setup-success', text: 'All set. Your vault is being indexed now; you can start chatting.' });
      this.buttons.createEl('button', { text: 'Open chat', cls: 'mod-cta' }).onclick = async () => { this.close(); await this.plugin.activateView(); };
      this.plugin.buildIndex({ full: false });
      this.plugin.refreshViews && this.plugin.refreshViews();
    } catch (e) {
      if (current) origStep(current, 'failed');
      this.buttons.empty();
      if (e.name === 'AbortError') { this.errorEl.setText('Cancelled. Nothing else was changed; you can start again.'); }
      else {
        this.errorEl.setText(e.message);
        if (e.manual) {
          const box = this.errorEl.createDiv({ cls: 'vco-setup-cmd' });
          box.createEl('code', { text: e.manual });
          const copy = box.createEl('button', { text: 'Copy' });
          copy.onclick = async () => { try { await navigator.clipboard.writeText(e.manual); copy.setText('Copied'); } catch (_) { /* ignore */ } };
          this.buttons.createEl('button', { text: 'Cancel' }).onclick = () => this.close();
          this.buttons.createEl('button', { text: 'Continue', cls: 'mod-cta' }).onclick = () => this.go({ afterManual: true });
          this.step = origStep;
          return;
        }
      }
      this.buttons.createEl('button', { text: 'Close' }).onclick = () => this.close();
      this.buttons.createEl('button', { text: 'Try again', cls: 'mod-cta' }).onclick = () => this.go();
    } finally {
      this.step = origStep;
    }
  }

  onClose() { if (this.installer) this.installer.cancel(); this.contentEl.empty(); }
}

/** Offer the one-click setup: desktop app, and no Ollama answering on this computer. */
export function canOfferOllamaSetup(plugin) {
  if (!(Platform && Platform.isDesktopApp)) return false;
  const url = normalizeUrl(plugin.settings.ollamaUrl || OLLAMA_LOCAL);
  if (!isLocalUrl(url) || !/127\.0\.0\.1|localhost/.test(url)) return false;
  const st = (plugin.providerStatus || {}).ollama;
  return !!(st && !st.ok && !st.skipped);
}
