import { Modal } from 'obsidian';
import { toolSignature } from './tool-args.js';
import { VaultTools } from './vault-tools.js';

export class ConfirmEditModal extends Modal {
  constructor(app, { title, path, diff, note }, resolve) {
    super(app);
    this.opts = { title, path, diff, note };
    this.resolve = resolve;
    this.answered = false;
  }

  onOpen() {
    const { contentEl } = this;
    const { title, path, diff, note } = this.opts;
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
    const reject = row.createEl('button', { text: 'Reject' });
    reject.onclick = () => this.answer(false);
    const approve = row.createEl('button', { text: 'Apply', cls: 'mod-cta' });
    approve.onclick = () => this.answer(true);
    window.setTimeout(() => approve.focus(), 0);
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
