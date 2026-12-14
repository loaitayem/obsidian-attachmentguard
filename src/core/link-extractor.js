'use strict';
// Zero-dependency Markdown reference extractor. Skips frontmatter (except link-bearing fields),
// fenced code blocks and inline code spans. Every reference carries exact offsets so callers
// can rewrite just the target and leave aliases, sub-paths, titles and line endings untouched.

const { safeDecode, isExternalTarget } = require('./paths');

const DEFAULT_FRONTMATTER_KEYS = Object.freeze([
  'banner', 'cover', 'image', 'images', 'thumbnail', 'attachments', 'attachment', 'media', 'poster',
  'banner_image', 'cover_image', 'file', 'files', 'photo', 'img',
]);

function splitLines(content) {
  const lines = [];
  let pos = 0;
  for (;;) {
    const nl = content.indexOf('\n', pos);
    const end = nl === -1 ? content.length : nl;
    const e = end > pos && content.charCodeAt(end - 1) === 13 ? end - 1 : end;
    lines.push({ start: pos, end: e });
    if (nl === -1) break;
    pos = nl + 1;
  }
  return lines;
}

function lineNumberAt(lines, offset) {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid].start <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

// True when the character at idx is preceded by an odd number of backslashes.
function isEscaped(str, idx) {
  let n = 0;
  for (let k = idx - 1; k >= 0 && str.charCodeAt(k) === 92; k -= 1) n += 1;
  return n % 2 === 1;
}

function inlineCodeRanges(content, s, e, out) {
  let i = s;
  while (i < e) {
    if (content.charCodeAt(i) !== 96) { i += 1; continue; }
    if (isEscaped(content, i)) { i += 1; continue; }
    let j = i;
    while (j < e && content.charCodeAt(j) === 96) j += 1;
    const n = j - i;
    let k = j;
    let found = -1;
    while (k < e) {
      if (content.charCodeAt(k) !== 96) { k += 1; continue; }
      let m = k;
      while (m < e && content.charCodeAt(m) === 96) m += 1;
      if (m - k === n) { found = m; break; }
      k = m;
    }
    if (found > 0) { out.push([i, found]); i = found; } else i = j;
  }
}

const FENCE_RE = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})(.*)$/;

// Returns frontmatter bounds and sorted protected ranges (fences + inline code).
function analyzeStructure(content) {
  const lines = splitLines(content);
  let fm = null;
  let first = 0;
  const bom = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (/^---[ \t]*$/.test(content.slice(bom, lines[0].end))) {
    for (let i = 1; i < lines.length; i += 1) {
      if (/^(---|\.\.\.)[ \t]*$/.test(content.slice(lines[i].start, lines[i].end))) {
        fm = { start: 0, innerStart: lines[1].start, innerEnd: lines[i].start, end: lines[i].end, firstBodyLine: i + 1 };
        first = i + 1;
        break;
      }
    }
  }
  const ranges = [];
  let fence = null;
  let segStart = -1;
  let segEnd = -1;
  const flush = () => { if (segStart >= 0) inlineCodeRanges(content, segStart, segEnd, ranges); segStart = -1; };
  for (let i = first; i < lines.length; i += 1) {
    const { start, end } = lines[i];
    const text = content.slice(start, end);
    if (fence) {
      const m = FENCE_RE.exec(text);
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && m[2].trim() === '') {
        ranges.push([fence.start, end]);
        fence = null;
      }
      continue;
    }
    const m = FENCE_RE.exec(text);
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      flush();
      fence = { ch: m[1][0], len: m[1].length, start };
      continue;
    }
    if (text.trim() === '') { flush(); continue; }
    if (segStart < 0) segStart = start;
    segEnd = end;
  }
  flush();
  if (fence) ranges.push([fence.start, content.length]);
  ranges.sort((a, b) => a[0] - b[0]);
  return { lines, fm, ranges };
}

