import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './helpers.mjs';

const { extractReferences, extractCanvasReferences } = loadModule('core/link-extractor.js');
const targets = (text, opts) => extractReferences(text, opts).map((r) => r.target);

test('wikilinks and embeds keep target, alias and sub-path separate', () => {
  const t = '![[file.png]] ![[folder/file.png|300]] ![[file.pdf#page=2|Alias]] [[doc.pdf]]';
  const refs = extractReferences(t);
  assert.deepEqual(refs.map((r) => r.target), ['file.png', 'folder/file.png', 'file.pdf', 'doc.pdf']);
  assert.equal(refs[1].alias, '300');
  assert.equal(refs[2].subpath, '#page=2');
  assert.equal(refs[2].alias, 'Alias');
  assert.equal(refs[0].embed, true);
  assert.equal(refs[3].embed, false);
  for (const r of refs) assert.equal(t.slice(r.tStart, r.tEnd), r.target);
});

test('escaped pipe inside a table cell is an alias separator, not part of the name', () => {
  const [r] = extractReferences('| ![[pic.png\\|200]] |');
  assert.equal(r.target, 'pic.png');
  assert.equal(r.alias, '200');
});

test('standard markdown images and links, titles, angle brackets and parentheses', () => {
  const t = '![alt](assets/pic.png "title") [spec](<path with spaces.pdf>) [w](a/b(1).png) ![x](p.png \'t\')';
  const refs = extractReferences(t);
  assert.deepEqual(refs.map((r) => r.target), ['assets/pic.png', 'path with spaces.pdf', 'a/b(1).png', 'p.png']);
  assert.deepEqual(refs.map((r) => r.embed), [true, false, false, true]);
  assert.equal(refs[1].angle, true);
  for (const r of refs) assert.equal(t.slice(r.tStart, r.tEnd), r.target);
});

test('external URLs, mail, data and in-page anchors are ignored', () => {
  const t = '![a](http://x.com/a.png) ![b](https://x.com/b.png) [m](mailto:a@b.c) ![d](data:image/png;base64,AAAA) [h](#heading) [[#local]] ![](//cdn.x/y.png)';
  assert.deepEqual(targets(t), []);
});

test('percent-encoded markdown targets are decoded for lookup but kept verbatim for editing', () => {
  const t = '![](my%20pic.png)';
  const [r] = extractReferences(t);
  assert.equal(r.target, 'my%20pic.png');
  assert.equal(r.decoded, 'my pic.png');
});

test('html media tags are found outside code and ignore the alt attribute', () => {
  const t = '<img alt="a.png" src="real.png"> <video controls src=\'v.mp4\'></video> `<img src="no.png">`';
  assert.deepEqual(targets(t), ['real.png', 'v.mp4']);
  const refs = extractReferences(t);
  assert.equal(t.slice(refs[0].tStart, refs[0].tEnd), 'real.png');
});

test('fenced code blocks (backtick and tilde, nested, quoted, unclosed) are skipped', () => {
  const t = ['```', '![[a.png]]', '```', '~~~js', '![[b.png]]', '~~~', '> ```', '> ![[c.png]]', '> ```', '- item', '    ```', '    ![[d.png]]', '    ```', '![[keep.png]]', '````', '```', '![[e.png]]'].join('\n');
  assert.deepEqual(targets(t), ['keep.png']);
});

test('inline code spans of any backtick length hide links; unmatched backticks do not', () => {
  assert.deepEqual(targets('`![[a.png]]` and ``![[b.png]] ` x`` and ![[c.png]]'), ['c.png']);
  assert.deepEqual(targets('a ` b ![[d.png]]'), ['d.png']);
});

