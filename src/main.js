'use strict';
const { Plugin, PluginSettingTab, Modal, Setting, Notice, TFile, normalizePath, requestUrl } = require('obsidian');
const { auditVault, DEFAULT_IGNORE, isNoteSource } = require('./core/media-auditor');
const { planQuarantine, planDedup, planRelink, buildManifest, rewriteRecord, validateManifest, planUndo, formatStamp, isUsableFolder, QUARANTINE_ROOT, MANIFEST_NAME } = require('./core/pro-cleaner');
const { exportCsv, exportJson, exportMarkdown, formatBytes } = require('./core/exporters');
const { dirname } = require('./core/paths');
const { PolarLicenseManager, checkFeatureAccess, needsReverify, isPlaceholderCheckoutUrl, POLAR_CHECKOUT_URL } = require('./polar-license');

const DEFAULT_SETTINGS = {
  ignoredPaths: ['templates/'],
  oversizedMb: 2,
  syncCapGb: 1,
  quarantineFolder: QUARANTINE_ROOT,
  reportFolder: 'AttachmentGuard reports',
  licenseKey: '',
  licenseCache: null,
};

function cloneDefaults() { return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)); }
function heading(el, name) { return new Setting(el).setName(name).setHeading(); }
function line(el, text) { return el.createEl('p', { text, cls: 'attachmentguard-line' }); }

function summaryLines(s) {
  return [
    `${s.attachmentCount} attachments (${formatBytes(s.attachmentBytes)}) checked against ${s.referenceCount} references in ${s.notesScanned} notes.`,
    `${s.orphanCount} orphans (${formatBytes(s.orphanBytes)}), ${s.brokenCount} broken embeds, ${s.duplicateGroups} duplicate groups, ${s.oversizedCount} files over ${s.oversizedMb} MB.`,
    `Reclaimable: ${formatBytes(s.reclaimableBytes)}, about ${s.syncCapPercent}% of a ${s.syncCapGb} GB sync storage cap.`,
  ];
}

class AttachmentGuardPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.license = new PolarLicenseManager({
      requestUrl: (opts) => requestUrl(opts),
      loadCache: () => this.settings.licenseCache,
      saveCache: async (cache) => { this.settings.licenseCache = cache; await this.saveSettings(); },
    });
    this.addCommand({ id: 'scan-attachments', name: 'Scan attachments', callback: () => { void this.runScan(); } });
    this.addCommand({ id: 'copy-audit-summary', name: 'Copy audit summary', callback: () => { void this.copySummary(); } });
    this.addCommand({ id: 'preview-orphan-quarantine', name: 'Preview orphan quarantine', callback: () => { void this.previewQuarantine(); } });
    this.addCommand({ id: 'preview-duplicate-cleanup', name: 'Preview duplicate cleanup', callback: () => { void this.previewDedup(); } });
    this.addCommand({ id: 'preview-broken-embed-fixes', name: 'Preview broken embed fixes', callback: () => { void this.previewRelink(); } });
    this.addCommand({ id: 'export-audit-report', name: 'Export audit report', callback: () => { void this.exportReport(); } });
    this.addCommand({ id: 'restore-quarantined-files', name: 'Restore quarantined files', callback: () => { void this.openRestore(); } });
    this.addSettingTab(new AttachmentGuardSettingTab(this.app, this));
    this.app.workspace.onLayoutReady(() => { void this.quietReverify(); });
  }

  async loadSettings() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign(cloneDefaults(), saved);
    if (!Array.isArray(this.settings.ignoredPaths)) this.settings.ignoredPaths = cloneDefaults().ignoredPaths;
  }

  async saveSettings() { await this.saveData(this.settings); }

  licenseState() { return this.license.getCachedState(this.settings.licenseKey); }

  access(feature) { return checkFeatureAccess(feature, this.licenseState()); }

  // One quiet check when the 30-day offline cache is nearly used up. Disclosed in the README.
  async quietReverify() {
    const key = this.settings.licenseKey;
    if (!key || !needsReverify(this.licenseState())) return;
    await this.license.validateLicenseKey(key);
  }

  ignoreList() {
    const extra = [this.settings.quarantineFolder, this.settings.reportFolder].filter(Boolean).map((p) => `${p.replace(/\/+$/, '')}/`);
    return Array.from(new Set([...DEFAULT_IGNORE, ...extra, ...this.settings.ignoredPaths]));
  }

  auditOptions() {
    return { ignore: this.ignoreList(), oversizedMb: this.settings.oversizedMb, syncCapGb: this.settings.syncCapGb };
  }

  fileFor(path) {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  }

  async scan() {
    const vault = this.app.vault;
    const files = vault.getFiles();
    const byPath = new Map(files.map((f) => [f.path, f]));
    return auditVault({
      files: files.map((f) => ({ path: f.path, size: f.stat.size })),
      readText: (p) => vault.cachedRead(byPath.get(p)),
      readBytes: (p) => vault.readBinary(byPath.get(p)),
      yieldFn: () => new Promise((resolve) => { window.setTimeout(resolve, 0); }),
    }, this.auditOptions());
  }

  async readNotes() {
    const notes = new Map();
    for (const f of this.app.vault.getFiles()) if (isNoteSource(f.path)) notes.set(f.path, await this.app.vault.read(f));
    return notes;
  }

  // A folder setting that leaves the vault or points at vault metadata falls back to the default.
  quarantineRoot() { return isUsableFolder(this.settings.quarantineFolder) ? this.settings.quarantineFolder : QUARANTINE_ROOT; }

  reportRoot() { return isUsableFolder(this.settings.reportFolder) ? this.settings.reportFolder : DEFAULT_SETTINGS.reportFolder; }

  fileList() { return this.app.vault.getFiles().map((f) => ({ path: f.path, size: f.stat.size })); }

  async runScan() {
    new Notice('Scanning attachments...');
    try {
      this.lastReport = await this.scan();
      new AuditModal(this.app, this, this.lastReport).open();
    } catch (err) {
      new Notice(`Scan failed: ${err && err.message ? err.message : err}`);
    }
  }

  async copySummary() {
    try {
      const report = await this.scan();
      await navigator.clipboard.writeText(summaryLines(report.summary).join('\n'));
      new Notice('Audit summary copied.');
    } catch (err) {
      new Notice(`Could not copy the summary: ${err && err.message ? err.message : err}`);
    }
  }

  gate(feature) {
    const a = this.access(feature);
    if (!a.allowed) new Notice(`${a.reason} Open the plugin settings to add a license key.`);
    return a.allowed;
  }

  async previewQuarantine() {
    if (!this.gate('quarantine-orphans')) return;
    const report = await this.scan();
    if (!report.orphans.length) { new Notice('No orphan attachments found.'); return; }
    const selected = new Set(report.orphans.slice(0, 500).map((o) => o.path));
    const sizes = Object.fromEntries(report.orphans.map((o) => [o.path, o.size]));
    new PlanModal(this.app, {
      title: 'Preview orphan quarantine',
      intro: 'Nothing changes until you confirm. Files move to the quarantine folder and can be restored.',
      confirmText: 'Move to quarantine',
      renderItems: (el, refresh) => {
        for (const o of report.orphans.slice(0, 500)) {
          new Setting(el).setName(o.path).setDesc(formatBytes(o.size)).addToggle((t) => t.setValue(true).onChange((v) => { if (v) selected.add(o.path); else selected.delete(o.path); refresh(); }));
        }
        if (report.orphans.length > 500) line(el, `${report.orphans.length - 500} more orphans are not shown and will not be moved in this batch.`);
      },
      summary: () => [`${selected.size} files, ${formatBytes(Array.from(selected).reduce((n, p) => n + (sizes[p] || 0), 0))} will move.`],
      onConfirm: async () => {
        const plan = planQuarantine({ paths: Array.from(selected), stamp: formatStamp(Date.now()), root: this.quarantineRoot(), sizes });
        await this.executePlan(plan.folder, plan.moves, [], 'orphan');
      },
    }).open();
  }

  async previewDedup() {
    if (!this.gate('dedupe-duplicates')) return;
    const report = await this.scan();
    if (!report.duplicates.length) { new Notice('No duplicate attachments found.'); return; }
    const notes = await this.readNotes();
    const files = this.fileList();
    const groups = report.duplicates.slice(0, 200);
    const enabled = new Set(groups.map((g) => g.hash));
    const choice = {};
    let plan = null;
    const compute = () => {
      plan = planDedup({ groups: groups.filter((g) => enabled.has(g.hash)), notes, files, canonicalChoice: choice, options: this.auditOptions() });
    };
    compute();
    new PlanModal(this.app, {
      title: 'Preview duplicate cleanup',
      intro: 'Links in your notes are re-pointed to the kept copy first, then redundant copies move to quarantine.',
      confirmText: 'Clean up duplicates',
      renderItems: (el, refresh) => {
        for (const g of groups) {
          new Setting(el).setName(`${g.files.length} identical copies, ${formatBytes(g.size)} each`).setDesc('Choose the copy to keep.')
            .addDropdown((d) => { for (const p of g.files) d.addOption(p, p); d.setValue(g.canonical).onChange((v) => { choice[g.hash] = v; compute(); refresh(); }); })
            .addToggle((t) => t.setValue(true).onChange((v) => { if (v) enabled.add(g.hash); else enabled.delete(g.hash); compute(); refresh(); }));
        }
      },
      summary: () => [
        `${plan.removals.length} copies (${formatBytes(plan.reclaimableBytes)}) will move to quarantine; ${plan.rewrites.length} notes will be updated.`,
        ...plan.skipped.slice(0, 5).map((s) => `Kept ${s.path}: ${s.reason.replace(/-/g, ' ')}.`),
      ],
      onConfirm: async () => {
        compute();
        const records = [];
        const folder = `${this.quarantineRoot()}/${formatStamp(Date.now())}`;
        const moves = plan.removals.map((r) => ({ from: r.path, to: `${folder}/${r.path}`, size: r.size, reason: 'duplicate' }));
        const ok = await this.rewriteNotes(plan.rewrites.map((r) => r.note), (n) => plan.transformFor(n), records, folder, moves);
        if (ok) await this.executePlan(folder, moves, records, 'duplicate');
      },
    }).open();
  }

  async previewRelink() {
    if (!this.gate('relink-broken-embeds')) return;
    const notes = await this.readNotes();
    const plan = planRelink({ notes, files: this.fileList(), options: this.auditOptions() });
    if (!plan.rewrites.length) { new Notice(`No broken embeds with a single matching file. ${plan.skipped.length} left for you to review.`); return; }
    new PlanModal(this.app, {
      title: 'Preview broken embed fixes',
      intro: 'Only links whose file name matches exactly one file elsewhere in the vault are changed.',
      confirmText: 'Fix links',
      renderItems: (el) => {
        for (const r of plan.rewrites.slice(0, 200)) for (const d of r.details.slice(0, 5)) line(el, `${r.note}:${d.line}  ${d.before}  ->  ${d.after}`);
      },
      summary: () => [`${plan.rewrites.reduce((n, r) => n + r.changes, 0)} links in ${plan.rewrites.length} notes will change; ${plan.skipped.length} left unchanged.`],
      onConfirm: async () => {
        const records = [];
        const folder = `${this.quarantineRoot()}/${formatStamp(Date.now())}`;
        await this.rewriteNotes(plan.rewrites.map((r) => r.note), (n) => plan.transformFor(n), records, folder, []);
        new Notice(`Fixed links in ${records.length} notes. Restore quarantined files can undo this batch.`);
      },
    }).open();
  }

  async ensureDir(path) {
    const adapter = this.app.vault.adapter;
    let cur = '';
    for (const part of normalizePath(path).split('/')) {
      cur = cur ? `${cur}/${part}` : part;
      if (!(await adapter.exists(cur))) await adapter.mkdir(cur);
    }
  }

  async writeManifest(folder, moves, records) {
    const stamp = folder.slice(folder.lastIndexOf('/') + 1);
    const manifest = buildManifest({ stamp, root: this.quarantineRoot(), moves, rewrites: records, createdAt: new Date().toISOString() });
    await this.ensureDir(folder);
    await this.app.vault.adapter.write(`${folder}/${MANIFEST_NAME}`, JSON.stringify(manifest, null, 2));
  }

  // Rewrites notes through Vault.process so edits made since the plan was built are never lost.
  async rewriteNotes(notePaths, transformFor, records, folder, plannedMoves) {
    for (const path of notePaths) {
      const file = this.fileFor(path);
      if (!file) { new Notice(`Stopped: ${path} no longer exists. Nothing was moved.`); return false; }
      let before = '';
      let after = '';
      try {
        await this.app.vault.process(file, (current) => { before = current; after = transformFor(path)(current); return after; });
      } catch (err) {
        new Notice(`Stopped at ${path}: ${err && err.message ? err.message : err}. Nothing was moved.`);
        return false;
      }
      if (before !== after) { records.push(rewriteRecord(path, before, after)); await this.writeManifest(folder, plannedMoves, records); }
    }
    return true;
  }

  async executePlan(folder, moves, records, reason) {
    const adapter = this.app.vault.adapter;
    await this.writeManifest(folder, moves, records);
    const done = [];
    let failed = 0;
    for (const mv of moves) {
      try {
        if (!(await adapter.exists(mv.from)) || (await adapter.exists(mv.to))) { failed += 1; continue; }
        await this.ensureDir(dirname(mv.to));
        await adapter.rename(mv.from, mv.to);
        done.push(mv);
      } catch { failed += 1; }
    }
    await this.writeManifest(folder, done, records);
    new Notice(`Moved ${done.length} ${reason} files to ${folder}${failed ? `; ${failed} skipped` : ''}. Use Restore quarantined files to undo.`);
  }

  async exportReport() {
    if (!this.gate('export-report')) return;
    try {
      const report = await this.scan();
      const stamp = formatStamp(Date.now());
      const folder = normalizePath(this.reportRoot());
      const vault = this.app.vault;
      let cur = '';
      for (const part of folder.split('/')) {
        cur = cur ? `${cur}/${part}` : part;
        if (!vault.getAbstractFileByPath(cur)) await vault.createFolder(cur);
      }
      const names = ['md', 'csv', 'json'];
      let base = `${folder}/Attachment audit ${stamp}`;
      for (let n = 2; names.some((e) => vault.getAbstractFileByPath(`${base}.${e}`)); n += 1) base = `${folder}/Attachment audit ${stamp}-${n}`;
      await vault.create(`${base}.md`, exportMarkdown(report, { generated: stamp }));
      await vault.create(`${base}.csv`, exportCsv(report));
      await vault.create(`${base}.json`, exportJson(report));
      new Notice(`Saved Markdown, CSV and JSON reports to ${folder}.`);
    } catch (err) {
      new Notice(`Could not save the reports: ${err && err.message ? err.message : err}`);
    }
  }

  async openRestore() {
    const adapter = this.app.vault.adapter;
    const root = this.quarantineRoot();
    const batches = [];
    if (await adapter.exists(root)) {
      const listing = await adapter.list(root);
      for (const folder of listing.folders.sort().reverse()) {
        try {
          const manifest = JSON.parse(await adapter.read(`${folder}/${MANIFEST_NAME}`));
          if (validateManifest(manifest) && !manifest.restoredAt) batches.push({ folder, manifest });
        } catch { /* folder without a readable manifest is left alone */ }
      }
    }
    if (!batches.length) { new Notice('No quarantine batches to restore.'); return; }
    new RestoreModal(this.app, this, batches).open();
  }

  async restoreBatch(batch) {
    const adapter = this.app.vault.adapter;
    const present = new Set();
    for (const mv of batch.manifest.moves) {
      if (await adapter.exists(mv.from)) present.add(mv.from);
      if (await adapter.exists(mv.to)) present.add(mv.to);
    }
    const plan = planUndo(batch.manifest, (p) => present.has(p));
    if (!plan.ok) { new Notice('This batch has an invalid manifest and was left alone.'); return; }
    // Files go back first. If any cannot return, notes keep pointing at the kept copies, which still exist.
    let restored = 0;
    let unrestored = plan.skipped.filter((s) => s.reason === 'original-path-occupied').length;
    for (const mv of plan.moves) {
      try {
        await this.ensureDir(dirname(mv.to));
        await adapter.rename(mv.from, mv.to);
        restored += 1;
      } catch { unrestored += 1; }
    }
    let notesRestored = 0;
    let notesSkipped = 0;
    for (const r of plan.restores) {
      const file = unrestored ? null : this.fileFor(r.note);
      if (!file) { notesSkipped += 1; continue; }
      try {
        let changed = false;
        await this.app.vault.process(file, (current) => { const next = r.transform(current); changed = next !== current; return next; });
        if (changed) notesRestored += 1; else notesSkipped += 1;
      } catch { notesSkipped += 1; }
    }
    if (!unrestored) {
      const updated = { ...batch.manifest, restoredAt: new Date().toISOString() };
      await adapter.write(`${batch.folder}/${MANIFEST_NAME}`, JSON.stringify(updated, null, 2));
    }
    new Notice(`Restored ${restored} files and ${notesRestored} notes; ${plan.skipped.length + notesSkipped + (unrestored - plan.skipped.filter((s) => s.reason === 'original-path-occupied').length)} skipped.${unrestored ? ' This batch stays in the list so you can finish it.' : ''}`);
  }
}

