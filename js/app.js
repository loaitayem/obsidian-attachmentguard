// Page controller. All user-controlled text (notes, file names, findings) reaches the DOM through
// textContent only; this file never builds markup from strings.
import { PRESETS, DEFAULT_PRESET } from './presets.js';
import { parseNotes, parseInventory, auditVirtualVault, buildPlan, collectFindings, exportMarkdownTable, exportReportJson, formatBytes } from './vault-tools.js';

const $ = (id) => document.getElementById(id);
const TYPE_LABEL = { orphan: 'Orphan', broken: 'Broken embed', case: 'Case mismatch', duplicate: 'Duplicate', oversized: 'Oversized' };
const state = { filter: 'all', text: '', run: 0, last: null, preset: DEFAULT_PRESET };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fill(parent, children) {
  parent.replaceChildren(...children);
}

function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

function verdictText(report, plan) {
  const s = report.summary;
  const total = s.orphanCount + s.brokenCount + s.caseMismatchCount + s.duplicateCopies + s.oversizedCount;
  if (!total) return `No findings in ${plural(s.notesScanned, 'note', 'notes')} and ${plural(s.attachmentCount, 'attachment', 'attachments')}: every file is linked, every embed resolves with the right case, and nothing is stored twice.`;
  return `${plural(total, 'finding', 'findings')}: ${plural(s.orphanCount, 'orphan', 'orphans')}, ${plural(s.brokenCount, 'broken embed', 'broken embeds')}, ${plural(s.caseMismatchCount, 'case mismatch', 'case mismatches')}, ${plural(s.duplicateCopies, 'duplicate copy', 'duplicate copies')}. A quarantine would free ${formatBytes(plan.reclaimableBytes)} without deleting anything.`;
}

function renderFindings() {
  const { report } = state.last;
  const all = collectFindings(report);
  const q = state.text.trim().toLowerCase();
  const rows = all.filter((f) => (state.filter === 'all' || f.type === state.filter) && (!q || `${f.where} ${f.detail}`.toLowerCase().includes(q)));
  fill($('findings-body'), rows.map((f) => {
    const tr = el('tr');
    tr.dataset.type = f.type;
    tr.append(el('td', `type ${f.type}`, TYPE_LABEL[f.type]), el('td', 'where', f.where), el('td', 'detail', f.detail), el('td', 'size', f.size === null ? '' : formatBytes(f.size)));
    return tr;
  }));
  const empty = $('findings-empty');
  empty.hidden = rows.length > 0;
  empty.textContent = all.length ? 'No findings match this filter.' : 'No findings.';
  document.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === state.filter)));
}

function renderPlan(plan) {
  const v = plan.verification;
  $('plan-verify').textContent = `Quarantine folder: ${plan.folder}/ (the timestamp is filled in when the plugin runs; undo-manifest.json goes inside). Checked after the plan: broken embeds ${v.brokenBefore} to ${v.brokenAfter}, new broken embeds ${v.newBrokenEmbeds}, orphans left ${v.orphansAfter}, case mismatches left ${v.caseMismatchesAfter}, duplicate groups left ${v.duplicateGroupsAfter}.`;
  fill($('plan-moves'), plan.moves.length ? plan.moves.map((m) => el('li', '', `${m.reason}: ${m.from} -> ${m.to} (${formatBytes(m.size)})`)) : [el('li', '', 'Nothing to move.')]);
  fill($('plan-diff'), plan.diff.length ? plan.diff.map((d) => {
    const li = el('li');
    li.append(el('span', 'where', `${d.note}:${d.line}`), el('span', 'del', `- ${d.before}`), el('span', 'add', `+ ${d.after}`));
    return li;
  }) : [el('li', '', 'No links need rewriting.')]);
  fill($('plan-skipped'), plan.skipped.length ? plan.skipped.map((s) => el('li', '', `${s.path}: ${s.reason}`)) : [el('li', '', 'Nothing was held back.')]);
}

function render() {
  const { report, plan } = state.last;
  const s = report.summary;
  $('count-orphans').textContent = String(s.orphanCount);
  $('count-broken').textContent = String(s.brokenCount);
  $('count-case').textContent = String(s.caseMismatchCount);
  $('count-duplicates').textContent = String(s.duplicateCopies);
  $('count-reclaim').textContent = String(s.reclaimableMb);
  $('verdict').textContent = verdictText(report, plan);
  renderFindings();
  renderPlan(plan);
}

async function run() {
  const token = ++state.run;
  const n = parseNotes($('notes-input').value);
  const i = parseInventory($('inventory-input').value);
  const warnings = n.warnings.concat(i.warnings);
  const box = $('input-warnings');
  box.hidden = warnings.length === 0;
  fill(box, warnings.map((w) => el('li', '', w)));
  const vault = { notes: n.notes, files: i.files };
  try {
    const report = await auditVirtualVault(vault);
    const plan = await buildPlan(vault);
    if (token !== state.run) return;
    state.last = { report, plan };
    render();
    document.body.dataset.audit = String(token);
  } catch (err) {
    if (token === state.run) $('verdict').textContent = `Could not audit this input: ${err && err.message ? err.message : 'unknown error'}`;
  }
}

function loadPreset(id) {
  const p = PRESETS.find((x) => x.id === id) || PRESETS[0];
  state.preset = p.id;
  $('notes-input').value = p.notes;
  $('inventory-input').value = p.inventory;
  $('preset-blurb').textContent = p.blurb;
  document.querySelectorAll('[data-preset]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.preset === p.id)));
  return run();
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $('export-status').textContent = `Downloaded ${name} (${new TextEncoder().encode(text).length} bytes). Nothing was uploaded.`;
}

async function egressTest() {
  const out = $('egress-result');
  out.textContent = 'Trying...';
  try {
    await fetch(location.href, { cache: 'no-store' });
    out.textContent = 'The request was NOT blocked. Do not paste private data here.';
  } catch {
    out.textContent = 'Blocked by the browser: this page may not make any request, not even to its own server.';
  }
}

function init() {
  const row = $('preset-row');
  row.append(el('span', 'label', 'Presets:'));
  for (const p of PRESETS) {
    const b = el('button', 'chip', p.label);
    b.type = 'button';
    b.dataset.preset = p.id;
    b.addEventListener('click', () => loadPreset(p.id));
    row.append(b);
  }
  let timer = null;
  const later = () => { clearTimeout(timer); timer = setTimeout(run, 120); };
  $('notes-input').addEventListener('input', later);
  $('inventory-input').addEventListener('input', later);
  document.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => { state.filter = b.dataset.filter; if (state.last) renderFindings(); }));
  $('filter-text').addEventListener('input', (e) => { state.text = e.target.value; if (state.last) renderFindings(); });
  $('btn-json').addEventListener('click', () => state.last && download('attachmentguard-report.json', exportReportJson(state.last.report, state.last.plan), 'application/json'));
  $('btn-md').addEventListener('click', () => state.last && download('attachmentguard-report.md', exportMarkdownTable(state.last.report, state.last.plan), 'text/markdown'));
  $('btn-egress-test').addEventListener('click', egressTest);
  return loadPreset(DEFAULT_PRESET);
}

init();
