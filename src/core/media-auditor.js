'use strict';
// Free offline attachment auditor; file access is injected.

const { extname, basename, pathKey } = require('./paths');
const { extractReferences, extractCanvasReferences, DEFAULT_FRONTMATTER_KEYS } = require('./link-extractor');
const { buildIndex, resolveRef } = require('./resolver');
const { sha256Hex } = require('./sha256');

const MB = 1024 * 1024;
const GB = 1024 * MB;

const MEDIA_TYPES = Object.freeze({
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'tif', 'tiff', 'ico', 'heic'],
  audio: ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'],
  video: ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'],
  document: ['pdf', 'docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'odt', 'epub'],
  data: ['csv', 'tsv'],
  archive: ['zip', '7z', 'rar', 'gz', 'tar'],
});
const EXT_TYPE = new Map();
for (const [type, list] of Object.entries(MEDIA_TYPES)) for (const e of list) EXT_TYPE.set(e, type);

const DEFAULT_IGNORE = Object.freeze(['.obsidian/', '.trash/', '.git/', 'templates/', '.attachmentguard-quarantine/']);

const DEFAULT_OPTIONS = Object.freeze({
  ignore: DEFAULT_IGNORE,
  oversizedMb: 2,
  syncCapGb: 1,
  frontmatterKeys: DEFAULT_FRONTMATTER_KEYS,
});

function mediaType(path) { return EXT_TYPE.get(extname(path)) || null; }
function isAttachment(path) { return EXT_TYPE.has(extname(path)); }
function isNoteSource(path) { const e = extname(path); return e === 'md' || e === 'canvas'; }

function escapeRe(s) { return s.replace(/[.+^${}()|[\]\\]/g, '\\$&'); }

function globToSource(glob) {
  let out = '';
  let star = false; // consecutive `**` segments collapse into one `.*`
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      if (!star) out += '.*';
      star = true; i += 1; if (glob[i + 1] === '/') i += 1;
      continue;
    }
    star = false;
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += escapeRe(ch);
  }
  return out;
}

function compileIgnore(patterns) {
  const compiled = [];
  for (const raw of patterns || []) {
    const pat = String(raw).trim().replace(/\\/g, '/');
    if (!pat || pat.startsWith('#')) continue;
    if (pat.endsWith('/')) compiled.push({ re: new RegExp(`^${globToSource(pat.slice(0, -1).replace(/^\//, ''))}(?:/.*)?$`, 'i'), base: false });
    else if (!pat.includes('/')) compiled.push({ re: new RegExp(`^${globToSource(pat)}$`, 'i'), base: true });
    else compiled.push({ re: new RegExp(`^${globToSource(pat.replace(/^\//, ''))}(?:/.*)?$`, 'i'), base: false });
  }
  return (path) => {
    const norm = String(path).normalize('NFC');
    const b = basename(norm);
    return compiled.some((c) => c.re.test(c.base ? b : norm));
  };
}

function simplifyName(name) { return name.normalize('NFC').toLowerCase().replace(/[\s_\-.]+/g, ''); }

function isMediaTarget(ref) { return EXT_TYPE.has(extname(ref.decoded)) || EXT_TYPE.has(extname(ref.target)); }

function suggestFor(ref, index, isIgnored, attachmentPaths) {
  const base = basename(ref.decoded.replace(/\\/g, '/'));
  const exact = (index.byBase.get(pathKey(base)) || []).filter((p) => !isIgnored(p));
  if (exact.length) return { kind: 'exact-name', paths: exact.slice().sort() };
  const want = simplifyName(base);
  const similar = attachmentPaths.filter((p) => simplifyName(basename(p)) === want);
  return similar.length ? { kind: 'similar-name', paths: similar.sort() } : { kind: 'none', paths: [] };
}

// Shortest path, then most linked, then first.
function chooseCanonical(paths, counts) {
  const n = (p) => (counts && counts.get(p)) || 0;
  return paths.slice().sort((a, b) => a.length - b.length || n(b) - n(a) || (a < b ? -1 : a > b ? 1 : 0))[0];
}

function round1(n) { return Math.round(n * 10) / 10; }