class AuditModal extends Modal {
  constructor(app, plugin, report) { super(app); this.plugin = plugin; this.report = report; }

  onOpen() {
    const { contentEl } = this;
    this.setTitle('Attachment audit');
    for (const text of summaryLines(this.report.summary)) line(contentEl, text);
    const list = (name, items, render) => {
      heading(contentEl, name);
      if (!items.length) line(contentEl, 'None found.');
      for (const it of items.slice(0, 100)) contentEl.createEl('div', { text: render(it), cls: 'attachmentguard-row' });
      if (items.length > 100) line(contentEl, `${items.length - 100} more not shown. Export a report for the full list.`);
    };
    list('Orphan attachments', this.report.orphans, (o) => `${o.path} (${formatBytes(o.size)})`);
    list('Broken embeds', this.report.broken, (b) => `${b.source}:${b.line} points to ${b.target}${b.suggestion.paths.length ? ` (try ${b.suggestion.paths[0]})` : ''}`);
    list('Duplicate attachments', this.report.duplicates, (g) => `${g.files.length} copies of ${g.canonical} (${formatBytes(g.size)} each)`);
    list('Oversized attachments', this.report.oversized, (o) => `${o.path} (${formatBytes(o.size)})`);
    heading(contentEl, 'Clean up');
    const act = (name, desc, fn) => new Setting(contentEl).setName(name).setDesc(desc).addButton((b) => b.setButtonText('Preview').onClick(() => { this.close(); void fn(); }));
    act('Quarantine orphans', 'Pro. Move unused files to a reversible quarantine folder.', () => this.plugin.previewQuarantine());
    act('Remove duplicates', 'Pro. Re-point links to one copy and quarantine the rest.', () => this.plugin.previewDedup());
    act('Fix broken embeds', 'Pro. Re-point links to a uniquely named file elsewhere.', () => this.plugin.previewRelink());
  }

