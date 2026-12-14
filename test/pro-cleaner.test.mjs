import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, vaultInput, fileList, notesOf } from './helpers.mjs';

const aud = loadModule('core/media-auditor.js');
const pro = loadModule('core/pro-cleaner.js');
const { extractReferences } = loadModule('core/link-extractor.js');

async function planFor(files, canonicalChoice = {}) {
  const report = await aud.auditVault(vaultInput(files));
  const plan = pro.planDedup({ groups: report.duplicates, notes: notesOf(files), files: fileList(files), canonicalChoice });
  return { report, plan };
}

test('quarantine plan mirrors paths under a stamped folder and never deletes', () => {
  const stamp = pro.formatStamp(Date.UTC(2026, 11, 14, 9, 5, 7));
  assert.equal(stamp, '20261214-090507');
  const plan = pro.planQuarantine({ paths: ['img/a.png', 'b.pdf'], stamp, sizes: { 'img/a.png': 10 } });
  assert.deepEqual(plan.moves.map((m) => [m.from, m.to]), [['img/a.png', '.attachmentguard-quarantine/20261214-090507/img/a.png'], ['b.pdf', '.attachmentguard-quarantine/20261214-090507/b.pdf']]);
  assert.equal(plan.manifestPath, '.attachmentguard-quarantine/20261214-090507/undo-manifest.json');
  assert.equal(plan.manifest.moves[0].size, 10);
});

test('quarantine refuses notes, traversal, duplicates and quarantined files', () => {
  const plan = pro.planQuarantine({ paths: ['note.md', '../evil.png', 'a.png', 'a.png', '/abs.png', 'x.canvas', '.attachmentguard-quarantine/s/a.png', 'C:/w.png'], stamp: 's1' });
  assert.deepEqual(plan.moves.map((m) => m.from), ['a.png']);
  assert.equal(plan.skipped.length, 7);
  assert.equal(plan.skipped.find((s) => s.path === 'note.md').reason, 'not-an-attachment');
});

test('dedupe keeps the shortest path and rewrites every link style to it', async () => {
  const files = {
    'n/a.md': '![[pic.png|300]]\r\n![[deep/dir/pic.png#page=2|Alias]]\r\n![t](../deep/dir/pic.png "title")\r\n<img src="../deep/dir/pic.png">\r\n---\r\n',
    'pic.png': 'IMG', 'deep/dir/pic.png': 'IMG',
  };
  const { plan } = await planFor(files);
  assert.deepEqual(plan.removals.map((r) => [r.path, r.canonical]), [['deep/dir/pic.png', 'pic.png']]);
  const out = plan.rewrittenContent.get('n/a.md');
  assert.equal(out, '![[pic.png|300]]\r\n![[pic.png#page=2|Alias]]\r\n![t](../pic.png "title")\r\n<img src="../pic.png">\r\n---\r\n');
  assert.equal(plan.skipped.length, 0);
  assert.equal(plan.reclaimableBytes, 3);
});

test('dedupe never rewrites fenced code, inline code or unrelated notes', async () => {
  const code = '```md\n![[x/y/p.png]]\n```\nand `![](x/y/p.png)`';
  const files = { 'n.md': `${code}\n![[x/y/p.png]]`, 'other.md': 'nothing here', 'p.png': 'Q', 'x/y/p.png': 'Q' };
  const { plan } = await planFor(files);
  assert.equal(plan.rewrittenContent.get('n.md'), `${code}\n![[p.png]]`);
  assert.equal(plan.rewrittenContent.has('other.md'), false);
  assert.equal(plan.rewrites.length, 1);
});

test('a user-chosen kept copy overrides the default', async () => {
  const files = { 'n.md': '![[b/p.png]]', 'a/p.png': 'Z', 'b/p.png': 'Z' };
  const first = await planFor(files);
  const hash = first.report.duplicates[0].hash;
  assert.equal(first.plan.removals[0].canonical, 'b/p.png');
  assert.equal(first.plan.rewrites.length, 0);
  const chosen = await planFor(files, { [hash]: 'a/p.png' });
  assert.deepEqual(chosen.plan.removals.map((r) => [r.path, r.canonical]), [['b/p.png', 'a/p.png']]);
  assert.equal(chosen.plan.rewrittenContent.get('n.md'), '![[a/p.png]]');
});

