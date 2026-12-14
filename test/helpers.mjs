import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SRC = path.join(ROOT, 'src');
export const readSrc = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

// Loads a source module in an isolated VM context. `overrides` maps a src-relative path to
// replacement source text, which is how the mutation tests plant broken logic.
export function loadModule(rel, overrides = {}, obsidianMock = {}) {
  const cache = new Map();
  const load = (id) => {
    if (cache.has(id)) return cache.get(id).exports;
    const text = Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : readSrc(id);
    const mod = { exports: {} };
    cache.set(id, mod);
    const fn = vm.runInThisContext(`(function (module, exports, require) {${text}\n})`, { filename: id });
    const dir = path.posix.dirname(id);
    fn(mod, mod.exports, (req) => {
      if (req === 'obsidian') return obsidianMock;
      let next = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, req));
      if (!next.endsWith('.js')) next += '.js';
      return load(next);
    });
    return mod.exports;
  };
  return load(rel);
}

export function mutate(rel, from, to) {
  const text = readSrc(rel);
  const count = text.split(from).length - 1;
  if (count < 1) throw new Error(`mutation anchor not found in ${rel}: ${from}`);
  return { [rel]: text.replace(from, to) };
}

export const enc = (s) => new TextEncoder().encode(s);

// Builds auditVault input from { path: string | Uint8Array }.
export function vaultInput(files) {
  return {
    files: Object.entries(files).map(([p, c]) => ({ path: p, size: typeof c === 'string' ? enc(c).length : c.length })),
    readText: async (p) => (typeof files[p] === 'string' ? files[p] : ''),
    readBytes: async (p) => (typeof files[p] === 'string' ? enc(files[p]) : files[p]),
  };
}

export function fileList(files) {
  return Object.entries(files).map(([p, c]) => ({ path: p, size: typeof c === 'string' ? enc(c).length : c.length }));
}

export function notesOf(files) {
  return new Map(Object.entries(files).filter(([p, c]) => /\.(md|canvas)$/.test(p) && typeof c === 'string'));
}

// ---- Minimal in-memory Obsidian mock used to run the real bundle ----
function makeEl() {
  const el = { children: [], texts: [] };
  el.empty = () => { el.children.length = 0; el.texts.length = 0; };
  el.createEl = (tag, opts = {}) => { if (opts.text) el.texts.push(opts.text); const c = makeEl(); c.tag = tag; el.children.push(c); return c; };
  el.createDiv = (opts = {}) => el.createEl('div', opts);
  el.setText = (t) => el.texts.push(t);
  return el;
}

export function makeObsidian() {
  const log = { commands: [], tabs: [], names: [], headings: [], notices: [], buttons: [], modals: [], requests: [], elTags: [] };
  class Plugin {
    constructor(app) { this.app = app; this.store = null; }
    addCommand(c) { log.commands.push(c); }
    addSettingTab(t) { log.tabs.push(t); }
    async loadData() { return this.store; }
    async saveData(d) { this.store = JSON.parse(JSON.stringify(d)); }
  }
  class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = makeEl(); } }
  class Modal {
    constructor(app) { this.app = app; this.contentEl = makeEl(); this.titleEl = makeEl(); }
    setTitle(t) { this.title = t; }
    open() { log.modals.push(this); this.onOpen(); }
    close() { if (this.onClose) this.onClose(); }
  }
  class Setting {
    constructor(el) { this.el = el; }
    setName(n) { this.name = n; log.names.push(n); return this; }
    setDesc() { return this; }
    setHeading() { log.headings.push(this.name); return this; }
    addText(cb) { cb({ inputEl: {}, setValue() { return this; }, onChange() { return this; } }); return this; }
    addTextArea(cb) { return this.addText(cb); }
    addToggle(cb) { cb({ setValue() { return this; }, onChange() { return this; } }); return this; }
    addDropdown(cb) { cb({ addOption() {}, setValue() { return this; }, onChange() { return this; } }); return this; }
    addButton(cb) {
      const b = { text: '', setButtonText(t) { b.text = t; return b; }, setCta() { return b; }, setDisabled() { return b; }, onClick(fn) { b.click = fn; return b; } };
      cb(b); log.buttons.push(b); return this;
    }
  }
  class Notice { constructor(m) { log.notices.push(m); } }
  class TFile { constructor(path, size) { this.path = path; this.stat = { size }; } }
  const mock = { Plugin, PluginSettingTab, Modal, Setting, Notice, TFile, normalizePath: (p) => String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, ''), requestUrl: async (r) => { log.requests.push(r); return { status: 404, text: '{}' }; } };
  return { mock, log };
}

// In-memory vault: visible files via the vault API, hidden (dot) folders via the adapter only.
export function makeVault(initial, TFile) {
  const fs = new Map(Object.entries(initial).map(([p, c]) => [p, typeof c === 'string' ? enc(c) : c]));
  const dirs = new Set();
  const calls = [];
  const text = (p) => new TextDecoder().decode(fs.get(p));
  const visible = () => Array.from(fs.keys()).filter((p) => !p.split('/').some((s) => s.startsWith('.'))).sort();
  const adapter = {
    exists: async (p) => fs.has(p) || dirs.has(p),
    mkdir: async (p) => { calls.push(['mkdir', p]); dirs.add(p); },
    rename: async (a, b) => { calls.push(['rename', a, b]); fs.set(b, fs.get(a)); fs.delete(a); },
    write: async (p, t) => { calls.push(['write', p]); fs.set(p, enc(t)); },
    read: async (p) => text(p),
    list: async (folder) => ({ files: [], folders: Array.from(dirs).filter((d) => d.startsWith(`${folder}/`) && d.split('/').length === folder.split('/').length + 1) }),
  };
  const vault = {
    adapter,
    getFiles: () => visible().map((p) => new TFile(p, fs.get(p).length)),
    getAbstractFileByPath: (p) => (fs.has(p) ? new TFile(p, fs.get(p).length) : dirs.has(p) ? { path: p } : null),
    read: async (f) => text(f.path),
    cachedRead: async (f) => text(f.path),
    readBinary: async (f) => fs.get(f.path),
    process: async (f, fn) => { calls.push(['process', f.path]); const next = fn(text(f.path)); fs.set(f.path, enc(next)); return next; },
    create: async (p, t) => { calls.push(['create', p]); fs.set(p, enc(t)); },
    createFolder: async (p) => { const i = p.lastIndexOf('/'); if (dirs.has(p) || (i > 0 && !dirs.has(p.slice(0, i)))) throw new Error('Folder missing or exists'); dirs.add(p); },
  };
  return { vault, fs, dirs, calls, text };
}