  onClose() { this.contentEl.empty(); }
}

class PlanModal extends Modal {
  constructor(app, cfg) { super(app); this.cfg = cfg; }

  onOpen() {
    const { contentEl } = this;
    this.setTitle(this.cfg.title);
    line(contentEl, this.cfg.intro);
    this.summaryEl = contentEl.createDiv({ cls: 'attachmentguard-summary' });
    const items = contentEl.createDiv({ cls: 'attachmentguard-items' });
    this.cfg.renderItems(items, () => this.refresh());
    new Setting(contentEl)
      .addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()))
      .addButton((b) => b.setButtonText(this.cfg.confirmText).setCta().onClick(async () => {
        b.setDisabled(true);
        try { await this.cfg.onConfirm(); } catch (err) { new Notice(`Failed: ${err && err.message ? err.message : err}`); }
        this.close();
      }));
    this.refresh();
  }

  refresh() {
    this.summaryEl.empty();
    for (const text of this.cfg.summary()) line(this.summaryEl, text);
  }

  onClose() { this.contentEl.empty(); }
}

class RestoreModal extends Modal {
  constructor(app, plugin, batches) { super(app); this.plugin = plugin; this.batches = batches; }

  onOpen() {
    this.setTitle('Restore quarantined files');
    for (const batch of this.batches) {
      const m = batch.manifest;
      new Setting(this.contentEl).setName(m.stamp).setDesc(`${m.moves.length} files, ${(m.rewrites || []).length} notes changed.`)
        .addButton((b) => b.setButtonText('Restore').onClick(async () => { b.setDisabled(true); await this.plugin.restoreBatch(batch); this.close(); }));
    }
  }