test('a copy linked ambiguously with different content is kept', async () => {
  const files = { 'n.md': '![[pic.png]]', 'a/pic.png': 'ONE', 'b/pic.png': 'ONE', 'c/pic.png': 'TWO' };
  const { plan } = await planFor(files);
  assert.equal(plan.removals.length, 0);
  assert.equal(plan.skipped[0].reason, 'ambiguous-link-to-different-files');
});

test('a copy referenced from a canvas is kept (canvas files are not rewritten)', async () => {
  const files = { 'b.canvas': JSON.stringify({ nodes: [{ type: 'file', file: 'zzzz/p.png' }] }), 'a/p.png': 'Z', 'zzzz/p.png': 'Z' };
  const { plan } = await planFor(files);
  assert.equal(plan.removals.length, 0);
  assert.equal(plan.skipped[0].reason, 'referenced-from-canvas');
});

test('after the plan no link points at a removed copy', async () => {
  const files = { 'n.md': '![](p%20q.png) ![[z/p q.png]] [[a/p q.png]] ![x](<z/p q.png>)', 'p q.png': 'D', 'a/p q.png': 'D', 'z/p q.png': 'D' };
  const { plan } = await planFor(files);
  const removed = new Set(plan.removals.map((r) => r.path));
  const survivors = fileList(files).map((f) => f.path).filter((p) => !removed.has(p));
  const { buildIndex, resolveRef } = loadModule('core/resolver.js');
  const idx = buildIndex(survivors);
  for (const ref of extractReferences(plan.rewrittenContent.get('n.md'))) assert.equal(resolveRef(ref, 'n.md', idx).paths.length >= 1, true, ref.target);
});

test('the note transform uses the latest content, not a stale copy', async () => {
  const files = { 'n.md': '![[x/p.png]]', 'p.png': 'Z', 'x/p.png': 'Z' };
  const { plan } = await planFor(files);
  const edited = 'user typed this\n![[x/p.png]]\nand this ![[x/p.png|50]]';
  assert.equal(plan.transformFor('n.md')(edited), 'user typed this\n![[p.png]]\nand this ![[p.png|50]]');
  assert.equal(plan.transformFor('n.md')('no links left'), 'no links left');
});

test('relink fixes a missing embed only when exactly one file has the name', async () => {
  const files = { 'n.md': '![](old/dir/one.png)\n![[old/two.png]]\n![[old/three.png]]', 'new/one.png': '1', 'x/two.png': '2', 'y/two.png': '2b' };
  const plan = pro.planRelink({ notes: notesOf(files), files: fileList(files) });
  assert.equal(plan.rewrittenContent.get('n.md'), '![](new/one.png)\n![[old/two.png]]\n![[old/three.png]]');
  assert.deepEqual(plan.skipped.map((s) => [s.target, s.reason]), [['old/two.png', 'several-possible-files'], ['old/three.png', 'no-matching-file']]);
  assert.equal(plan.transformFor('n.md')('![[old/dir/one.png|40]]'), '![[new/one.png|40]]');
});

test('undo restores a file only if its original path is free and the copy exists', () => {
  const manifest = pro.buildManifest({ stamp: 's1', moves: [{ from: 'a.png', to: '.attachmentguard-quarantine/s1/a.png' }, { from: 'b.png', to: '.attachmentguard-quarantine/s1/b.png' }, { from: 'c.png', to: '.attachmentguard-quarantine/s1/c.png' }], rewrites: [], createdAt: 'x' });
  const present = new Set(['.attachmentguard-quarantine/s1/a.png', '.attachmentguard-quarantine/s1/b.png', 'b.png']);
  const plan = pro.planUndo(manifest, (p) => present.has(p));
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.moves, [{ from: '.attachmentguard-quarantine/s1/a.png', to: 'a.png' }]);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['original-path-occupied', 'missing-in-quarantine']);
});

test('undo restores a rewritten note only if it still matches the batch output', () => {
  const before = 'see ![[x/p.png]]\r\n';
  const after = 'see ![[p.png]]\r\n';
  const record = pro.rewriteRecord('n.md', before, after);
  const manifest = pro.buildManifest({ stamp: 's1', moves: [], rewrites: [record], createdAt: 'x' });
  const plan = pro.planUndo(manifest, () => true);
  assert.equal(plan.restores[0].transform(after), before);
  assert.equal(plan.restores[0].transform(`${after}user edit`), `${after}user edit`);
});

