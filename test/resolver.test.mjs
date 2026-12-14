import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { loadModule } from './helpers.mjs';

const { extractReferences } = loadModule('core/link-extractor.js');
const { buildIndex, resolveRef, rewriteReferences } = loadModule('core/resolver.js');
const paths = loadModule('core/paths.js');
const sha = loadModule('core/sha256.js');

const one = (text, source, index) => resolveRef(extractReferences(text)[0], source, index);

test('wikilinks resolve by full vault path, relative path and shortest name', () => {
  const idx = buildIndex(['notes/a.md', 'img/pic.png', 'docs/spec.pdf']);
  assert.deepEqual(one('![[img/pic.png]]', 'notes/a.md', idx).paths, ['img/pic.png']);
  assert.deepEqual(one('![[pic.png]]', 'notes/a.md', idx).paths, ['img/pic.png']);
  assert.deepEqual(one('[[../docs/spec.pdf]]', 'notes/a.md', idx).paths, ['docs/spec.pdf']);
});

test('markdown links resolve relative to the note first, then the vault root, with %20 decoded', () => {
  const idx = buildIndex(['notes/a.md', 'notes/assets/my pic.png', 'assets/my pic.png']);
  const res = one('![](assets/my%20pic.png)', 'notes/a.md', idx);
  assert.deepEqual(res.paths, ['notes/assets/my pic.png']);
  assert.equal(res.via, 'relative');
  assert.deepEqual(one('![](/assets/my%20pic.png)', 'notes/a.md', idx).paths, ['assets/my pic.png']);
});

test('a name shared by several files returns every candidate and flags ambiguity', () => {
  const idx = buildIndex(['a/x.md', 'a/pic.png', 'b/pic.png']);
  const res = one('![[pic.png]]', 'a/x.md', idx);
  assert.equal(res.ambiguous, true);
  assert.deepEqual(res.paths, ['a/pic.png', 'b/pic.png']);
});

test('lookup ignores case and Unicode normalisation form', () => {
  const nfd = 'img/café.png';
  const idx = buildIndex(['n.md', nfd]);
  assert.deepEqual(one('![[IMG/café.PNG]]', 'n.md', idx).paths, [nfd]);
});

test('a missing file resolves to nothing, and a link cannot climb out of the vault', () => {
  const idx = buildIndex(['n.md', 'pic.png']);
  assert.deepEqual(one('![](../pic.png)', 'n.md', idx).paths, []);
  assert.deepEqual(one('![](../pic.png)', 'a/n.md', buildIndex(['a/n.md', 'pic.png'])).paths, ['pic.png']);
  assert.deepEqual(one('![](../../escape.png)', 'n.md', idx).paths, []);
  assert.equal(paths.resolveRelative('', '../x'), null);
  assert.deepEqual(one('![[gone.png]]', 'n.md', idx).paths, []);
});

test('rewrite replaces only the target and keeps aliases, sub-paths, titles and CRLF', () => {
  const text = '![[old/a.png|300]]\r\n![[old/a.png#page=2|Alias]]\r\n![t](old/a.png "title")\r\n[l](<old/a.png>)';
  const before = buildIndex(['n.md', 'old/a.png', 'new/a.png']);
  const after = buildIndex(['n.md', 'new/a.png']);
  const refs = extractReferences(text);
  const out = rewriteReferences(text, 'n.md', refs, (r) => (resolveRef(r, 'n.md', before).paths.includes('old/a.png') ? { path: 'new/a.png', via: 'root' } : null), after);
  assert.equal(out.changes, 4);
  assert.equal(out.content, '![[new/a.png|300]]\r\n![[new/a.png#page=2|Alias]]\r\n![t](new/a.png "title")\r\n[l](<new/a.png>)');
});

