'use strict';
// Link resolution that mirrors how Obsidian finds files: vault-root paths, paths relative to the
// note, and shortest-path names. Ambiguous names return every candidate so callers stay safe.

const { normalizePath, resolveRelative, dirname, basename, extname, pathKey, relativePath, encodeLinkPath, safeDecode } = require('./paths');

function buildIndex(paths) {
  const byKey = new Map();
  const byBase = new Map();
  for (const p of paths) {
    const k = pathKey(p);
    if (!byKey.has(k)) byKey.set(k, p);
    const b = pathKey(basename(p));
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(p);
  }
  return { byKey, byBase, paths: Array.from(paths) };
}

function rank(list, sourceDir) {
  return list.slice().sort((x, y) => {
    const sx = dirname(x) === sourceDir ? 0 : 1;
    const sy = dirname(y) === sourceDir ? 0 : 1;
    return sx - sy || x.length - y.length || (x < y ? -1 : x > y ? 1 : 0);
  });
}

function lookupExact(index, p) {
  if (p === null || p === undefined || p === '') return null;
  return index.byKey.get(pathKey(p)) || null;
}

function lookupSuffix(index, target) {
  const key = pathKey(normalizePath(target));
  const list = index.byBase.get(pathKey(basename(key))) || [];
  return list.filter((p) => { const k = pathKey(p); return k === key || k.endsWith(`/${key}`); });
}

function attempt(ref, cand, sourcePath, index) {
  const sourceDir = dirname(sourcePath);
  const clean = cand.replace(/\\/g, '/');
  let order = ref.style === 'wiki' || ref.style === 'canvas' ? ['root', 'relative', 'suffix'] : ['relative', 'root', 'suffix'];
  // A link that climbs above the vault root never matches a file inside the vault.
  if (!clean.startsWith('/') && /(^|\/)\.\.(\/|$)/.test(clean) && resolveRelative(sourceDir, clean) === null) return null;
  if (clean.startsWith('/')) order = ['root', 'suffix'];
  else if ((ref.style === 'wiki' || ref.style === 'canvas') && !clean.includes('/')) order = ['suffix']; // bare names: keep every candidate
  for (const step of order) {
    if (step === 'root') {
      const hit = lookupExact(index, normalizePath(clean));
      if (hit) return { paths: [hit], via: 'root' };
    } else if (step === 'relative') {
      const hit = lookupExact(index, resolveRelative(sourceDir, clean));
      if (hit) return { paths: [hit], via: 'relative' };
    } else {
      const hits = lookupSuffix(index, clean);
      if (hits.length) return { paths: rank(hits, sourceDir), via: 'suffix' };
    }
  }
  return null;
}

// Returns { paths: [...], ambiguous, via }. `paths` is empty when nothing matches.
function resolveRef(ref, sourcePath, index) {
  const cands = [];
  const push = (c) => { if (c && !cands.includes(c)) cands.push(c); };
  if (ref.style === 'wiki' || ref.style === 'canvas') { push(ref.target); push(ref.decoded); } else { push(ref.decoded); push(ref.target); }
  for (const cand of cands) {
    const hit = attempt(ref, cand, sourcePath, index) || (extname(cand) === '' ? attempt(ref, `${cand}.md`, sourcePath, index) : null);
    if (hit) return { ...hit, ambiguous: hit.paths.length > 1 };
  }
  return { paths: [], ambiguous: false, via: null };
}

// Builds the replacement text for a reference target so it points at `newPath`, in the same
// style the author used, and proves it resolves back to exactly that file. Returns null if not possible.
function formatTarget(ref, newPath, sourcePath, index, via) {
  const sourceDir = dirname(sourcePath);
  const orig = ref.target;
  const bare = !orig.includes('/') && !orig.includes('\\');
  const candidates = [];
  const uniqueBase = (index.byBase.get(pathKey(basename(newPath))) || []).length === 1;
  if (bare && uniqueBase) candidates.push(basename(newPath));
  if (/^\.\.?\//.test(orig)) {
    const rel = relativePath(sourceDir, newPath);
    candidates.push(rel.startsWith('../') ? rel : `./${rel}`);
  } else if (via === 'relative') candidates.push(relativePath(sourceDir, newPath));
  if (orig.startsWith('/')) candidates.push(`/${newPath}`);
  candidates.push(newPath);
  const encoded = ref.decoded !== ref.target;
  for (const c of candidates) {
    let text = c;
    if (ref.style === 'wiki' && /[#|[\]\n]/.test(c)) continue; // cannot be written as a bare wikilink target
    if (ref.style === 'md' || ref.style === 'html') {
      if (encoded || /[#?]/.test(c)) text = encodeLinkPath(c);
      else if (/\s/.test(c) && ref.style === 'html') text = encodeLinkPath(c);
      else if (/[\s()]/.test(c) && ref.style === 'md' && !ref.angle) text = encodeLinkPath(c);
    }
    const probe = { ...ref, target: text, decoded: ref.style === 'wiki' || ref.style === 'canvas' ? text : safeDecode(text) };
    const res = resolveRef(probe, sourcePath, index);
    if (res.paths.length === 1 && res.paths[0] === newPath) return text;
  }
  return null;
}

// Rewrites reference targets in `content`. decide(ref) returns { path, via } or null.
function rewriteReferences(content, sourcePath, refs, decide, indexAfter) {
  const edits = [];
  for (const ref of refs) {
    if (ref.style === 'canvas' || ref.canvasText || ref.inFrontmatter) continue; // front matter is never edited
    const decision = decide(ref);
    if (!decision) continue;
    const text = formatTarget(ref, decision.path, sourcePath, indexAfter, decision.via);
    if (text === null || text === ref.target) continue;
    edits.push({ ref, path: decision.path, start: ref.tStart, end: ref.tEnd, text, line: ref.line, before: ref.target, after: text });
  }
  const edited = new Map(edits.map((e) => [e.ref, e.path]));
  edits.sort((a, b) => b.start - a.start);
  let out = content;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  edits.sort((a, b) => a.start - b.start);
  return { content: out, changes: edits.length, edited, details: edits.map((e) => ({ line: e.line, before: e.before, after: e.after })) };
}

module.exports = { buildIndex, resolveRef, formatTarget, rewriteReferences, lookupExact };
