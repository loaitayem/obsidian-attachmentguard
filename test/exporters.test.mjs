import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, vaultInput } from './helpers.mjs';

const ex = loadModule('core/exporters.js');
const aud = loadModule('core/media-auditor.js');
const zw = String.fromCharCode(0x200b);
const bom = String.fromCharCode(0xfeff);

test('csv neutralises every formula starter with an apostrophe', () => {
  for (const lead of ['=', '+', '-', '@', '\t', '\r']) assert.equal(ex.csvCell(`${lead}cmd`).replace(/^"|"$/g, '').startsWith("'"), true, JSON.stringify(lead));
  assert.equal(ex.csvCell('=1+1'), "'=1+1");
  assert.equal(ex.csvCell('plain.png'), 'plain.png');
});

test('csv strips leading invisible characters and BOM before checking for a formula', () => {
  assert.equal(ex.csvCell(`${bom}=HYPERLINK("x")`), `"'=HYPERLINK(""x"")"`);
  assert.equal(ex.csvCell(`${zw}${zw}+1`), "'+1");
  assert.equal(ex.csvCell('  =1+1'), "'  =1+1");
  assert.equal(ex.csvCell(`${bom}safe`), 'safe');
});

test('csv follows RFC 4180 quoting and CRLF row endings', () => {
  assert.equal(ex.csvCell('a,b'), '"a,b"');
  assert.equal(ex.csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(ex.csvCell('two\nlines'), '"two\nlines"');
  assert.equal(ex.toCsv(['a', 'b'], [['1', 'x,y']]), 'a,b\r\n1,"x,y"\r\n');
});

test('numbers stay numbers, including negatives, while numeric-looking text is neutralised', () => {
  assert.equal(ex.csvCell(-5), '-5');
  assert.equal(ex.csvCell(1234), '1234');
  assert.equal(ex.csvCell('-5'), "'-5");
  assert.equal(ex.csvCell(null), '');
});

test('a report with hostile file names exports a safe csv and a round-trippable json', async () => {
  const files = { 'n.md': '![[=evil.png]] ![](-gone.png)', '=evil.png': 'A', '@dup.png': 'B', 'x/@dup.png': 'B' };
  const report = await aud.auditVault(vaultInput(files));
  const csv = ex.exportCsv(report);
  const rows = csv.trim().split('\r\n');
  assert.equal(rows[0], 'type,path,size_bytes,detail');
  for (const row of rows.slice(1)) assert.equal(/^[^,]*,[=+\-@]/.test(row), false, row);
  assert.deepEqual(JSON.parse(ex.exportJson(report)).summary, report.summary);
});

test('markdown report cannot create links, embeds, html or table breaks from file names', async () => {
  const files = { 'n.md': '![[x]]', '[[evil]]|<script>alert(1)</script>.png': 'A', 'tick`s.png': 'B', 'line\nbreak.png': 'C' };
  const report = await aud.auditVault(vaultInput(files));
  const md = ex.exportMarkdown(report, { generated: '20261214-000000 <b>' });
  const { extractReferences } = loadModule('core/link-extractor.js');
  assert.deepEqual(extractReferences(md).map((r) => r.target), []);
  assert.equal(/<script>/.test(md.replace(/`[^`]*`/g, '')), false);
  assert.equal(/<b>/.test(md), false);
  assert.match(md, /^# Attachment audit/);
  assert.match(md, /## Orphan attachments/);
});

test('code spans grow their fence to hold backticks and flatten newlines', () => {
  assert.equal(ex.codeSpan('a`b'), '``a`b``');
  assert.equal(ex.codeSpan('`edge`'), '`` `edge` ``');
  assert.equal(ex.codeSpan('a\nb'), '`a b`');
  assert.equal(ex.escapeMarkdown('[x](y)*'), '\\[x\\]\\(y\\)\\*');
});

test('byte formatting is human readable', () => {
  assert.deepEqual([0, 1536, 5242880, 3221225472].map(ex.formatBytes), ['0 B', '1.5 KB', '5.0 MB', '3.00 GB']);
});

test('csv neutralises formulas hidden behind whitespace, invisible characters and leading newlines', () => {
  for (const p of [` ${bom}=CMD("x")`, ` ${zw}+1+1`, '\n=1+1', `${bom}\t-2`, '\r\n@A', ` ${zw} =1`]) {
    const cell = ex.csvCell(p);
    assert.equal((cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell).startsWith("'"), true, JSON.stringify(p));
  }
  assert.equal(ex.csvCell(' plain'), ' plain');
});
