import {
  normalizePath, extname, encodeLinkPath, extractReferences, buildIndex, resolveRef, auditVault, isAttachment, isNoteSource,
  compileIgnore, DEFAULT_OPTIONS, planQuarantine, planDedup, planRelink, buildManifest, rewriteRecord, escapeMarkdown, formatBytes,
} from './attachmentguard-engine.js';

// Playground layer over the AttachmentGuard core: parses the editable vault text, adds the
// case-mismatch finder, builds one safe dry-run plan, and writes escaped reports. Pure and
// deterministic: it never touches the page, the network or the clock.


export const LIMITS = Object.freeze({ maxNotes: 300, maxFiles: 1500, maxChars: 300000, maxBytes: 1024 * 1024 * 1024 * 100 });
export const PREVIEW_STAMP = 'YYYYMMDD-HHMMSS';
const enc = new TextEncoder();
const UNIT = { b: 1, kb: 1024, mb: 1048576, gb: 1073741824 };

export function parseSize(text) {
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(String(text).trim());
  if (!m) return null;
  const n = Math.round(Number(m[1]) * UNIT[(m[2] || 'b').toLowerCase()]);
  return n <= LIMITS.maxBytes ? n : null;
}

// Note text format: a `=== path/to/note.md ===` line starts each note.
export function parseNotes(text) {
  const notes = new Map();
  const warnings = [];
  let chars = 0;
  let path = null;
  let buf = [];
  const flush = () => {
    if (path === null) return;
    const body = buf.join('\n').replace(/\n$/, '');
    if (!isNoteSource(path)) warnings.push(`Ignored ${path}: notes must end in .md or .canvas`);
    else if (notes.size >= LIMITS.maxNotes) warnings.push(`Ignored ${path}: more than ${LIMITS.maxNotes} notes`);
    else if (chars + body.length > LIMITS.maxChars) warnings.push(`Ignored ${path}: notes are limited to ${LIMITS.maxChars} characters in total`);
    else { notes.set(path, body); chars += body.length; }
    buf = [];
  };
  for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^===\s*(.+?)\s*===\s*$/.exec(line);
    if (m) {
      flush();
      path = normalizePath(m[1]);
      if (!path) { warnings.push('Ignored a note with an empty path'); path = null; }
    } else if (path !== null) buf.push(line);
    else if (line.trim()) warnings.push('Text before the first "=== note.md ===" header was ignored');
  }
  flush();
  return { notes, warnings: Array.from(new Set(warnings)) };
}

// Inventory text format: one `path | size | content-id` per line. Same content-id and size means identical bytes.
export function parseInventory(text) {
  const byPath = new Map();
  const warnings = [];
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('|').map((s) => s.trim());
    const path = normalizePath(parts[0]);
    const size = parts.length > 1 ? parseSize(parts[1]) : null;
    if (!path || size === null || parts.length > 3) { warnings.push(`Skipped "${line.slice(0, 60)}": use path | size (e.g. 1.2 MB) | content-id`); continue; }
    if (byPath.size >= LIMITS.maxFiles && !byPath.has(path)) { warnings.push(`Ignored files beyond ${LIMITS.maxFiles}`); continue; }
    byPath.set(path, { path, size, content: parts[2] || path });
  }
  return { files: Array.from(byPath.values()), warnings: Array.from(new Set(warnings)) };
}

export function vaultFiles(vault) {
  const out = new Map();
  for (const [path, body] of vault.notes) out.set(path, { path, size: enc.encode(body).length });
  for (const f of vault.files) out.set(f.path, { path: f.path, size: f.size });
  return Array.from(out.values());
}

function pathTail(ref, actual) {
  const want = normalizePath(ref.decoded).split('/');
  const have = actual.split('/');
  if (want.length > have.length) return null;
  return { want, tail: have.slice(have.length - want.length) };
}