test('frontmatter keys, lists, flow lists and wikilinks become references; other keys do not', () => {
  const t = '---\nbanner: assets/b.png\ncover: "c.jpg"\ntitle: x.png\nattachments:\n  - a/x.pdf\n  - https://e.com/y.pdf\nimages: [one.png, \'two.png\']\nrelated: "[[linked.png]]"\n---\nbody';
  assert.deepEqual(targets(t), ['assets/b.png', 'c.jpg', 'a/x.pdf', 'one.png', 'two.png', 'linked.png']);
  const refs = extractReferences(t);
  for (const r of refs) assert.equal(t.slice(r.tStart, r.tEnd), r.target);
  assert.deepEqual(targets(t, { frontmatterKeys: ['title'] }), ['x.png', 'linked.png']);
});

test('frontmatter with a BOM or CRLF is recognised and body links are not mistaken for it', () => {
  const t = '﻿---\r\nbanner: b.png\r\n---\r\n![[body.png]]\r\n';
  const refs = extractReferences(t);
  assert.deepEqual(refs.map((r) => r.target), ['b.png', 'body.png']);
  assert.equal(refs[1].line, 4);
  assert.deepEqual(targets('---\nbanner: b.png\n'), []);
});

test('line numbers are exact across LF and CRLF content', () => {
  const t = 'one\r\n\r\n![[a.png]]\r\ntext ![](b.png)\r\n';
  assert.deepEqual(extractReferences(t).map((r) => r.line), [3, 4]);
});

test('reference-style definitions are references; footnote definitions are not', () => {
  assert.deepEqual(targets('[img]: assets/p.png\n[^1]: note.png text'), ['assets/p.png']);
});

test('nested image links inside a link are both found', () => {
  assert.deepEqual(targets('[![badge](b.png)](doc.pdf)'), ['doc.pdf', 'b.png']);
});

test('canvas files list file nodes and markdown text nodes', () => {
  const json = JSON.stringify({ nodes: [{ type: 'file', file: 'img/a.png' }, { type: 'text', text: '![[b.png]]' }, { type: 'file', file: 'https://x.y/z.png' }] });
  assert.deepEqual(extractCanvasReferences(json).map((r) => r.target), ['img/a.png', 'b.png']);
  assert.deepEqual(extractCanvasReferences('not json'), []);
});

test('escaped backticks, wikilinks and Markdown brackets are not links', () => {
  assert.deepEqual(targets('Tick \\` before ![[keep.png]] and \\` after.'), ['keep.png']);
  assert.deepEqual(targets('\\!\\[[a.png]] \\![[b.png]] \\[[c.png]] [x\\](d.png) ![[e.png]]'), ['e.png']);
  assert.deepEqual(targets('\\\\![[double.png]]'), ['double.png']);
});

test('query strings end the file name in HTML and Markdown links, and stay in the sub-path', () => {
  const refs = extractReferences('<img src="a/p.png?w=400"> <img src=\'b.jpg?v=2#top\'> ![](c.png?x=1#h)\n[d]: e.png?q');
  assert.deepEqual(refs.map((r) => [r.target, r.subpath]), [['a/p.png', '?w=400'], ['b.jpg', '?v=2#top'], ['c.png', '?x=1#h'], ['e.png', '?q']]);
});

test('hostile 200 KB inputs are parsed in linear time', () => {
  for (const unit of ['<img ', '](a)', '](<', '](a "', '[](a(']) {
    const t0 = Date.now();
    extractReferences(unit.repeat(Math.ceil(200000 / unit.length)));
    assert.ok(Date.now() - t0 < 250, `${JSON.stringify(unit)} took ${Date.now() - t0} ms`);
  }
});

test('a trailing YAML comment is not part of a front matter value', () => {
  const fm = (v) => targets(`---\n${v}\n---\n`);
  assert.deepEqual(fm('banner: assets/hero.png # main banner'), ['assets/hero.png']);
  assert.deepEqual(fm('cover: "a b.png"  # note'), ['a b.png']);
  assert.deepEqual(fm('images: [a.png, b.png] # two'), ['a.png', 'b.png']);
  assert.deepEqual(fm('images:\n  - c.png # one'), ['c.png']);
});
