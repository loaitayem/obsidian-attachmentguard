import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT, SRC, makeObsidian, makeVault, enc } from './helpers.mjs';
import { bundle } from '../scripts/build.mjs';

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const srcFiles = walk(SRC);
const srcText = srcFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const bundleText = read('main.js');
// Forbidden names are assembled from parts so this file stays clean under the same scan.
const bad = (...parts) => new RegExp(parts.join(''));

test('manifest has the exact required fields and values', () => {
  assert.deepEqual(Object.keys(manifest).sort(), ['author', 'description', 'id', 'isDesktopOnly', 'minAppVersion', 'name', 'version']);
  assert.equal(manifest.id, 'attachmentguard-vault-cleaner');
  assert.equal(manifest.name, 'AttachmentGuard');
  assert.equal(manifest.version, '1.0.0');
  assert.equal(manifest.minAppVersion, '1.5.1');
  assert.equal(manifest.isDesktopOnly, false);
});

test('manifest text follows the review rules: short, ends with a period, no app name', () => {
  assert.ok(manifest.description.length <= 250);
  assert.ok(manifest.description.endsWith('.'));
  assert.doesNotMatch(manifest.description, /obsidian/i);
  assert.doesNotMatch(manifest.name, /obsidian|plugin/i);
  assert.doesNotMatch(manifest.id, /obsidian/i);
  assert.match(manifest.id, /^[a-z0-9-]+$/);
});

test('versions.json and package.json agree with the manifest and carry no dependencies', () => {
  assert.deepEqual(JSON.parse(read('versions.json')), { [manifest.version]: manifest.minAppVersion });
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, manifest.version);
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, {});
  assert.equal(fs.existsSync(path.join(ROOT, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'package-lock.json')), false);
});

test('license file is ours', () => assert.match(read('LICENSE'), /^Free to use, not to resell/));

test('no banned DOM or code-execution APIs anywhere in source or the bundle', () => {
  const banned = [bad('inner', 'HTML'), bad('outer', 'HTML'), bad('insertAdjacent', 'HTML'), bad('ev', 'al\\('), bad('new ', 'Function'), bad('child_', 'process'), bad('document\\.', 'write'), bad('\\bv', 'ar '), bad('console', '\\.'), bad('\\.style', '\\.'), bad('set', 'Attribute\\(.style')];
  for (const re of banned) {
    assert.doesNotMatch(srcText, re, `source: ${re}`);
    assert.doesNotMatch(bundleText, re, `bundle: ${re}`);
  }
});

