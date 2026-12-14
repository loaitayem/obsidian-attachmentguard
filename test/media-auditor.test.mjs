import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, vaultInput, enc } from './helpers.mjs';

const aud = loadModule('core/media-auditor.js');

const audit = (files, opts) => aud.auditVault(vaultInput(files), opts);

test('classifies orphans, referenced files and reports the type of each orphan', async () => {
  const r = await audit({ 'n.md': '![[used.png]] [[doc.pdf]]', 'used.png': 'A', 'doc.pdf': 'B', 'lonely.mp3': 'C', 'x.zip': 'DD' });
  assert.deepEqual(r.orphans.map((o) => [o.path, o.type]).sort(), [['lonely.mp3', 'audio'], ['x.zip', 'archive']]);
  assert.equal(r.summary.orphanCount, 2);
  assert.equal(r.summary.attachmentCount, 4);
  assert.equal(r.incoming['used.png'], 1);
});

test('broken embeds carry file, line and an exact-name suggestion when the file moved', async () => {
  const r = await audit({ 'n.md': 'text\n\n![](old/dir/pic.png)\n![[gone.pdf]]', 'new/pic.png': 'A' });
  const moved = r.broken.find((b) => b.target === 'old/dir/pic.png');
  assert.equal(moved.source, 'n.md');
  assert.equal(moved.line, 3);
  assert.deepEqual(moved.suggestion, { kind: 'exact-name', paths: ['new/pic.png'] });
  assert.equal(r.broken.find((b) => b.target === 'gone.pdf').suggestion.kind, 'none');
});

test('a renamed-looking file gets a similar-name suggestion', async () => {
  const r = await audit({ 'n.md': '![[My_Photo.png]]', 'pics/my photo.png': 'A' });
  assert.equal(r.broken[0].suggestion.kind, 'similar-name');
  assert.deepEqual(r.broken[0].suggestion.paths, ['pics/my photo.png']);
});

test('links to missing notes are not reported as broken media', async () => {
  const r = await audit({ 'n.md': '[[Missing note]] [[other.md]] [x](gone.md)' });
  assert.equal(r.broken.length, 0);
});

test('duplicates are grouped by real content hash, not by name or size', async () => {
  const r = await audit({ 'a/one.png': 'SAME', 'b/two.png': 'SAME', 'c/three.png': 'DIFF', 'd/four.png': 'SAME', 'e/five.png': 'xx' });
  assert.equal(r.duplicates.length, 1);
  assert.deepEqual(r.duplicates[0].files, ['a/one.png', 'b/two.png', 'd/four.png']);
  assert.equal(r.duplicates[0].size, 4);
  assert.equal(r.duplicates[0].reclaimableBytes, 8);
  assert.match(r.duplicates[0].hash, /^[0-9a-f]{64}$/);
});

test('canonical copy is the shortest path, then the one notes already use', async () => {
  const r = await audit({ 'n.md': '![[deep/x/b.png]]', 'deep/x/b.png': 'Z', 'aa/b.png': 'Z', 'zz/b.png': 'Z' });
  assert.equal(r.duplicates[0].canonical, 'aa/b.png');
  const tie = await audit({ 'n.md': '![[zz/b.png]]', 'aa/b.png': 'Z', 'zz/b.png': 'Z' });
  assert.equal(tie.duplicates[0].canonical, 'zz/b.png');
});

test('oversized uses a strict megabyte threshold and sorts largest first', async () => {
  const MB = 1048576;
  const r = await audit({ 'n.md': '![[a.png]] ![[b.png]] ![[c.png]]', 'a.png': new Uint8Array(2 * MB), 'b.png': new Uint8Array(2 * MB + 1), 'c.png': new Uint8Array(3 * MB) }, { oversizedMb: 2 });
  assert.deepEqual(r.oversized.map((o) => o.path), ['c.png', 'b.png']);
});

test('reclaimable total counts each file once and converts to a sync-cap percentage', async () => {
  const MB = 1048576;
  const big = new Uint8Array(MB).fill(7);
  const r = await audit({ 'n.md': '![[k/big.png]]', 'k/big.png': big, 'copy/big.png': big, 'o.png': new Uint8Array(MB).fill(9) }, { syncCapGb: 1 });
  assert.equal(r.summary.reclaimableBytes, 2 * MB);
  assert.equal(r.summary.reclaimableMb, 2);
  assert.equal(r.summary.syncCapPercent, 0.2);
});

test('ignore folders and globs hide files from every report but still count their references', async () => {
  const r = await audit({
    'n.md': '![[keep.png]]', 'templates/t.md': '![[tpl.png]] ![](missing.png)', 'tpl.png': 'T', 'keep.png': 'K',
    '.obsidian/plugins/p/icon.png': 'I', '.attachmentguard-quarantine/20260101/x.png': 'Q', 'scratch/tmp1.png': 'S', 'scratch/deep/tmp2.png': 'S',
  }, { ignore: ['.obsidian/', 'templates/', '.attachmentguard-quarantine/', 'scratch/**'] });
  assert.equal(r.orphans.length, 0);
  assert.equal(r.broken.length, 0);
  assert.equal(r.duplicates.length, 0);
  assert.equal(r.summary.attachmentCount, 2);
});

test('basename glob patterns match at any depth', () => {
  const ignored = aud.compileIgnore(['*.tmp', 'drafts/']);
  assert.equal(ignored('a/b/c.tmp'), true);
  assert.equal(ignored('drafts/x.png'), true);
  assert.equal(ignored('mydrafts/x.png'), false);
  assert.equal(ignored('a/c.png'), false);
});

test('canvas files keep their attachments alive and are never attachments themselves', async () => {
  const canvas = JSON.stringify({ nodes: [{ type: 'file', file: 'img/a.png' }] });
  const r = await audit({ 'board.canvas': canvas, 'img/a.png': 'A', 'img/b.png': 'B', 'x.base': '' });
  assert.deepEqual(r.orphans.map((o) => o.path), ['img/b.png']);
});

test('an ambiguous name keeps every candidate alive so nothing is called orphan by mistake', async () => {
  const r = await audit({ 'n.md': '![[pic.png]]', 'a/pic.png': 'ONE', 'b/pic.png': 'TWO' });
  assert.equal(r.orphans.length, 0);
});

test('frontmatter fields and html tags count as references', async () => {
  const r = await audit({ 'n.md': '---\nbanner: b.png\n---\n<img src="h.png">', 'b.png': '1', 'h.png': '2', 'z.png': '3' });
  assert.deepEqual(r.orphans.map((o) => o.path), ['z.png']);
});

test('the audit is deterministic and the auditor makes no network or Node calls', async () => {
  const files = { 'n.md': '![[a.png]]', 'a.png': 'A', 'b.png': 'A' };
  assert.deepEqual(await audit(files), await audit(files));
  const src = (await import('node:fs')).readFileSync(new URL('../src/core/media-auditor.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /requestUrl|fetch\(|XMLHttpRequest|require\('(?:fs|path|crypto|http|https|net)'\)/);
  assert.equal(enc('x').length, 1);
});

test('repeated ** globs are collapsed so ignore matching stays fast', () => {
  const t0 = Date.now();
  const ignored = aud.compileIgnore(['**/**/**/**/**/**/target.png']);
  assert.equal(ignored(`${'a/'.repeat(25)}target.png`), true);
  assert.equal(ignored(`${'a/'.repeat(25)}other.png`), false);
  assert.equal(aud.compileIgnore(['a/**/**'])('a/b/c.png'), true);
  assert.ok(Date.now() - t0 < 50);
});
