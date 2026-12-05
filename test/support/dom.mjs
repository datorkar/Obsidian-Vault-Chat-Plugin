// jsdom plus the DOM helpers Obsidian adds to elements (createDiv, setText, addClass, …).
import { JSDOM } from 'jsdom';

export function installDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  const g = globalThis;
  for (const k of ['window', 'document', 'Node', 'HTMLElement', 'Element', 'DocumentFragment', 'NodeFilter', 'Event', 'KeyboardEvent', 'MouseEvent']) {
    Object.defineProperty(g, k, { value: dom.window[k], configurable: true, writable: true });
  }
  const P = dom.window.HTMLElement.prototype;
  const make = function (tag, o = {}, cb) {
    if (typeof o === 'string') o = { cls: o };
    const el = dom.window.document.createElement(tag);
    if (o.cls) el.className = Array.isArray(o.cls) ? o.cls.join(' ') : o.cls;
    if (o.text != null) el.textContent = String(o.text);
    if (o.type) el.setAttribute('type', o.type);
    if (o.value != null) el.value = o.value;
    for (const [k, v] of Object.entries(o.attr || {})) el.setAttribute(k, v);
    if (this) this.appendChild(el);
    if (cb) cb(el);
    return el;
  };
  P.createEl = function (tag, o, cb) { return make.call(this, tag, o, cb); };
  P.createDiv = function (o, cb) { return make.call(this, 'div', o, cb); };
  P.createSpan = function (o, cb) { return make.call(this, 'span', o, cb); };
  P.empty = function () { while (this.firstChild) this.removeChild(this.firstChild); };
  P.setText = function (t) { this.textContent = String(t); };
  P.appendText = function (t) { this.appendChild(dom.window.document.createTextNode(String(t))); };
  P.addClass = function (...c) { this.classList.add(...c); };
  P.removeClass = function (...c) { this.classList.remove(...c); };
  P.toggleClass = function (c, on) { this.classList.toggle(c, on); };
  P.hasClass = function (c) { return this.classList.contains(c); };
  P.getAttr = function (k) { return this.getAttribute(k); };
  P.setAttr = function (k, v) { this.setAttribute(k, v); };
  P.hide = function () { this.style.display = 'none'; };
  P.show = function () { this.style.display = ''; };
  P.on = function (type, selector, cb) { this.addEventListener(type, (e) => { const t = e.target.closest(selector); if (t) cb(e, t); }); };
  g.createEl = (tag, o, cb) => make.call(null, tag, o, cb);
  g.createDiv = (o, cb) => make.call(null, 'div', o, cb);
  return dom;
}