// Obsidian on macOS and Windows matches file names without regard to case; Linux, git, web servers and
// most sync back-ends do not. A link that only resolves by ignoring case breaks the moment the vault moves.
export function findCaseMismatches(notes, paths, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const index = buildIndex(paths);
  const isIgnored = compileIgnore(opts.ignore);
  const out = [];
  for (const source of Array.from(notes.keys()).sort()) {
    if (extname(source) !== 'md' || isIgnored(source)) continue;
    for (const ref of extractReferences(notes.get(source), { frontmatterKeys: opts.frontmatterKeys })) {
      if (ref.inFrontmatter) continue;
      const res = resolveRef(ref, source, index);
      if (res.paths.length !== 1 || !isAttachment(res.paths[0])) continue;
      const t = pathTail(ref, res.paths[0]);
      if (!t || t.tail.join('/').normalize('NFC') === t.want.join('/').normalize('NFC')) continue;
      const lead = /^(?:\/|(?:\.\.?\/)*)/.exec(ref.decoded)[0];
      const rest = ref.decoded.slice(lead.length);
      const plain = !/(^|\/)\.\.?(\/|$)/.test(rest);
      const body = t.tail.join('/');
      const fixed = plain ? lead + (ref.decoded !== ref.target ? encodeLinkPath(body) : body) : null;
      out.push({ source, line: ref.line, target: ref.decoded, actual: res.paths[0], edit: fixed === null ? null : { start: ref.tStart, end: ref.tEnd, was: ref.target, text: fixed } });
    }
  }
  return out;
}

export function applyCaseFixes(notes, mismatches) {
  const out = new Map(notes);
  const by = new Map();
  for (const m of mismatches) if (m.edit) { if (!by.has(m.source)) by.set(m.source, []); by.get(m.source).push(m.edit); }
  for (const [source, edits] of by) {
    let text = out.get(source);
    for (const e of edits.sort((a, b) => b.start - a.start)) {
      if (text.slice(e.start, e.end) === e.was) text = text.slice(0, e.start) + e.text + text.slice(e.end);
    }
    out.set(source, text);
  }
  return out;
}

export async function auditVirtualVault(vault, options = {}) {
  const files = vaultFiles(vault);
  const content = new Map(vault.files.map((f) => [f.path, f.content]));
  const report = await auditVault({
    files,
    readText: async (p) => vault.notes.get(p),
    readBytes: async (p) => enc.encode(content.has(p) ? content.get(p) : p),
  }, options);
  report.caseMismatches = findCaseMismatches(vault.notes, files.map((f) => f.path), options).map(({ edit, ...rest }) => ({ ...rest, fix: edit ? edit.text : null }));
  report.summary.caseMismatchCount = report.caseMismatches.length;
  return report;
}

function changedLines(before, after) {
  const out = [];
  for (const [note, text] of after) {
    const old = before.get(note);
    if (old === undefined || old === text) continue;
    const a = old.split('\n');
    const b = text.split('\n');
    for (let i = 0; i < b.length; i += 1) if (a[i] !== b[i]) out.push({ note, line: i + 1, before: a[i], after: b[i] });
  }
  return out.sort((x, y) => (x.note < y.note ? -1 : x.note > y.note ? 1 : x.line - y.line));
}

// One dry-run plan: fix case, re-point unique same-name broken links, collapse exact duplicates, then
// move whatever is still unused into a quarantine folder. Nothing is deleted and nothing is applied here.
export async function buildPlan(vault, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const stamp = options.stamp || PREVIEW_STAMP;
  const report0 = await auditVirtualVault(vault, opts);
  const files = vaultFiles(vault);
  const notes1 = applyCaseFixes(vault.notes, findCaseMismatches(vault.notes, files.map((f) => f.path), opts));
  const relink = planRelink({ notes: notes1, files, options: opts });
  const notes2 = new Map(notes1);
  for (const [n, c] of relink.rewrittenContent) notes2.set(n, c);
  const report2 = await auditVirtualVault({ notes: notes2, files: vault.files }, opts);
  const dedup = planDedup({ groups: report2.duplicates, notes: notes2, files, options: opts });
  const notes3 = new Map(notes2);
  for (const [n, c] of dedup.rewrittenContent) notes3.set(n, c);
  const sizes = Object.fromEntries(vault.files.map((f) => [f.path, f.size]));
  const dupPaths = new Set(dedup.removals.map((r) => r.path));
  const orphans = planQuarantine({ paths: report2.orphans.map((o) => o.path).filter((p) => !dupPaths.has(p)), stamp, reason: 'orphan', sizes });
  const copies = planQuarantine({ paths: Array.from(dupPaths), stamp, reason: 'duplicate', sizes });
  const moves = orphans.moves.concat(copies.moves).sort((a, b) => (a.from < b.from ? -1 : 1));
  const skipped = orphans.skipped.concat(copies.skipped, dedup.skipped.map((s) => ({ path: s.path, reason: s.reason })));
  const diff = changedLines(vault.notes, notes3);
  const records = Array.from(notes3.keys()).sort().filter((n) => notes3.get(n) !== vault.notes.get(n)).map((n) => rewriteRecord(n, vault.notes.get(n), notes3.get(n)));
  const moved = new Set(moves.map((m) => m.from));
  const report3 = await auditVirtualVault({ notes: notes3, files: vault.files.filter((f) => !moved.has(f.path)) }, opts);
  const key = (b) => `${b.source}:${b.line}:${b.target}`;
  const before = new Set(report0.broken.map(key));
  return {
    dryRun: true, stamp, folder: orphans.folder, manifestPath: orphans.manifestPath, moves, skipped, diff,
    manifest: buildManifest({ stamp, moves, rewrites: records, createdAt: null }),
    reclaimableBytes: moves.reduce((n, m) => n + m.size, 0),
    verification: {
      brokenBefore: report0.broken.length, brokenAfter: report3.broken.length,
      newBrokenEmbeds: report3.broken.filter((b) => !before.has(key(b))).length,
      orphansAfter: report3.orphans.length, caseMismatchesAfter: report3.caseMismatches.length, duplicateGroupsAfter: report3.duplicates.length,
    },
  };
}

