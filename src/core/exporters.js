'use strict';
// Formula-safe CSV, link-safe Markdown and JSON report exporters.

const INVISIBLE = /[\0-\b\v\f\u000e-\u001f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const LEAD_RUN = new RegExp(`^[\\s${INVISIBLE.source.slice(1)}+`);
const FORMULA_START = /^[=+\-@\t\r\n]/;

// An apostrophe goes in front when a formula could start.
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s;
  if (typeof value === 'number' && Number.isFinite(value)) s = String(value);
  else {
    s = String(value);
    const run = LEAD_RUN.exec(s);
    if (run) s = run[0].replace(INVISIBLE, '') + s.slice(run[0].length);
    if (FORMULA_START.test(s) || FORMULA_START.test(s.replace(/^\s+/, ''))) s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(header, rows) {
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) lines.push(r.map(csvCell).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

function reportRows(report) {
  const rows = [];
  for (const o of report.orphans) rows.push(['orphan', o.path, o.size, 'No incoming references']);
  for (const b of report.broken) {
    const hint = b.suggestion && b.suggestion.paths.length ? `; ${b.suggestion.kind}: ${b.suggestion.paths.join(' | ')}` : '';
    rows.push(['broken-embed', `${b.source}:${b.line}`, '', `Missing ${b.target}${hint}`]);
  }
  for (const g of report.duplicates) for (const p of g.files) rows.push(['duplicate', p, g.size, p === g.canonical ? `Kept copy; sha256 ${g.hash}` : `Copy of ${g.canonical}; sha256 ${g.hash}`]);
  for (const o of report.oversized) rows.push(['oversized', o.path, o.size, `Over ${report.summary.oversizedMb} MB`]);
  return rows;
}

function exportCsv(report) { return toCsv(['type', 'path', 'size_bytes', 'detail'], reportRows(report)); }

function exportJson(report) { return `${JSON.stringify(report, null, 2)}\n`; }
function oneLine(s) { return String(s).replace(/[\r\n\u2028\u2029]+/g, ' '); }

function codeSpan(s) {
  const text = oneLine(s);
  let longest = 0;
  for (const m of text.match(/`+/g) || []) longest = Math.max(longest, m.length);
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function escapeMarkdown(s) { return oneLine(s).replace(/[\\`*_{}[\]<>()#+\-.!|~&=$%^@:]/g, '\\$&'); }

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

function exportMarkdown(report, meta = {}) {
  const s = report.summary;
  const out = [];
  out.push('# Attachment audit', '');
  if (meta.generated) out.push(`Generated ${escapeMarkdown(meta.generated)}.`, '');
  out.push('| Measure | Value |', '| --- | --- |');
  out.push(`| Attachments | ${s.attachmentCount} (${formatBytes(s.attachmentBytes)}) |`);
  out.push(`| Orphans | ${s.orphanCount} (${formatBytes(s.orphanBytes)}) |`);
  out.push(`| Broken embeds | ${s.brokenCount} |`);
  out.push(`| Duplicate groups | ${s.duplicateGroups} |`);
  out.push(`| Oversized | ${s.oversizedCount} |`);
  out.push(`| Reclaimable | ${formatBytes(s.reclaimableBytes)} (${s.syncCapPercent}% of a ${s.syncCapGb} GB sync cap) |`, '');
  const section = (title, items, line) => {
    out.push(`## ${title}`, '');
    if (!items.length) out.push('None found.');
    for (const it of items) out.push(`- ${line(it)}`);
    out.push('');
  };
  section('Orphan attachments', report.orphans, (o) => `${codeSpan(o.path)} (${formatBytes(o.size)})`);
  section('Broken embeds', report.broken, (b) => `${codeSpan(`${b.source}:${b.line}`)} points to ${codeSpan(b.target)}${b.suggestion.paths.length ? `; try ${b.suggestion.paths.map(codeSpan).join(', ')}` : ''}`);
  section('Duplicate attachments', report.duplicates, (g) => `${g.files.map(codeSpan).join(', ')} (${formatBytes(g.size)} each; keep ${codeSpan(g.canonical)})`);
  section('Oversized attachments', report.oversized, (o) => `${codeSpan(o.path)} (${formatBytes(o.size)})`);
  return `${out.join('\n')}\n`;
}

module.exports = { csvCell, toCsv, reportRows, exportCsv, exportJson, exportMarkdown, codeSpan, escapeMarkdown, formatBytes };