  onClose() { this.contentEl.empty(); }
}

class AttachmentGuardSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    new Setting(containerEl).setName('Ignored paths').setDesc('One folder or pattern per line. Quarantine, report, trash and configuration folders are always ignored.')
      .addTextArea((t) => t.setValue(s.ignoredPaths.join('\n')).onChange(async (v) => { s.ignoredPaths = v.split('\n').map((x) => x.trim()).filter(Boolean); await this.plugin.saveSettings(); }));
    const num = (name, desc, key) => new Setting(containerEl).setName(name).setDesc(desc)
      .addText((t) => t.setValue(String(s[key])).onChange(async (v) => { const n = Number(v); if (Number.isFinite(n) && n > 0) { s[key] = n; await this.plugin.saveSettings(); } }));
    num('Oversized file threshold in MB', 'Attachments larger than this are listed as oversized.', 'oversizedMb');
    num('Sync storage cap in GB', 'Used to show how much of your sync storage a cleanup frees.', 'syncCapGb');
    const text = (name, desc, key) => new Setting(containerEl).setName(name).setDesc(desc)
      .addText((t) => t.setValue(s[key]).onChange(async (v) => {
        const next = v.trim().replace(/\/+$/, '');
        if (!next) return;
        if (!isUsableFolder(next)) { new Notice('Use a folder inside the vault that is not .obsidian, .git or .trash.'); return; }
        s[key] = next;
        await this.plugin.saveSettings();
      }));
    text('Quarantine folder', 'Where unused files are moved. A folder starting with a dot is hidden from the file explorer.', 'quarantineFolder');
    text('Report folder', 'Where exported reports are saved.', 'reportFolder');

    heading(containerEl, 'Pro license');
    const state = this.plugin.licenseState();
    new Setting(containerEl).setName('License status').setDesc(state.valid ? `Pro active (${state.redactedKey || 'key saved'}).` : 'Free mode. Scanning and restoring are always free.');
    let keyValue = s.licenseKey;
    new Setting(containerEl).setName('License key').setDesc('Checked once with Polar.sh when you press Activate or Re-verify. Pro then works offline for 30 days.')
      .addText((t) => { t.inputEl.type = 'password'; t.setValue(s.licenseKey).onChange((v) => { keyValue = v.trim(); }); })
      .addButton((b) => b.setButtonText('Activate').setCta().onClick(async () => { await this.activate(keyValue); }))
      .addButton((b) => b.setButtonText('Re-verify').onClick(async () => { await this.activate(s.licenseKey); }))
      .addButton((b) => b.setButtonText('Clear').onClick(async () => { s.licenseKey = ''; await this.plugin.license.clearLicense(); await this.plugin.saveSettings(); this.display(); }));
    new Setting(containerEl).setName('Get Pro').setDesc('One payment of $19, no subscription.')
      .addButton((b) => b.setButtonText('Open checkout').onClick(() => {
        if (isPlaceholderCheckoutUrl(POLAR_CHECKOUT_URL)) { new Notice('Checkout is not available in this build yet.'); return; }
        window.open(POLAR_CHECKOUT_URL, '_blank', 'noopener,noreferrer');
      }));
  }

  async activate(key) {
    const s = this.plugin.settings;
    const result = await this.plugin.license.validateLicenseKey(key);
    if (result.valid) { s.licenseKey = key; await this.plugin.saveSettings(); }
    new Notice(result.message);
    this.display();
  }
}

module.exports = AttachmentGuardPlugin;
module.exports.default = AttachmentGuardPlugin;