export function collectFindings(report) {
  const rows = [];
  for (const o of report.orphans) rows.push({ type: 'orphan', where: o.path, detail: 'No note links to this file', size: o.size });
  for (const b of report.broken) {
    const s = b.suggestion;
    rows.push({ type: 'broken', where: `${b.source}:${b.line}`, detail: `Missing ${b.target}${s.paths.length ? `; ${s.kind}: ${s.paths.join(', ')}` : ''}`, size: null });
  }
  for (const c of report.caseMismatches) rows.push({ type: 'case', where: `${c.source}:${c.line}`, detail: `Link says ${c.target} but the file is ${c.actual}`, size: null });
  for (const g of report.duplicates) for (const p of g.files) rows.push({ type: 'duplicate', where: p, detail: p === g.canonical ? `Identical copies (keep this one); sha256 ${g.hash.slice(0, 12)}` : `Same bytes as ${g.canonical}; sha256 ${g.hash.slice(0, 12)}`, size: g.size });
  for (const o of report.oversized) rows.push({ type: 'oversized', where: o.path, detail: `Over ${report.summary.oversizedMb} MB`, size: o.size });
  return rows;
}

export function escapeCell(value) { return escapeMarkdown(value === null || value === undefined ? '' : value); }

function table(header, rows) {
  const out = [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`];
  for (const r of rows) out.push(`| ${r.map(escapeCell).join(' | ')} |`);
  return out;
}

export function exportMarkdownTable(report, plan) {
  const s = report.summary;
  const out = ['# AttachmentGuard audit (simulated vault)', '', 'Dry run from the browser playground. No file was changed.', ''];
  out.push(...table(['Measure', 'Value'], [
    ['Notes scanned', s.notesScanned], ['Attachments', `${s.attachmentCount} (${formatBytes(s.attachmentBytes)})`], ['Orphans', s.orphanCount],
    ['Broken embeds', s.brokenCount], ['Case mismatches', s.caseMismatchCount], ['Duplicate groups', s.duplicateGroups],
    ['Oversized', s.oversizedCount], ['Reclaimable', `${s.reclaimableMb} MB`],
  ]), '', '## Findings', '');
  const findings = collectFindings(report);
  out.push(...(findings.length ? table(['Type', 'Where', 'Detail', 'Size'], findings.map((f) => [f.type, f.where, f.detail, f.size === null ? '' : formatBytes(f.size)])) : ['None found.']), '', '## Dry-run quarantine plan', '');
  out.push(...(plan.moves.length ? table(['Reason', 'From', 'To', 'Size'], plan.moves.map((m) => [m.reason, m.from, m.to, formatBytes(m.size)])) : ['Nothing to move.']), '', '## Reference rewrites', '');
  out.push(...(plan.diff.length ? table(['Note', 'Line', 'Before', 'After'], plan.diff.map((d) => [d.note, d.line, d.before, d.after])) : ['No links need rewriting.']), '');
  return `${out.join('\n')}\n`;
}

export function exportReportJson(report, plan) {
  const { incoming, ...rest } = report;
  return `${JSON.stringify({ tool: 'AttachmentGuard playground', dryRun: true, report: rest, plan: { ...plan, manifest: undefined, manifestPreview: plan.manifest } }, null, 2)}\n`;
}

export { formatBytes };