test('rewritten spaces are encoded when the author encoded them, angle-wrapped targets stay raw', () => {
  const text = '![](old%20x/p.png) ![](<old x/p.png>)';
  const before = buildIndex(['n.md', 'old x/p.png', 'new dir/p q.png']);
  const after = buildIndex(['n.md', 'new dir/p q.png']);
  const refs = extractReferences(text);
  const out = rewriteReferences(text, 'n.md', refs, () => ({ path: 'new dir/p q.png', via: 'root' }), after);
  assert.equal(out.content, '![](new%20dir/p%20q.png) ![](<new dir/p q.png>)');
  assert.equal(before.paths.length, 3);
});

test('a rewrite that cannot be proven to resolve to the new file is skipped', () => {
  const text = '![[old.png]]';
  const after = buildIndex(['n.md', 'a/new.png', 'b/new.png']);
  const out = rewriteReferences(text, 'n.md', extractReferences(text), () => ({ path: 'a/new.png', via: 'root' }), after);
  assert.equal(out.content, '![[a/new.png]]');
  const none = rewriteReferences(text, 'n.md', extractReferences(text), () => ({ path: 'missing/zzz.png', via: 'root' }), after);
  assert.equal(none.content, text);
  assert.equal(none.changes, 0);
});

test('rewritten targets encode # and ? for web links and refuse unsafe wikilink targets', () => {
  const idx = buildIndex(['n.md', 'keep/fig#1.png', 'q/a?b.png', 'old/x.png']);
  const rewrite = (text) => { const [r] = extractReferences(text); return resolveRef(r, 'n.md', idx).paths.length ? null : rewriteReferences(text, 'n.md', [r], () => ({ path: text.includes('fig') ? 'keep/fig#1.png' : 'q/a?b.png', via: 'root' }), idx); };
  assert.equal(rewrite('![](old/fig.png)').content, '![](keep/fig%231.png)');
  assert.equal(rewrite('<img src="old/z.png">').content, '<img src="q/a%3Fb.png">');
  assert.equal(rewrite('![[old/fig.png]]').changes, 0);
});

test('sha256 matches the published empty, abc and two-block vectors', () => {
  assert.equal(sha.sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha.sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'), '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
});

test('sha256 agrees with node crypto across every padding boundary', () => {
  for (const n of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 121, 127, 128, 129, 1000, 65537]) {
    const buf = crypto.randomBytes(n);
    assert.equal(sha.sha256Hex(buf), crypto.createHash('sha256').update(buf).digest('hex'), `length ${n}`);
  }
});

test('sha256 hashes UTF-8 strings, ArrayBuffers and typed-array views identically', () => {
  const text = 'café ✓ 😀';
  const expected = crypto.createHash('sha256').update(text).digest('hex');
  assert.equal(sha.sha256Hex(text), expected);
  const bytes = new TextEncoder().encode(text);
  assert.equal(sha.sha256Hex(bytes.buffer.slice(0)), expected);
  const padded = new Uint8Array(bytes.length + 6);
  padded.set(bytes, 3);
  assert.equal(sha.sha256Hex(padded.subarray(3, 3 + bytes.length)), expected);
  assert.throws(() => sha.sha256Hex(42), TypeError);
});

test('hmac-sha256 matches RFC 4231 case 1 and node crypto for long keys', () => {
  const key = Buffer.alloc(20, 0x0b);
  assert.equal(sha.hmacSha256Hex(key, 'Hi There'), 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7');
  for (const kl of [0, 7, 64, 65, 300]) {
    const k = crypto.randomBytes(kl);
    const m = crypto.randomBytes(123);
    assert.equal(sha.hmacSha256Hex(k, m), crypto.createHmac('sha256', k).update(m).digest('hex'));
  }
});

test('safeEqual compares equal-length strings and rejects everything else', () => {
  assert.equal(sha.safeEqual('abcd', 'abcd'), true);
  assert.equal(sha.safeEqual('abcd', 'abce'), false);
  assert.equal(sha.safeEqual('abc', 'abcd'), false);
  assert.equal(sha.safeEqual('abc', null), false);
});