test('notes are only ever written through the atomic process call', () => {
  assert.doesNotMatch(srcText, bad('vault\\.', 'modify'));
  assert.doesNotMatch(srcText, bad('\\.', 'modify\\('));
  assert.doesNotMatch(bundleText, bad('vault\\.', 'modify'));
  assert.match(srcText, /vault\.process\(/);
});

test('the bundle needs no Node built-ins, so it loads on mobile', () => {
  const externals = bundleText.match(/require\((['"])([^'"]+)\1\)/g) || [];
  for (const call of externals) assert.match(call, /require\((['"])(\.\/|obsidian)/, `unexpected ${call}`);
  assert.doesNotMatch(bundleText, /require\((['"])(?:node:)?(?:fs|path|crypto|os|http|https|net|zlib|stream|util|buffer|electron)\1\)/);
  assert.doesNotMatch(bundleText, /\bBuffer\b|__dirname|process\.(?:env|platform|cwd)/);
  assert.equal(bundleText.split("require('obsidian')").length - 1, 2);
});

test('only the settings tab uses headings, via setHeading, never a settings or options title', () => {
  assert.doesNotMatch(srcText, /createEl\(\s*['"]h[1-6]['"]/);
  assert.doesNotMatch(srcText, /<h[1-6]/);
  const titles = [...srcText.matchAll(/(?:heading\([a-zA-Z]+,\s*|setName\()'([^']+)'/g)].map((m) => m[1]);
  assert.ok(titles.length >= 5);
  assert.doesNotMatch(titles.join('\n'), /\b(settings?|options?)\b/i);
});

test('user-facing names are sentence case', () => {
  const allowed = new Set(['MB', 'GB', 'Pro', 'CSV', 'JSON']);
  const names = [
    ...srcText.matchAll(/setName\('([^']+)'\)/g), ...srcText.matchAll(/heading\([a-zA-Z]+,\s*'([^']+)'\)/g),
    ...srcText.matchAll(/name: '([^']+)'/g), ...srcText.matchAll(/(?:num|text|act)\('([^']+)'/g), ...srcText.matchAll(/title: '([^']+)'/g), ...srcText.matchAll(/list\('([^']+)'/g),
  ].map((m) => m[1]);
  assert.ok(names.length >= 20);
  for (const name of names) {
    const words = name.replace(/[.,]/g, '').split(' ');
    assert.match(words[0], /^[A-Z]/, name);
    for (const w of words.slice(1)) assert.ok(!/^[A-Z]/.test(w) || allowed.has(w), `${name}: ${w}`);
  }
});

test('commands have unique plain ids, no plugin name, and no default hotkeys', () => {
  const ids = [...srcText.matchAll(/addCommand\(\{ id: '([^']+)', name: '([^']+)'/g)];
  assert.equal(ids.length, 7);
  assert.equal(new Set(ids.map((m) => m[1])).size, 7);
  for (const [, id, name] of ids) {
    assert.match(id, /^[a-z]+(-[a-z]+)*$/);
    assert.doesNotMatch(`${id} ${name}`, /attachmentguard/i);
  }
  assert.doesNotMatch(srcText, /hotkeys\s*:/);
});

test('styles use theme variables only, with no hard-coded colors', () => {
  const css = read('styles.css');
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  assert.match(css, /var\(--/);
  assert.doesNotMatch(css, /!important/);
});

test('build is deterministic: three builds are byte-identical and match the committed main.js', () => {
  const a = bundle();
  const b = bundle();
  const c = bundle();
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(a, bundleText);
  assert.doesNotMatch(a, /\d{4}-\d{2}-\d{2}T\d{2}:/);
  assert.ok(a.startsWith("'use strict';"));
});

test('project folder stays small and ships no dependency tree', () => {
  const all = walk(ROOT).filter((f) => !path.relative(ROOT, f).startsWith(`.git${path.sep}`)); // a clone's own data is not part of the plugin
  const bytes = all.reduce((n, f) => n + fs.statSync(f).size, 0);
  assert.ok(bytes < 300 * 1024, `${bytes} bytes`);
  assert.equal(all.some((f) => f.includes(`${path.sep}node_modules${path.sep}`)), false);
});

test('no internal tooling names, personal paths, secrets or build-host details in any shipped file', () => {
  const terms = [['/Users/', 'loai'], ['Fabroq', '-Colony'], ['\\bTOW', 'ER\\b'], ['rev', 'b-'], ['claude', '4'], ['\\bgr', 'ok\\b'], ['anti', 'gravity'], ['sk', '_live'], ['sk', '_test']].map((p) => new RegExp(p.join(''), 'i'));
  for (const file of walk(ROOT)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const re of terms) assert.doesNotMatch(text, re, `${path.relative(ROOT, file)} ${re}`);
  }
});

test('README discloses price, the single network call, offline behaviour and the safety model', () => {
  const md = read('README.md');
  assert.match(md, /\$19/);
  assert.match(md, /https:\/\/api\.polar\.sh\/v1\/customer-portal\/license-keys\/validate/);
  assert.match(md, /no telemetry/i);
  assert.match(md, /30 days/);
  assert.match(md, /quarantine/i);
  assert.match(md, /never delete/i);
  assert.match(md, /Polar/);
  assert.match(md, /not to resell/);
});

test('POLAR-SETUP names the same placeholder constants that the source fails closed on', () => {
  const setup = read('POLAR-SETUP.md');
  const lic = fs.readFileSync(path.join(SRC, 'polar-license.js'), 'utf8');
  for (const name of ['REPLACE_WITH_POLAR_ORG_ID', 'REPLACE_WITH_POLAR_CHECKOUT_URL']) {
    assert.ok(setup.includes(name), name);
    assert.ok(lic.includes(`'${name}'`), name);
  }
  assert.match(setup, /npm run build/);
});

// ---- runtime: run the real bundle against an in-memory vault ----
function boot(files, { pro = false } = {}) {
  const { mock, log } = makeObsidian();
  const mod = { exports: {} };
  vm.runInThisContext(`(function (module, exports, require) {${bundleText}\n})`, { filename: 'main.js' })(mod, mod.exports, (r) => { assert.equal(r, 'obsidian'); return mock; });
  const Plugin = mod.exports;
  const v = makeVault(files, mock.TFile);
  const app = { vault: v.vault, workspace: { onLayoutReady: (cb) => cb() } };
  const plugin = new Plugin(app);
  return { plugin, log, v, mock, pro };
}

async function enablePro(plugin) {
  const ORG = '123e4567-e89b-42d3-a456-426614174000';
  plugin.license.organizationId = ORG;
  plugin.license.requestUrl = async () => ({ status: 200, json: { id: 'lic', status: 'granted' } });
  const res = await plugin.license.validateLicenseKey('AGPRO-TEST-KEY-0001');
  assert.equal(res.valid, true);
  plugin.settings.licenseKey = 'AGPRO-TEST-KEY-0001';
}

test('runtime: onload registers seven commands and one settings tab, and makes no network call', async () => {
  const { plugin, log } = boot({});
  await plugin.onload();
  assert.equal(log.commands.length, 7);
  assert.equal(log.tabs.length, 1);
  assert.equal(log.requests.length, 0);
});

test('runtime: the settings tab has a single Pro license heading made with setHeading', async () => {
  const { plugin, log } = boot({});
  await plugin.onload();
  log.tabs[0].display();
  assert.deepEqual(log.headings, ['Pro license']);
  assert.equal(log.requests.length, 0);
});

test('runtime: pro commands are refused in free mode without touching the vault', async () => {
  const { plugin, log, v } = boot({ 'n.md': '![[a.png]]', 'a.png': 'A', 'o.png': 'O' });
  await plugin.onload();
  for (const c of log.commands.filter((c) => /quarantine|duplicate|embed|export/.test(c.id))) c.callback();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(log.notices.filter((n) => /Pro license key/.test(n)).length, 4);
  assert.equal(v.calls.length, 0);
});

test('runtime: free scan opens the audit window with exact counts and zero writes', async () => {
  const { plugin, log, v } = boot({ 'n.md': '![[a.png]] ![](gone.png)', 'a.png': 'A', 'o.png': 'O', 'd.png': 'A' });
  await plugin.onload();
  log.commands.find((c) => c.id === 'scan-attachments').callback();
  await new Promise((r) => setTimeout(r, 30));
  const report = plugin.lastReport;
  assert.equal(report.summary.orphanCount, 2);
  assert.equal(report.summary.brokenCount, 1);
  assert.equal(report.summary.duplicateGroups, 1);
  assert.equal(log.modals.length, 1);
  assert.equal(v.calls.length, 0);
});

test('runtime: with Pro, duplicate cleanup rewrites notes via process, quarantines the copy, then undo restores everything byte for byte', async () => {
  const note = 'intro\r\n![[old/p.png|300]]\r\n```\r\n![[old/p.png]]\r\n```\r\n';
  const files = { 'n.md': note, 'p.png': 'IMG', 'old/p.png': 'IMG' };
  const { plugin, log, v } = boot(files);
  await plugin.onload();
  await enablePro(plugin);
  await plugin.previewDedup();
  const modal = log.modals[log.modals.length - 1];
  assert.equal(modal.title, 'Preview duplicate cleanup');
  const confirm = log.buttons.find((b) => b.text === 'Clean up duplicates');
  await confirm.click();
  assert.equal(v.text('n.md'), 'intro\r\n![[p.png|300]]\r\n```\r\n![[old/p.png]]\r\n```\r\n');
  assert.equal(v.fs.has('old/p.png'), false);
  const stamped = Array.from(v.fs.keys()).filter((k) => k.startsWith('.attachmentguard-quarantine/'));
  assert.equal(stamped.length, 2);
  assert.ok(stamped.some((k) => k.endsWith('/old/p.png')));
  const manifestPath = stamped.find((k) => k.endsWith('undo-manifest.json'));
  const written = JSON.parse(v.text(manifestPath));
  assert.equal(written.moves.length, 1);
  assert.equal(written.rewrites.length, 1);
  assert.ok(v.calls.some((c) => c[0] === 'process' && c[1] === 'n.md'));
  assert.equal(v.calls.some((c) => c[0] === 'rename' && !c[2].startsWith('.attachmentguard-quarantine/')), false);

  await plugin.openRestore();
  const restoreModal = log.modals[log.modals.length - 1];
  assert.equal(restoreModal.title, 'Restore quarantined files');
  await log.buttons.find((b) => b.text === 'Restore').click();
  assert.equal(v.text('n.md'), note);
  assert.equal(v.text('old/p.png'), 'IMG');
  assert.equal(v.fs.has('.attachmentguard-quarantine/' + stamped[0].split('/')[1] + '/old/p.png'), false);
});

test('runtime: orphan quarantine moves only attachments and a second restore finds nothing left to undo', async () => {
  const { plugin, log, v } = boot({ 'n.md': '![[used.png]]', 'used.png': 'U', 'lonely.png': 'L', 'sub/lonely.pdf': 'P' });
  await plugin.onload();
  await enablePro(plugin);
  await plugin.previewQuarantine();
  await log.buttons.find((b) => b.text === 'Move to quarantine').click();
  assert.equal(v.fs.has('n.md') && v.fs.has('used.png'), true);
  assert.equal(v.fs.has('lonely.png') || v.fs.has('sub/lonely.pdf'), false);
  assert.equal(Array.from(v.fs.keys()).filter((k) => k.startsWith('.attachmentguard-quarantine/') && !k.endsWith('.json')).length, 2);
  await plugin.openRestore();
  await log.buttons.find((b) => b.text === 'Restore').click();
  assert.equal(v.fs.has('lonely.png') && v.fs.has('sub/lonely.pdf'), true);
  log.notices.length = 0;
  await plugin.openRestore();
  assert.deepEqual(log.notices, ['No quarantine batches to restore.']);
});

test('runtime: export writes markdown, csv and json reports into the report folder', async () => {
  const { plugin, v } = boot({ 'n.md': 'x', 'o.png': 'O' });
  await plugin.onload();
  await enablePro(plugin);
  await plugin.exportReport();
  const created = v.calls.filter((c) => c[0] === 'create').map((c) => c[1]);
  assert.equal(created.length, 3);
  assert.deepEqual(created.map((p) => path.extname(p)).sort(), ['.csv', '.json', '.md']);
  assert.ok(created.every((p) => p.startsWith('AttachmentGuard reports/')));
});

async function dedupAndRestore(files, edit) {
  const h = boot(files);
  await h.plugin.onload();
  await enablePro(h.plugin);
  await h.plugin.previewDedup();
  await h.log.buttons.find((b) => b.text === 'Clean up duplicates').click();
  edit(h.v);
  await h.plugin.openRestore();
  await h.log.buttons.find((b) => b.text === 'Restore').click();
  return h;
}

test('runtime: restore counts only notes it really reverted, and a blocked file keeps the batch open', async () => {
  const files = { 'n.md': '![[old/p.png]]\n', 'p.png': 'IMG', 'old/p.png': 'IMG' };
  const edited = await dedupAndRestore(files, (v) => v.fs.set('n.md', enc('![[p.png]]\nedited later\n')));
  assert.equal(edited.v.text('n.md'), '![[p.png]]\nedited later\n');
  assert.match(edited.log.notices.at(-1), /Restored 1 files and 0 notes; 1 skipped/);
  const blocked = await dedupAndRestore(files, (v) => v.fs.set('old/p.png', enc('other')));
  assert.equal(blocked.v.text('n.md'), '![[p.png]]\n');
  assert.equal(blocked.v.text('old/p.png'), 'other');
  assert.match(blocked.log.notices.at(-1), /0 files and 0 notes.*stays in the list/);
  blocked.log.notices.length = 0;
  await blocked.plugin.openRestore();
  assert.equal(blocked.log.notices.length, 0);
});

test('runtime: export creates nested report folders, never overwrites, and reports failures', async () => {
  const { plugin, log, v } = boot({ 'n.md': 'x', 'o.png': 'O' });
  await plugin.onload();
  await enablePro(plugin);
  plugin.settings.reportFolder = 'Reports/AttachmentGuard';
  await plugin.exportReport();
  await plugin.exportReport();
  const created = v.calls.filter((c) => c[0] === 'create').map((c) => c[1]);
  assert.equal(created.length, 6);
  assert.equal(new Set(created).size, 6);
  assert.ok(v.dirs.has('Reports') && v.dirs.has('Reports/AttachmentGuard'));
  plugin.scan = async () => { throw new Error('boom'); };
  await plugin.exportReport();
  assert.match(log.notices.at(-1), /Could not save the reports: boom/);
});

test('runtime: a quarantine folder inside .obsidian or outside the vault is replaced by the default', async () => {
  const { plugin } = boot({});
  await plugin.onload();
  for (const bad of ['.obsidian', '.obsidian/q', '../out', '/abs', 'a/../b', '.GIT']) {
    plugin.settings.quarantineFolder = bad;
    assert.equal(plugin.quarantineRoot(), '.attachmentguard-quarantine', bad);
  }
  plugin.settings.quarantineFolder = 'Archive/q';
  assert.equal(plugin.quarantineRoot(), 'Archive/q');
});
