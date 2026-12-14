'use strict';
// Pro actions, expressed as pure plans. Nothing here touches the vault: callers apply a plan with
// Vault.process for notes and a rename for files, so the same code is testable in Node.

const { normalizePath, extname, dirname } = require('./paths');
const { extractReferences, extractCanvasReferences } = require('./link-extractor');
const { buildIndex, resolveRef, rewriteReferences } = require('./resolver');
const { compileIgnore, isAttachment, isMediaTarget, suggestFor, chooseCanonical } = require('./media-auditor');
const { sha256Hex } = require('./sha256');

const QUARANTINE_ROOT = '.attachmentguard-quarantine';
const MANIFEST_NAME = 'undo-manifest.json';

function pad(n) { return String(n).padStart(2, '0'); }

function formatStamp(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function isSafeVaultPath(p) {
  return typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !/[\x00-\x1f\x7f]/.test(p) && !/(^|[\\/])\.\.?([\\/]|$)/.test(p) && !/^[a-z]:/i.test(p) && normalizePath(p) === p;
}

const PROTECTED_DIRS = new Set(['.obsidian', '.git', '.trash']);

// Vault metadata folders are never moved, restored into or used as a quarantine or report folder.
function isProtectedVaultPath(p) {
  return String(p).replace(/\\/g, '/').split('/').some((seg) => PROTECTED_DIRS.has(seg.trim().toLowerCase()));
}

// A folder setting is usable only when it stays inside the vault and is not vault metadata.
function isUsableFolder(p) {
  return isSafeVaultPath(p) && !isProtectedVaultPath(p);
}

// Moves attachments into a time-stamped quarantine folder. Never deletes bytes. Notes are refused.
function planQuarantine({ paths, stamp, root = QUARANTINE_ROOT, reason = 'orphan', sizes = {} }) {
  if (!isUsableFolder(root)) root = QUARANTINE_ROOT;
  const folder = `${normalizePath(root)}/${stamp}`;
  const moves = [];
  const skipped = [];
  const seen = new Set();
  for (const raw of paths) {
    const from = raw;
    if (isSafeVaultPath(from) && isProtectedVaultPath(from)) { skipped.push({ path: from, reason: 'protected-path' }); continue; }
    if (!isSafeVaultPath(from) || seen.has(from)) { skipped.push({ path: raw, reason: 'invalid-or-duplicate-path' }); continue; }
    seen.add(from);
    if (!isAttachment(from)) { skipped.push({ path: from, reason: 'not-an-attachment' }); continue; }
    if (from === normalizePath(root) || from.startsWith(`${normalizePath(root)}/`)) { skipped.push({ path: from, reason: 'already-quarantined' }); continue; }
    moves.push({ from, to: `${folder}/${from}`, size: sizes[from] || 0, reason });
  }
  return { folder, manifestPath: `${folder}/${MANIFEST_NAME}`, moves, skipped, manifest: buildManifest({ stamp, root, moves, rewrites: [], createdAt: null }) };
}

function buildManifest({ stamp, root = QUARANTINE_ROOT, moves, rewrites, createdAt }) {
  return { tool: 'AttachmentGuard', format: 1, stamp, root: normalizePath(root), createdAt, moves: moves.map((m) => ({ from: m.from, to: m.to, size: m.size || 0, reason: m.reason || 'orphan' })), rewrites: rewrites || [] };
}

function noteRefs(path, content, options) {
  const refOpts = { frontmatterKeys: options.frontmatterKeys };
  return extname(path) === 'canvas' ? extractCanvasReferences(content, refOpts) : extractReferences(content, refOpts);
}

// Plans removal of byte-identical copies. Every note that links to a removed copy is rewritten to
// the kept copy. A copy that cannot be re-pointed with proof is kept, never removed.
function planDedup({ groups, notes, files, canonicalChoice = {}, options = {} }) {
  const paths = files.map((f) => f.path);
  const indexBefore = buildIndex(paths);
  const hashOf = new Map();
  const canonByHash = new Map();
  const removedAll = new Map();
  for (const g of groups) {
    const choice = canonicalChoice[g.hash];
    const canon = choice && g.files.includes(choice) ? choice : (g.canonical && g.files.includes(g.canonical) ? g.canonical : chooseCanonical(g.files));
    canonByHash.set(g.hash, canon);
    for (const p of g.files) {
      hashOf.set(p, g.hash);
      if (p !== canon) removedAll.set(p, { path: p, canonical: canon, hash: g.hash, size: g.size });
    }
  }
  const keep = new Map();
  const noteList = Array.from(notes.keys()).sort();
  const parsed = new Map(noteList.map((n) => [n, noteRefs(n, notes.get(n), options)]));
  const isRemoved = (p) => removedAll.has(p) && !keep.has(p);

  for (const n of noteList) {
    for (const ref of parsed.get(n)) {
      const res = resolveRef(ref, n, indexBefore);
      const touching = res.paths.filter(isRemoved);
      if (!touching.length) continue;
      if (ref.inFrontmatter) { for (const p of touching) keep.set(p, 'referenced-from-frontmatter'); continue; }
      if (ref.style === 'canvas' || ref.canvasText) { for (const p of touching) keep.set(p, 'referenced-from-canvas'); continue; }
      const hashes = new Set(res.paths.map((p) => hashOf.get(p) || `other:${p}`));
      if (hashes.size > 1) for (const p of touching) keep.set(p, 'ambiguous-link-to-different-files');
    }
  }

  let indexAfter;
  let decideFor;
  const build = () => {
    indexAfter = buildIndex(paths.filter((p) => !isRemoved(p)));
    decideFor = (note) => (ref) => {
      const res = resolveRef(ref, note, indexBefore);
      if (!res.paths.some(isRemoved)) return null;
      const h = hashOf.get(res.paths[0]);
      if (!h) return null;
      const post = resolveRef(ref, note, indexAfter);
      if (post.paths.length && post.paths.every((p) => hashOf.get(p) === h)) return null;
      return { path: canonByHash.get(h), via: res.via };
    };
  };
  const rewrites = [];
  for (let pass = 0; pass < 6; pass += 1) {
    build();
    rewrites.length = 0;
    let failed = false;
    for (const n of noteList) {
      if (extname(n) === 'canvas') continue;
      const result = rewriteReferences(notes.get(n), n, parsed.get(n), decideFor(n), indexAfter);
      if (!result.changes) continue;
      rewrites.push({ note: n, changes: result.changes, details: result.details, content: result.content });
      const before = parsed.get(n);
      const after = noteRefs(n, result.content, options);
      const same = after.length === before.length;
      const refuse = (ref) => { for (const p of resolveRef(ref, n, indexBefore).paths.filter(isRemoved)) { keep.set(p, 'could-not-repoint-link'); failed = true; } };
      // Every rewritten reference must re-extract from the new text and resolve to exactly the kept copy.
      for (const [ref, path] of result.edited) {
        const k = before.indexOf(ref);
        const now = same ? after[k] : null;
        const res = now ? resolveRef(now, n, indexAfter) : null;
        if (!res || res.paths.length !== 1 || res.paths[0] !== path) refuse(ref);
      }
      for (const ref of after) {
        if (ref.canvasText) continue;
        if (resolveRef(ref, n, indexAfter).paths.length) continue;
        refuse(ref);
      }
    }
    if (!failed) break;
  }
  const removals = Array.from(removedAll.values()).filter((r) => !keep.has(r.path)).sort((a, b) => (a.path < b.path ? -1 : 1));
  const skipped = Array.from(keep, ([path, reason]) => ({ path, reason })).sort((a, b) => (a.path < b.path ? -1 : 1));
  const transformFor = (note) => (current) => rewriteReferences(current, note, noteRefs(note, current, options), decideFor(note), indexAfter).content;
  return {
    removals, skipped, rewrites: rewrites.map(({ note, changes, details }) => ({ note, changes, details })),
    rewrittenContent: new Map(rewrites.map((r) => [r.note, r.content])), transformFor,
    reclaimableBytes: removals.reduce((n, r) => n + r.size, 0),
  };
}

// Plans re-pointing of missing media links at a file with the same name, only when that match is unique.
function planRelink({ notes, files, options = {} }) {
  const paths = files.map((f) => f.path);
  const index = buildIndex(paths);
  const isIgnored = compileIgnore(options.ignore || []);
  const attachmentPaths = paths.filter((p) => isAttachment(p) && !isIgnored(p));
  const decideFor = (note) => (ref) => {
    if (ref.style === 'canvas' || ref.canvasText || ref.inFrontmatter || !isMediaTarget(ref)) return null;
    if (resolveRef(ref, note, index).paths.length) return null;
    const s = suggestFor(ref, index, isIgnored, attachmentPaths);
    return s.kind === 'exact-name' && s.paths.length === 1 ? { path: s.paths[0], via: 'root' } : null;
  };
  const rewrites = [];
  const skipped = [];
  for (const n of Array.from(notes.keys()).sort()) {
    if (extname(n) !== 'md' || isIgnored(n)) continue;
    const refs = noteRefs(n, notes.get(n), options);
    const decide = decideFor(n);
    const result = rewriteReferences(notes.get(n), n, refs, decide, index);
    if (result.changes) rewrites.push({ note: n, changes: result.changes, details: result.details, content: result.content });
    for (const ref of refs) {
      if (ref.style === 'canvas' || ref.canvasText || ref.inFrontmatter || !isMediaTarget(ref) || resolveRef(ref, n, index).paths.length || decide(ref)) continue;
      const s = suggestFor(ref, index, isIgnored, attachmentPaths);
      skipped.push({ note: n, line: ref.line, target: ref.decoded, reason: s.paths.length ? 'several-possible-files' : 'no-matching-file' });
    }
  }
  return {
    rewrites: rewrites.map(({ note, changes, details }) => ({ note, changes, details })), skipped,
    rewrittenContent: new Map(rewrites.map((r) => [r.note, r.content])),
    transformFor: (note) => (current) => rewriteReferences(current, note, noteRefs(note, current, options), decideFor(note), index).content,
  };
}

function rewriteRecord(note, before, after) {
  return { note, beforeHash: sha256Hex(before), afterHash: sha256Hex(after), before };
}

function validateManifest(m) {
  if (!m || m.tool !== 'AttachmentGuard' || m.format !== 1 || !Array.isArray(m.moves) || typeof m.root !== 'string') return false;
  if (m.rewrites !== undefined && !Array.isArray(m.rewrites)) return false;
  if (!isUsableFolder(m.root)) return false;
  for (const mv of m.moves) {
    if (!mv || !isUsableFolder(mv.from) || !isUsableFolder(mv.to) || !mv.to.startsWith(`${m.root}/`) || mv.from.startsWith(`${m.root}/`)) return false;
  }
  for (const r of m.rewrites || []) {
    if (!r || !isUsableFolder(r.note) || extname(r.note) !== 'md' || typeof r.before !== 'string' || typeof r.afterHash !== 'string') return false;
  }
  return true;
}

// Reverses a quarantine batch. A file is restored only when its quarantined copy exists and its
// original path is free; a note is restored only if it still matches what the batch wrote.
function planUndo(manifest, exists) {
  if (!validateManifest(manifest)) return { ok: false, moves: [], restores: [], skipped: [{ path: '', reason: 'invalid-manifest' }] };
  const moves = [];
  const skipped = [];
  for (const mv of manifest.moves) {
    if (!exists(mv.to)) skipped.push({ path: mv.from, reason: 'missing-in-quarantine' });
    else if (exists(mv.from)) skipped.push({ path: mv.from, reason: 'original-path-occupied' });
    else moves.push({ from: mv.to, to: mv.from });
  }
  const restores = (manifest.rewrites || []).map((r) => ({ note: r.note, transform: (current) => (sha256Hex(current) === r.afterHash ? r.before : current) }));
  return { ok: true, moves, restores, skipped, folders: Array.from(new Set(moves.map((m) => dirname(m.to)).filter(Boolean))) };
}

module.exports = { QUARANTINE_ROOT, MANIFEST_NAME, formatStamp, isSafeVaultPath, isProtectedVaultPath, isUsableFolder, planQuarantine, buildManifest, planDedup, planRelink, rewriteRecord, validateManifest, planUndo };