async function auditVault(input, userOptions = {}) {
  const options = { ...DEFAULT_OPTIONS, ...userOptions };
  const isIgnored = compileIgnore(options.ignore);
  const files = input.files.map((f) => ({ path: f.path, size: Number(f.size) || 0 }));
  const index = buildIndex(files.map((f) => f.path));
  const tick = typeof input.yieldFn === 'function' ? input.yieldFn : null;
  const sizeOf = new Map(files.map((f) => [f.path, f.size]));
  const incoming = new Map();
  const broken = [];
  const attachments = files.filter((f) => isAttachment(f.path) && !isIgnored(f.path));
  const attachmentPaths = attachments.map((f) => f.path);
  const refOpts = { frontmatterKeys: options.frontmatterKeys };
  let notesScanned = 0;
  let referenceCount = 0;

  for (const f of files) {
    if (!isNoteSource(f.path)) continue;
    const text = await input.readText(f.path);
    if (typeof text !== 'string') continue;
    notesScanned += 1;
    if (tick && notesScanned % 200 === 0) await tick();
    const refs = extname(f.path) === 'canvas' ? extractCanvasReferences(text, refOpts) : extractReferences(text, refOpts);
    const sourceIgnored = isIgnored(f.path);
    for (const ref of refs) {
      referenceCount += 1;
      const res = resolveRef(ref, f.path, index);
      if (res.paths.length) {
        for (const p of res.paths) {
          if (!incoming.has(p)) incoming.set(p, []);
          incoming.get(p).push({ source: f.path, line: ref.line });
        }
      } else if (!sourceIgnored && isMediaTarget(ref)) {
        const s = suggestFor(ref, index, isIgnored, attachmentPaths);
        broken.push({ source: f.path, line: ref.line, target: ref.decoded, raw: ref.target, style: ref.style, suggestion: s });
      }
    }
  }

  const orphans = attachments.filter((f) => !incoming.has(f.path)).map((f) => ({ path: f.path, size: f.size, type: mediaType(f.path) }));

  const bySize = new Map();
  for (const f of attachments) {
    if (!bySize.has(f.size)) bySize.set(f.size, []);
    bySize.get(f.size).push(f.path);
  }
  const counts = new Map(Array.from(incoming, ([k, v]) => [k, v.length]));
  const duplicates = [];
  let hashed = 0;
  for (const [size, group] of bySize) {
    if (group.length < 2) continue;
    const byHash = new Map();
    for (const p of group) {
      const hash = sha256Hex(await input.readBytes(p));
      hashed += 1;
      if (tick && hashed % 20 === 0) await tick();
      if (!byHash.has(hash)) byHash.set(hash, []);
      byHash.get(hash).push(p);
    }
    for (const [hash, list] of byHash) {
      if (list.length < 2) continue;
      const canonical = chooseCanonical(list, counts);
      const copies = list.slice().sort();
      duplicates.push({ hash, size, files: copies, canonical, reclaimableBytes: size * (list.length - 1) });
    }
  }
  duplicates.sort((a, b) => b.reclaimableBytes - a.reclaimableBytes || (a.hash < b.hash ? -1 : 1));

  const limit = Number(options.oversizedMb) * MB;
  const oversized = attachments.filter((f) => f.size > limit).map((f) => ({ path: f.path, size: f.size, type: mediaType(f.path) })).sort((a, b) => b.size - a.size);

  const reclaim = new Set(orphans.map((o) => o.path));
  for (const g of duplicates) for (const p of g.files) if (p !== g.canonical) reclaim.add(p);
  let reclaimableBytes = 0;
  for (const p of reclaim) reclaimableBytes += sizeOf.get(p) || 0;
  const orphanBytes = orphans.reduce((n, o) => n + o.size, 0);
  const attachmentBytes = attachments.reduce((n, f) => n + f.size, 0);

  return {
    summary: {
      notesScanned, referenceCount, attachmentCount: attachments.length, attachmentBytes,
      orphanCount: orphans.length, orphanBytes, brokenCount: broken.length,
      duplicateGroups: duplicates.length, duplicateCopies: duplicates.reduce((n, g) => n + g.files.length - 1, 0),
      oversizedCount: oversized.length, oversizedMb: Number(options.oversizedMb),
      reclaimableBytes, reclaimableMb: round1(reclaimableBytes / MB),
      syncCapGb: Number(options.syncCapGb), syncCapPercent: round1((reclaimableBytes / (Number(options.syncCapGb) * GB)) * 100),
    },
    orphans, broken, duplicates, oversized,
    incoming: Object.fromEntries(Array.from(incoming, ([k, v]) => [k, v.length])),
  };
}

module.exports = { MEDIA_TYPES, DEFAULT_IGNORE, DEFAULT_OPTIONS, mediaType, isAttachment, isNoteSource, compileIgnore, isMediaTarget, suggestFor, chooseCanonical, auditVault, MB, GB };
