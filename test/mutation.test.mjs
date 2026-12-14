import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { loadModule, mutate, readSrc, vaultInput, fileList, notesOf } from './helpers.mjs';

// Each case plants one real defect in a copy of the source (nothing on disk changes) and shows that
// the check passes on the shipped code and FAILS on the broken code.
function kills(name, rel, from, to, check) {
  test(`mutation killer: ${name}`, async () => {
    await check(loadModule(rel));
    const overrides = mutate(rel, from, to);
    assert.notEqual(overrides[rel], readSrc(rel), 'mutant must differ from the source');
    let killed = false;
    try { await check(loadModule(rel, overrides)); } catch { killed = true; }
    assert.equal(killed, true, `mutant survived: ${from} -> ${to}`);
  });
}

// Checks that need other modules load them through a helper bound to the overrides.
function killsWith(name, rel, from, to, check) {
  test(`mutation killer: ${name}`, async () => {
    await check({});
    const overrides = mutate(rel, from, to);
    let killed = false;
    try { await check(overrides); } catch { killed = true; }
    assert.equal(killed, true, `mutant survived: ${from} -> ${to}`);
  });
}

const L = (file, o) => loadModule(file, o);

kills('sha-256 initial hash constant', 'core/sha256.js', '0x6a09e667, 0xbb67ae85', '0x6a09e668, 0xbb67ae85', (m) => {
  assert.equal(m.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

kills('sha-256 padding boundary at 56 bytes', 'core/sha256.js', 'rem < 56 ? 64 : 128', 'rem <= 56 ? 64 : 128', (m) => {
  const b = crypto.randomBytes(56);
  assert.equal(m.sha256Hex(b), crypto.createHash('sha256').update(b).digest('hex'));
});

kills('hmac inner pad constant', 'core/sha256.js', 'ipad[i] = kb ^ 0x36', 'ipad[i] = kb ^ 0x35', (m) => {
  assert.equal(m.hmacSha256Hex(Buffer.alloc(20, 0x0b), 'Hi There'), 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7');
});

kills('tilde fences stop hiding links', 'core/link-extractor.js', '(`{3,}|~{3,})', '(`{3,})', (m) => {
  assert.deepEqual(m.extractReferences('~~~\n![[a.png]]\n~~~').map((r) => r.target), []);
});

kills('inline code stops hiding links', 'core/link-extractor.js', 'if (!inFm && inRanges(ranges, start)) continue;', '', (m) => {
  assert.deepEqual(m.extractReferences('`![[a.png]]`').map((r) => r.target), []);
});

kills('escaped pipe is no longer a separator', 'core/link-extractor.js', "if (pipe > 0 && inner[pipe - 1] === '\\\\') pipe -= 1;", '', (m) => {
  assert.equal(m.extractReferences('![[pic.png\\|300]]')[0].target, 'pic.png');
});

kills('target offset drifts so aliases would be clobbered', 'core/link-extractor.js', 'tEnd: tStart + target.length, line: lineNumberAt(lines, start), inFrontmatter: inFm', 'tEnd: tStart + target.length + 1, line: lineNumberAt(lines, start), inFrontmatter: inFm', (m) => {
  const t = '![[pic.png|300]]';
  const r = m.extractReferences(t)[0];
  assert.equal(t.slice(r.tStart, r.tEnd), 'pic.png');
});

kills('frontmatter is scanned a second time as body text', 'core/link-extractor.js', 'const bodyStart = fm ? fm.end : 0;', 'const bodyStart = 0;', (m) => {
  const refs = m.extractReferences('---\nrelated: "[[b.png]]"\n---\n![[body.png]]');
  assert.deepEqual(refs.map((r) => r.target), ['b.png', 'body.png']);
});

killsWith('Unicode normalisation dropped from lookups', 'core/paths.js', ".normalize('NFC').toLowerCase()", '.toLowerCase()', (o) => {
  const { buildIndex, resolveRef } = L('core/resolver.js', o);
  const { extractReferences } = L('core/link-extractor.js', o);
  const idx = buildIndex(['n.md', 'img/café.png']);
  assert.equal(resolveRef(extractReferences('![[café.png]]')[0], 'n.md', idx).paths.length, 1);
});

killsWith('ambiguity no longer flagged', 'core/resolver.js', 'ambiguous: hit.paths.length > 1', 'ambiguous: false', (o) => {
  const { buildIndex, resolveRef } = L('core/resolver.js', o);
  const { extractReferences } = L('core/link-extractor.js', o);
  const idx = buildIndex(['n.md', 'a/p.png', 'b/p.png']);
  assert.equal(resolveRef(extractReferences('![[p.png]]')[0], 'n.md', idx).ambiguous, true);
});

killsWith('rewrite no longer verifies the new link resolves', 'core/resolver.js', 'if (res.paths.length === 1 && res.paths[0] === newPath) return text;', 'return text;', (o) => {
  const { buildIndex, rewriteReferences } = L('core/resolver.js', o);
  const { extractReferences } = L('core/link-extractor.js', o);
  const t = '![[old.png]]';
  const out = rewriteReferences(t, 'n.md', extractReferences(t), () => ({ path: 'missing/zzz.png', via: 'root' }), buildIndex(['n.md', 'a/new.png']));
  assert.equal(out.content, t);
});

killsWith('duplicate reclaimable bytes counts the kept copy', 'core/media-auditor.js', 'size * (list.length - 1)', 'size * list.length', async (o) => {
  const { auditVault } = L('core/media-auditor.js', o);
  const r = await auditVault(vaultInput({ 'a/x.png': 'SAME', 'b/x.png': 'SAME' }));
  assert.equal(r.duplicates[0].reclaimableBytes, 4);
});

killsWith('oversized threshold becomes inclusive', 'core/media-auditor.js', 'f.size > limit', 'f.size >= limit', async (o) => {
  const { auditVault } = L('core/media-auditor.js', o);
  const r = await auditVault(vaultInput({ 'n.md': '![[a.png]]', 'a.png': new Uint8Array(1048576) }), { oversizedMb: 1 });
  assert.equal(r.oversized.length, 0);
});

killsWith('orphan test inverted', 'core/media-auditor.js', '!incoming.has(f.path)).map((f) => ({ path: f.path, size: f.size, type: mediaType(f.path) }));\n\n  const bySize', 'incoming.has(f.path)).map((f) => ({ path: f.path, size: f.size, type: mediaType(f.path) }));\n\n  const bySize', async (o) => {
  const { auditVault } = L('core/media-auditor.js', o);
  const r = await auditVault(vaultInput({ 'n.md': '![[used.png]]', 'used.png': 'U', 'lone.png': 'L' }));
  assert.deepEqual(r.orphans.map((x) => x.path), ['lone.png']);
});

killsWith('broken links reported from ignored notes', 'core/media-auditor.js', '} else if (!sourceIgnored && isMediaTarget(ref)) {', '} else if (isMediaTarget(ref)) {', async (o) => {
  const { auditVault } = L('core/media-auditor.js', o);
  const r = await auditVault(vaultInput({ 'templates/t.md': '![](missing.png)' }), { ignore: ['templates/'] });
  assert.equal(r.broken.length, 0);
});

killsWith('quarantine accepts notes', 'core/pro-cleaner.js', "if (!isAttachment(from)) { skipped.push({ path: from, reason: 'not-an-attachment' }); continue; }", '', (o) => {
  const { planQuarantine } = L('core/pro-cleaner.js', o);
  assert.deepEqual(planQuarantine({ paths: ['note.md', 'a.png'], stamp: 's' }).moves.map((m) => m.from), ['a.png']);
});

killsWith('undo overwrites an occupied original path', 'core/pro-cleaner.js', "else if (exists(mv.from)) skipped.push({ path: mv.from, reason: 'original-path-occupied' });", '', (o) => {
  const { planUndo, buildManifest } = L('core/pro-cleaner.js', o);
  const m = buildManifest({ stamp: 's', moves: [{ from: 'a.png', to: '.attachmentguard-quarantine/s/a.png' }], rewrites: [], createdAt: 'x' });
  assert.equal(planUndo(m, () => true).moves.length, 0);
});

killsWith('note restore ignores later edits', 'core/pro-cleaner.js', '(sha256Hex(current) === r.afterHash ? r.before : current)', 'r.before', (o) => {
  const { planUndo, buildManifest, rewriteRecord } = L('core/pro-cleaner.js', o);
  const m = buildManifest({ stamp: 's', moves: [], rewrites: [rewriteRecord('n.md', 'before', 'after')], createdAt: 'x' });
  assert.equal(planUndo(m, () => true).restores[0].transform('user edit'), 'user edit');
});

killsWith('ambiguous links to different files no longer protect copies', 'core/pro-cleaner.js', 'if (hashes.size > 1)', 'if (hashes.size > 99)', async (o) => {
  const files = { 'n.md': '![[pic.png]]', 'a/pic.png': 'ONE', 'b/pic.png': 'ONE', 'c/pic.png': 'TWO' };
  const { auditVault } = L('core/media-auditor.js', o);
  const { planDedup } = L('core/pro-cleaner.js', o);
  const report = await auditVault(vaultInput(files));
  assert.equal(planDedup({ groups: report.duplicates, notes: notesOf(files), files: fileList(files) }).removals.length, 0);
});

killsWith('csv stops neutralising the at sign', 'core/exporters.js', '/^[=+\\-@\\t\\r\\n]/', '/^[=+\\-\\t\\r\\n]/', (o) => {
  assert.equal(L('core/exporters.js', o).csvCell('@SUM(A1)'), "'@SUM(A1)");
});

killsWith('csv stops doubling quotes', 'core/exporters.js', '`"${s.replace(/"/g, \'""\')}"`', '`"${s}"`', (o) => {
  assert.equal(L('core/exporters.js', o).csvCell('say "hi"'), '"say ""hi"""');
});

killsWith('markdown code span fence too short for backticks', 'core/exporters.js', "'`'.repeat(longest + 1)", "'`'", (o) => {
  assert.equal(L('core/exporters.js', o).codeSpan('a`b'), '``a`b``');
});

killsWith('offline grace never ends', 'polar-license.js', 'now > record.graceUntil', 'now > record.graceUntil + 1e15', async (o) => {
  const { PolarLicenseManager } = L('polar-license.js', o);
  const t = { v: 1e12 };
  let cache = null;
  const m = new PolarLicenseManager({ organizationId: '123e4567-e89b-42d3-a456-426614174000', nowFn: () => t.v, requestUrl: async () => ({ status: 200, json: { status: 'granted' } }), loadCache: () => cache, saveCache: async (c) => { cache = c; } });
  await m.validateLicenseKey('AGPRO-KEY-123456');
  t.v += 31 * 86400000;
  assert.equal(m.getCachedState('AGPRO-KEY-123456').valid, false);
});

killsWith('cache seal accepts anything', 'polar-license.js', 'return safeEqual(record.integrity, computeCacheIntegrity(record, licenseKey));', 'return true;', async (o) => {
  const { PolarLicenseManager } = L('polar-license.js', o);
  let cache = null;
  const m = new PolarLicenseManager({ organizationId: '123e4567-e89b-42d3-a456-426614174000', requestUrl: async () => ({ status: 200, json: { status: 'granted' } }), loadCache: () => cache, saveCache: async (c) => { cache = c; } });
  await m.validateLicenseKey('AGPRO-KEY-123456');
  cache = { ...cache, graceUntil: cache.graceUntil + 1e12, integrity: 'forged' };
  assert.equal(m.getCachedState('AGPRO-KEY-123456').status === 'offline_grace' && cache.integrity === 'forged', false);
});

killsWith('revoked key keeps the cached license', 'polar-license.js', "if (code === 404 || code === 400 || code === 403 || code === 422) {\n      await this.clearLicense();", "if (code === 404 || code === 400 || code === 403 || code === 422) {", async (o) => {
  const { PolarLicenseManager } = L('polar-license.js', o);
  const replies = [{ status: 200, json: { status: 'granted' } }, { status: 404, text: '{}' }];
  let cache = null;
  const m = new PolarLicenseManager({ organizationId: '123e4567-e89b-42d3-a456-426614174000', requestUrl: async () => replies.shift(), loadCache: () => cache, saveCache: async (c) => { cache = c; } });
  await m.validateLicenseKey('AGPRO-KEY-123456');
  await m.validateLicenseKey('AGPRO-KEY-123456');
  assert.equal(cache, null);
});

killsWith('a non-UUID organization id is accepted', 'polar-license.js', '!UUID_RE.test(id.trim())', 'false', (o) => {
  const { isPlaceholderOrgId } = L('polar-license.js', o);
  assert.equal(isPlaceholderOrgId('REPLACE_WITH_POLAR_ORG_ID'), true);
  assert.equal(isPlaceholderOrgId('not-a-uuid'), true);
  assert.equal(isPlaceholderOrgId('123e4567-e89b-42d3-a456-426614174000'), false);
});