test('manifests with traversal, absolute or foreign paths are rejected', () => {
  const ok = { tool: 'AttachmentGuard', format: 1, root: '.attachmentguard-quarantine', moves: [{ from: 'a.png', to: '.attachmentguard-quarantine/s/a.png' }], rewrites: [] };
  assert.equal(pro.validateManifest(ok), true);
  for (const bad of [
    { ...ok, moves: [{ from: '../a.png', to: '.attachmentguard-quarantine/s/a.png' }] },
    { ...ok, moves: [{ from: 'a.png', to: 'elsewhere/a.png' }] },
    { ...ok, moves: [{ from: '/etc/a.png', to: '.attachmentguard-quarantine/s/a.png' }] },
    { ...ok, root: '../x' }, { ...ok, tool: 'other' }, null,
  ]) assert.equal(pro.validateManifest(bad), false);
  assert.equal(pro.planUndo({ ...ok, moves: [{ from: '../a', to: 'x' }] }, () => true).ok, false);
});

test('vault metadata folders and control characters are never quarantined', () => {
  const plan = pro.planQuarantine({ paths: ['.obsidian/themes/bg.png', '.GIT/x.png', 'a/.trash/y.png', 'assets/a\0b.png', 'assets/line\nbreak.png', './a.png', 'ok.png'], stamp: 's1' });
  assert.deepEqual(plan.moves.map((m) => m.from), ['ok.png']);
  assert.equal(pro.isSafeVaultPath('a\x7f.png'), false);
  assert.equal(pro.isProtectedVaultPath('.Obsidian/app.json'), true);
  assert.equal(pro.planQuarantine({ paths: ['a.png'], stamp: 's', root: '.obsidian/x' }).folder, '.attachmentguard-quarantine/s');
});

test('a manifest with a non-list rewrites field, metadata paths or NUL bytes is invalid', () => {
  const good = { tool: 'AttachmentGuard', format: 1, root: 'q', moves: [{ from: 'a.png', to: 'q/s/a.png' }], rewrites: [{ note: 'n.md', before: 'x', afterHash: 'h' }] };
  assert.equal(pro.validateManifest(good), true);
  const bad = (o) => assert.equal(pro.validateManifest({ ...good, ...o }), false, JSON.stringify(o));
  bad({ rewrites: {} }); bad({ rewrites: 'x' }); bad({ root: '.obsidian' });
  bad({ moves: [{ from: '.obsidian/app.json', to: 'q/s/app.json' }] }); bad({ moves: [{ from: 'a\0.png', to: 'q/s/a.png' }] });
  bad({ rewrites: [{ note: 'n.canvas', before: 'x', afterHash: 'h' }] }); bad({ rewrites: [{ note: '.obsidian/n.md', before: 'x', afterHash: 'h' }] });
  assert.equal(pro.validateManifest({ ...good, rewrites: undefined }), true);
});

test('dedup never leaves a broken link when the kept copy has # in its name', async () => {
  const files = { 'n.md': '![[old/fig1.png]] ![a](old/fig1.png) <img src="old/fig1.png">', 'keep/fig#1.png': 'IMG', 'old/fig1.png': 'IMG' };
  const { plan } = await planFor(files, { [(await aud.auditVault(vaultInput(files))).duplicates[0].hash]: 'keep/fig#1.png' });
  assert.deepEqual(plan.removals.map((r) => r.path), []);
  assert.deepEqual(plan.skipped.map((s) => [s.path, s.reason]), [['old/fig1.png', 'could-not-repoint-link']]);
  const md = await planFor({ 'n.md': '![a](old/fig1.png)', 'keep/fig#1.png': 'IMG', 'old/fig1.png': 'IMG' }, {});
  assert.ok(md.plan.rewrites.length === 0 || md.plan.rewrittenContent.get('n.md').includes('fig%231.png'));
});

test('front matter references keep their copy and are never rewritten by dedup or relink', async () => {
  const files = { 'n.md': '---\ncover: old/p.png\n---\nbody', 'p.png': 'IMG', 'old/p.png': 'IMG', 'm.md': '---\nbanner: gone.png\n---\n', 'x/gone.png': 'G' };
  const { plan } = await planFor(files, {});
  assert.deepEqual(plan.skipped.map((s) => [s.path, s.reason]), [['old/p.png', 'referenced-from-frontmatter']]);
  assert.equal(plan.rewrites.length, 0);
  assert.equal(pro.planRelink({ notes: notesOf(files), files: fileList(files) }).rewrites.length, 0);
});
