'use strict';
// Vault path helpers. Vault paths always use forward slashes and never start with one.

function normalizePath(p) {
  const out = [];
  for (const seg of String(p).replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(seg);
  }
  return out.join('/');
}

// Resolve `target` against folder `dir`. Returns null when the result would leave the vault.
function resolveRelative(dir, target) {
  const out = dir ? String(dir).split('/').filter(Boolean) : [];
  for (const seg of String(target).replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (!out.length) return null; out.pop(); continue; }
    out.push(seg);
  }
  return out.join('/');
}

function dirname(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
function basename(p) { return p.slice(p.lastIndexOf('/') + 1); }
function extname(p) {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i + 1).toLowerCase() : '';
}

// Case- and Unicode-normalisation-insensitive lookup key (macOS stores names decomposed).
function pathKey(p) { return String(p).normalize('NFC').toLowerCase(); }

function relativePath(fromDir, toPath) {
  const a = fromDir ? fromDir.split('/') : [];
  const b = toPath.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i += 1;
  return '../'.repeat(a.length - i) + b.slice(i).join('/');
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function encodeLinkPath(p) {
  return p.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function isExternalTarget(t) {
  return /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('//');
}

module.exports = { normalizePath, resolveRelative, dirname, basename, extname, pathKey, relativePath, safeDecode, encodeLinkPath, isExternalTarget };