function inRanges(ranges, offset) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offset < ranges[mid][0]) hi = mid - 1;
    else if (offset >= ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

// Web-style links (Markdown, HTML) end the file name at the first `?` or `#`; wikilinks and
// front matter only at `#`.
function splitSubpath(raw, query = false) {
  let i = raw.indexOf('#');
  if (query) { const q = raw.indexOf('?'); if (q >= 0 && (i < 0 || q < i)) i = q; }
  return i < 0 ? { target: raw, subpath: '' } : { target: raw.slice(0, i), subpath: raw.slice(i) };
}

function makeRef(base) {
  const decoded = base.style === 'wiki' || base.style === 'canvas' ? base.target : safeDecode(base.target);
  return { alias: '', subpath: '', angle: false, embed: false, ...base, decoded };
}

function wikiRefs(content, s, e, lines, ranges, inFm, out) {
  const re = /(!?)\[\[([^[\]\r\n]+?)\]\]/g;
  const slice = content.slice(s, e);
  let m;
  while ((m = re.exec(slice))) {
    const start = s + m.index;
    if (isEscaped(content, start)) continue;
    if (!inFm && inRanges(ranges, start)) continue;
    const inner = m[2];
    let pipe = inner.indexOf('|');
    let targetPart = inner;
    let alias = '';
    if (pipe >= 0) {
      alias = inner.slice(pipe + 1);
      if (pipe > 0 && inner[pipe - 1] === '\\') pipe -= 1;
      targetPart = inner.slice(0, pipe);
    }
    const lead = targetPart.length - targetPart.trimStart().length;
    const trimmed = targetPart.trim();
    const { target, subpath } = splitSubpath(trimmed);
    if (!target) continue;
    const tStart = start + m[1].length + 2 + lead;
    out.push(makeRef({
      style: 'wiki', embed: m[1] === '!', target, subpath, alias, start, end: start + m[0].length,
      tStart, tEnd: tStart + target.length, line: lineNumberAt(lines, start), inFrontmatter: inFm,
    }));
  }
}

// Memoised forward search so repeated failed lookups on one hostile line stay linear.
function makeFinder(content) {
  const memo = new Map();
  return (ch, from) => {
    const c = memo.get(ch);
    if (c && from >= c.from && (c.at === -1 || c.at >= from)) return c.at;
    const at = content.indexOf(ch, from);
    memo.set(ch, { from, at });
    return at;
  };
}

const MAX_DEST = 1024;

function parseDestination(content, p, limit, find) {
  let i = p;
  while (i < limit && (content[i] === ' ' || content[i] === '\t')) i += 1;
  let tStart;
  let tEnd;
  let angle = false;
  if (content[i] === '<') {
    const close = find('>', i + 1);
    if (close < 0 || close >= limit || content.slice(i, close).includes('\n')) return null;
    tStart = i + 1; tEnd = close; angle = true; i = close + 1;
  } else {
    tStart = i;
    let depth = 0;
    while (i < limit && i - p < MAX_DEST) {
      const ch = content[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      if (ch === '(') depth += 1;
      else if (ch === ')') { if (depth === 0) break; depth -= 1; }
      i += 1;
    }
    tEnd = i;
  }
  while (i < limit && (content[i] === ' ' || content[i] === '\t')) i += 1;
  const q = content[i];
  if (q === '"' || q === "'" || q === '(') {
    const closeCh = q === '(' ? ')' : q;
    const j = find(closeCh, i + 1);
    if (j < 0 || j >= limit || content.slice(i, j).includes('\n')) return null;
    i = j + 1;
    while (i < limit && (content[i] === ' ' || content[i] === '\t')) i += 1;
  }
  if (content[i] !== ')') return null;
  return { tStart, tEnd, angle, end: i + 1 };
}

function markdownLinkRefs(content, lines, ranges, fmEnd, out) {
  const re = /\]\(/g;
  re.lastIndex = fmEnd;
  const find = makeFinder(content);
  // One forward pass per line keeps a stack of unescaped `[`, so the opener of each `](` is O(1).
  let stackLine = -1;
  let stack = [];
  let scan = 0;
  let m;
  while ((m = re.exec(content))) {
    const p = m.index;
    if (isEscaped(content, p) || inRanges(ranges, p)) continue;
    const lineIdx = lineNumberAt(lines, p) - 1;
    if (lineIdx !== stackLine) { stackLine = lineIdx; stack = []; scan = lines[lineIdx].start; }
    for (; scan < p; scan += 1) {
      const ch = content.charCodeAt(scan);
      if (ch === 91 && !isEscaped(content, scan)) stack.push(scan);
      else if (ch === 93 && !isEscaped(content, scan)) stack.pop();
    }
    const open = stack.length ? stack[stack.length - 1] : -1;
    if (open < 0) continue;
    const dest = parseDestination(content, p + 2, lines[lineIdx].end, find);
    if (!dest) continue;
    const embed = content[open - 1] === '!';
    const raw = content.slice(dest.tStart, dest.tEnd);
    const { target, subpath } = splitSubpath(raw, true);
    if (!target) continue;
    out.push(makeRef({
      style: 'md', embed, target, subpath, angle: dest.angle, start: embed ? open - 1 : open, end: dest.end,
      tStart: dest.tStart, tEnd: dest.tStart + target.length, line: lineIdx + 1,
    }));
  }
}

function definitionRefs(content, lines, ranges, fmEnd, out) {
  const re = /^[ \t]{0,3}\[([^\]\n]+)\]:[ \t]*(<[^>\n]*>|\S+)/gm;
  re.lastIndex = fmEnd;
  let m;
  while ((m = re.exec(content))) {
    if (m[1][0] === '^' || inRanges(ranges, m.index)) continue;
    const angle = m[2][0] === '<';
    const raw = angle ? m[2].slice(1, -1) : m[2];
    const { target, subpath } = splitSubpath(raw, true);
    if (!target) continue;
    const tStart = m.index + m[0].length - m[2].length + (angle ? 1 : 0);
    out.push(makeRef({ style: 'md', embed: false, target, subpath, angle, start: m.index, end: m.index + m[0].length, tStart, tEnd: tStart + target.length, line: lineNumberAt(lines, m.index) }));
  }
}

function htmlRefs(content, lines, ranges, fmEnd, out) {
  const re = /<(img|video|audio|source|embed|iframe)\b[^<>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  re.lastIndex = fmEnd;
  let m;
  while ((m = re.exec(content))) {
    if (inRanges(ranges, m.index)) continue;
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
    const quoted = m[4] === undefined;
    const vStart = m.index + m[0].length - val.length - (quoted ? 1 : 0);
    const { target, subpath } = splitSubpath(val.trim(), true);
    if (!target) continue;
    out.push(makeRef({ style: 'html', embed: true, target, subpath, start: m.index, end: m.index + m[0].length, tStart: vStart + (val.length - val.trimStart().length), tEnd: vStart + (val.length - val.trimStart().length) + target.length, line: lineNumberAt(lines, m.index) }));
  }
}

function stripQuotes(raw, base) {
  const lead = raw.length - raw.trimStart().length;
  let v = raw.trim();
  let off = base + lead;
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) { v = v.slice(1, -1); off += 1; }
  return { v, off };
}

// Drops a trailing YAML comment (` # ...`) that follows an unquoted value, a quoted value or a flow list.
function stripYamlComment(s) {
  return s.replace(/^(\s*(?:"[^"]*"|'[^']*'|\[[^\]]*\]))\s+#.*$/, '$1').replace(/^(\s*[^"'[\s].*?)\s+#.*$/, '$1');
}

function frontmatterPlainRefs(content, fm, lines, keys, out) {
  const keySet = new Set(keys.map((k) => k.toLowerCase()));
  let listKey = null;
  const push = (raw, base, line) => {
    const { v, off } = stripQuotes(raw, base);
    if (!v || v.includes('[[') || v.startsWith('#')) return;
    const { target, subpath } = splitSubpath(v);
    if (!target) return;
    out.push(makeRef({ style: 'fm-plain', embed: true, target, subpath, start: off, end: off + v.length, tStart: off, tEnd: off + target.length, line, inFrontmatter: true }));
  };
  for (let i = 1; i < fm.firstBodyLine - 1; i += 1) {
    const { start, end } = lines[i];
    const text = content.slice(start, end);
    const kv = /^([^\s:#][^:#]*?)[ \t]*:(?:[ \t]+|$)(.*)$/.exec(text);
    if (kv) {
      listKey = null;
      if (!keySet.has(kv[1].trim().toLowerCase())) continue;
      const rest = stripYamlComment(kv[2]);
      const restStart = start + text.length - kv[2].length;
      if (rest.trim() === '') { listKey = kv[1]; continue; }
      if (rest.trim().startsWith('[')) {
        let pos = 0;
        const inner = rest.replace(/^\s*\[/, (mm) => { pos = mm.length; return ''; }).replace(/\]\s*$/, '');
        let cursor = 0;
        for (const part of inner.split(',')) {
          push(part, restStart + pos + cursor, i + 1);
          cursor += part.length + 1;
        }
      } else push(rest, restStart, i + 1);
      continue;
    }
    const li = /^[ \t]*-[ \t]+(.*)$/.exec(text);
    if (li && listKey) push(stripYamlComment(li[1]), start + text.length - li[1].length, i + 1);
    else if (text.trim() !== '') listKey = null;
  }
}

function extractReferences(content, options = {}) {
  const text = String(content);
  const { lines, fm, ranges } = analyzeStructure(text);
  const keys = options.frontmatterKeys || DEFAULT_FRONTMATTER_KEYS;
  const out = [];
  const bodyStart = fm ? fm.end : 0;
  if (fm) {
    wikiRefs(text, fm.innerStart, fm.innerEnd, lines, ranges, true, out);
    frontmatterPlainRefs(text, fm, lines, keys, out);
  }
  wikiRefs(text, bodyStart, text.length, lines, ranges, false, out);
  markdownLinkRefs(text, lines, ranges, bodyStart, out);
  definitionRefs(text, lines, ranges, bodyStart, out);
  htmlRefs(text, lines, ranges, bodyStart, out);
  out.sort((a, b) => a.start - b.start || a.tStart - b.tStart);
  return out.filter((r) => r.target && !isExternalTarget(r.decoded) && !r.decoded.startsWith('#'));
}

// Canvas files list vault files in JSON nodes; text nodes hold Markdown.
function extractCanvasReferences(json, options = {}) {
  let data;
  try { data = JSON.parse(json); } catch { return []; }
  const out = [];
  const nodes = data && Array.isArray(data.nodes) ? data.nodes : [];
  for (const node of nodes) {
    if (node && node.type === 'file' && typeof node.file === 'string' && !isExternalTarget(node.file)) {
      out.push(makeRef({ style: 'canvas', embed: true, target: node.file, start: 0, end: 0, tStart: 0, tEnd: 0, line: 1 }));
    } else if (node && node.type === 'text' && typeof node.text === 'string') {
      for (const r of extractReferences(node.text, options)) out.push({ ...r, canvasText: true, line: 1 });
    }
  }
  return out;
}

module.exports = { DEFAULT_FRONTMATTER_KEYS, splitLines, analyzeStructure, extractReferences, extractCanvasReferences, lineNumberAt };
