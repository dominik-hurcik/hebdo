// Hebdo UI. The DOM is the source of truth while editing; it is serialized to Markdown on save.
const { invoke } = window.__TAURI__.core;
const $ = s => document.querySelector(s);
const editor = $('#editor'), titleEl = $('#title'), treeEl = $('#tree');

const TEXT = new Set(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'todo', 'quote', 'callout']);
const CALLOUT_KINDS = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'];
const CALLOUT_ICONS = { NOTE: '💡', TIP: '✨', IMPORTANT: '❗', WARNING: '⚠️', CAUTION: '🔥' };
const LIST = MD.LIST;
const ITEMS = [
  { type: 'p', label: 'Text', hint: '', keys: 'text paragraph plain' },
  { type: 'h1', label: 'Heading 1', hint: '#', keys: 'h1 heading title big' },
  { type: 'h2', label: 'Heading 2', hint: '##', keys: 'h2 heading subtitle' },
  { type: 'h3', label: 'Heading 3', hint: '###', keys: 'h3 heading small' },
  { type: 'ul', label: 'Bulleted list', hint: '-', keys: 'bullet list unordered ul' },
  { type: 'ol', label: 'Numbered list', hint: '1.', keys: 'numbered list ordered ol' },
  { type: 'todo', label: 'To-do list', hint: '[]', keys: 'todo task checkbox check' },
  { type: 'table', label: 'Table', hint: '', keys: 'table grid' },
  { type: 'code', label: 'Code', hint: '```', keys: 'code snippet pre' },
  { type: 'quote', label: 'Quote', hint: '>', keys: 'quote blockquote' },
  { type: 'callout', label: 'Callout', hint: '', keys: 'callout note info box' },
  { type: 'divider', label: 'Divider', hint: '---', keys: 'divider line hr separator' },
  { type: 'image', label: 'Image…', hint: '', keys: 'image picture photo screenshot' },
];
const SHORTCUTS = [[/^#\s/, 'h1'], [/^##\s/, 'h2'], [/^###\s/, 'h3'], [/^[-*+]\s/, 'ul'], [/^1[.)]\s/, 'ol'], [/^\[\s?\]\s/, 'todo'], [/^>\s/, 'quote']];

// Shortcut labels are written Mac style (⌘N). On Windows they read Ctrl+N, and the handlers accept Ctrl.
const IS_WIN = navigator.userAgent.includes('Windows');
const hasMod = e => IS_WIN ? e.ctrlKey : e.metaKey;
const MAC_LINE_KEYS = { p: 'ArrowUp', n: 'ArrowDown' };
const lineKey = e => !IS_WIN && e.ctrlKey && !e.metaKey && !e.altKey && MAC_LINE_KEYS[e.key] || e.key;
const MOD_NAMES = { '⌘': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' };
const keys = s => IS_WIN
  ? s.replace(/([⌘⌥⇧]+)(\S)/g, (_, m, k) => Object.keys(MOD_NAMES).filter(c => m.includes(c)).map(c => MOD_NAMES[c]).join('+') + '+' + k)
  : s;
if (IS_WIN) {
  document.body.classList.add('win');
  document.querySelectorAll('kbd, [title]').forEach(el => {
    if (el.title) el.title = keys(el.title);
    if (el.tagName === 'KBD') el.textContent = keys(el.textContent);
  });
}

let current = null;      // open note path, relative to the notes root
let lastSaved = null;    // Markdown last read from / written to disk for `current`
let draftNote = false;   // true for an untouched calendar day/week not yet written to disk
let saveTimer = null, renameTimer = null;
let selectedDir = '';
let rootDir = '';
let treeJson = '';
let queue = Promise.resolve();
let pageList = [];
const unsaved = new Map();
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const openDirs = new Set(store.get('openDirs', []));
const journalPaths = new Set();
let calYear = new Date().getFullYear(), calMonth = new Date().getMonth();

// View preferences stay on this Mac, separate from Markdown content.
const pageViews = store.get('pageViews', {});
const pageView = $('#page-view');
function applyPageView() {
  const view = pageViews[current] || {};
  const zoom = [100, 90, 80, 70].includes(view.zoom) ? view.zoom : 100;
  $('#page').style.setProperty('--view-zoom', zoom / 100);
  $('#page').classList.toggle('full-width', view.wide === true);
  $('#view-wide').checked = view.wide === true;
  $('#view-zoom').value = zoom;
  pageView.hidden = !current;
  pageView.open = false;
}
pageView.addEventListener('change', () => {
  if (!current) return;
  pageViews[current] = { wide: $('#view-wide').checked, zoom: Number($('#view-zoom').value) };
  store.set('pageViews', pageViews);
  applyPageView();
});
document.addEventListener('pointerdown', e => {
  if (!pageView.contains(e.target)) pageView.open = false;
});
pageView.addEventListener('keydown', e => {
  if (e.key === 'Escape') { pageView.open = false; pageView.querySelector('summary').focus(); }
});
function remapPageViews(from, to) {
  for (const path of Object.keys(pageViews)) {
    if (path === from || path.startsWith(from + '/')) {
      pageViews[to + path.slice(from.length)] = pageViews[path];
      delete pageViews[path];
    }
  }
  store.set('pageViews', pageViews);
}

// ---------- helpers ----------
const base = p => p.split('/').pop().replace(/\.md$/, '');
const nameOf = p => base(p).replace(/\.excalidraw$/, '');
const dirOf = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
const content = b => b.querySelector('.content');
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = String(msg);
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), ms);
}
// Every disk operation runs in order, so saves, renames and reloads never interleave.
function enqueue(fn) {
  const p = queue.then(fn);
  queue = p.catch(() => {});
  return p;
}

function caretOffset(el) {
  const sel = getSelection();
  if (!sel.rangeCount || !el.contains(sel.anchorNode)) return 0;
  const r = sel.getRangeAt(0), pre = document.createRange();
  pre.selectNodeContents(el);
  pre.setEnd(r.startContainer, r.startOffset);
  return pre.toString().length;
}
function rangeAt(el, start, end = start) {
  const r = document.createRange();
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let pos = 0, node, started = false;
  while ((node = w.nextNode())) {
    const len = node.length;
    if (!started && start <= pos + len) { r.setStart(node, start - pos); started = true; }
    if (started && end <= pos + len) { r.setEnd(node, end - pos); return r; }
    pos += len;
  }
  r.selectNodeContents(el);
  r.collapse(false);
  return r;
}
function placeCaret(el, where) {
  el.focus();
  const len = el.textContent.length;
  const r = rangeAt(el, where === 'end' ? len : Math.min(where, len));
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}
function atEdge(el, up) {
  if (!el.textContent) return true;
  const sel = getSelection();
  if (!sel.rangeCount || !sel.isCollapsed) return false;
  const rect = sel.getRangeAt(0).getClientRects()[0];
  if (!rect) return up ? caretOffset(el) === 0 : caretOffset(el) === el.textContent.length;
  const er = el.getBoundingClientRect();
  const lh = parseFloat(getComputedStyle(el).lineHeight) || 22;
  return up ? rect.top - er.top < lh * 0.7 : er.bottom - rect.bottom < lh * 0.7;
}
function cleanEmpty(el) { if (!el.textContent) el.innerHTML = ''; }

// ---------- inline HTML -> Markdown ----------
function wrap(t, m) {
  if (!t.trim()) return t;
  const lead = t.match(/^\s*/)[0], trail = t.match(/\s*$/)[0];
  return lead + m + t.trim() + m + trail;
}
// `lines` keeps line breaks (callouts). Everywhere else a block's text is one line.
function htmlToMd(node, lines) {
  let s = '';
  for (const n of node.childNodes) {
    if (n.nodeType === 3) { s += n.nodeValue.replace(/ /g, ' ').replace(/\n/g, lines ? '\n' : ' '); continue; }
    if (n.nodeType !== 1) continue;
    const tag = n.nodeName;
    if (tag === 'BR') { s += lines ? '\n' : ' '; continue; }
    if (tag === 'CODE') { s += n.textContent ? '`' + n.textContent + '`' : ''; continue; }
    const inner = htmlToMd(n, lines);
    if (tag === 'B' || tag === 'STRONG') s += wrap(inner, '**');
    else if (tag === 'I' || tag === 'EM') s += wrap(inner, '*');
    else if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') s += wrap(inner, '~~');
    else if (tag === 'A') {
      if (n.hasAttribute('data-bare')) { s += inner; continue; }
      const page = n.dataset.page;
      if (page) {
        const label = n.textContent.replace(/[[\]|\n]/g, ' ').trim();
        s += !label ? '' : label === page ? `[[${page}]]` : `[[${page}|${label}]]`;
        continue;
      }
      const href = n.getAttribute('href') || n.dataset.href;
      s += inner && href ? `[${inner}](${href})` : inner;
    }
    else if (tag === 'DIV' || tag === 'P') s += (s ? (lines ? '\n' : ' ') : '') + inner;
    else s += inner;
  }
  return s;
}

// ---------- blocks ----------
function linkTitles(el) {
  el.querySelectorAll('a').forEach(a => {
    const opens = a.getAttribute('href') || a.dataset.page;
    a.title = opens ? keys('⌘+Click to open ') + opens : a.dataset.href || '';
  });
}

const isWeb = target => /^(https?:|mailto:)/i.test(target);
function decodePath(target) {
  try { return decodeURIComponent(target); } catch { return target; }
}
function pathFrom(dir, target) {
  const out = target.startsWith('/') || !dir ? [] : dir.split('/');
  for (const part of decodePath(target).split('/')) {
    if (part === '..') { if (!out.length) return null; out.pop(); }
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/') || null;
}
function findPage(target, isRelative = false) {
  const dir = dirOf(current || '');
  const name = target.split('#')[0].trim().replace(/\.md$/i, '').toLowerCase();
  if (!name) return null;
  const isAt = path => p => p.path.toLowerCase() === path || p.path.toLowerCase() === path + '.md';
  const near = pathFrom(dir, name);
  const titled = pageList.filter(p => p.title.toLowerCase() === name);
  const nearby = near && pageList.find(isAt(near.toLowerCase())), fromTop = pageList.find(isAt(name));
  const found = name.includes('/') && !isRelative ? fromTop || nearby : nearby || fromTop;
  return (found || titled[0])?.path || null;
}
async function openPageLink(target) {
  const found = findPage(target);
  if (found) return openNote(found);
  const name = target.split('#')[0].trim().replace(/\.md$/i, '').replace(/[\\:*?"<>|]/g, '-');
  if (!name) return;
  const dir = dirOf(current || '');
  await flush();
  try {
    const path = await invoke('open_or_create_note', { path: (name.includes('/') || !dir ? '' : dir + '/') + name + '.md', template: '' });
    await refreshTree(true);
    await openNote(path);
  } catch (err) { toast(err); }
}

const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
  'image/avif': 'avif', 'image/heic': 'heic', 'image/bmp': 'bmp', 'image/tiff': 'tiff' };
const imageUrls = new Map();
function forgetImages() {
  for (const url of imageUrls.values()) URL.revokeObjectURL(url);
  imageUrls.clear();
}
function imagePaths(src) {
  const target = src.replace(/[?#].*$/, '');
  const inRoot = target.replace(/^(\.{1,2}\/)+/, '');
  return [...new Set([pathFrom(dirOf(current || ''), target), pathFrom('', inRoot)])].filter(Boolean);
}
async function showImage(el, src) {
  const paths = imagePaths(src), img = el.querySelector('img');
  const known = paths.find(p => imageUrls.has(p));
  if (known) { img.src = imageUrls.get(known); return; }
  const page = current;
  for (const path of paths) {
    try {
      const bytes = await invoke('read_image', { path });
      if (page !== current) return;
      const ext = path.split('.').pop().toLowerCase();
      const type = Object.keys(IMAGE_EXT).find(t => IMAGE_EXT[t] === ext) || 'image/' + ext;
      if (!imageUrls.has(path)) imageUrls.set(path, URL.createObjectURL(new Blob([bytes], { type })));
      img.src = imageUrls.get(path);
      return;
    } catch {}
  }
  img.replaceWith(Object.assign(document.createElement('span'), { className: 'image-note', textContent: 'Image not found: ' + src }));
}
const pickedImages = files => [...files || []].filter(f => IMAGE_EXT[f.type]);
async function insertImages(block, files) {
  const page = current;
  if (!page) return;
  for (const f of files) {
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const path = await invoke('save_image', bytes, { headers: { 'image-type': IMAGE_EXT[f.type] } });
      if (page !== current) return toast('The image is in ' + path);
      const up = '../'.repeat(dirOf(page) ? dirOf(page).split('/').length : 0);
      const at = block.isConnected ? block : editor.lastElementChild;
      insertBlocks(at, [{ type: 'image', text: `![](${up}${path})` }, ...(at.nextElementSibling ? [] : [{ type: 'p' }])]);
      block = document.activeElement.closest('.block') || editor.lastElementChild;
    } catch (err) { toast(err); }
  }
}
function pickImage(block) {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', multiple: true });
  input.onchange = () => insertImages(block, pickedImages(input.files));
  input.click();
}
function makeBlock(b) {
  const el = document.createElement('div');
  el.className = 'block';
  el.dataset.type = b.type;
  if (b.orig) el._orig = b.orig; // how the block stood in the file, see md.js
  const indent = LIST.has(b.type) ? b.indent || 0 : 0;
  el.dataset.indent = indent;
  el.style.marginLeft = indent * 26 + 'px';

  if (TEXT.has(b.type)) {
    if (b.type === 'todo') {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'check';
      cb.checked = !!b.checked;
      el.classList.toggle('done', cb.checked);
      el.append(cb);
    }
    if (b.type === 'callout') {
      const kind = (b.kind || 'NOTE').toUpperCase();
      el.dataset.kind = kind;
      el.insertAdjacentHTML('beforeend', `<span class="callout-icon" title="${kind} — click to change">${CALLOUT_ICONS[kind] || '💡'}</span>`);
    }
    const c = document.createElement('div');
    c.className = 'content';
    c.contentEditable = 'true';
    c.innerHTML = MD.inlineToHtml(b.text || '');
    linkTitles(c);
    el.append(c);
  } else if (b.type === 'code') {
    el.innerHTML = '<div class="code-bar"><input class="lang" placeholder="language" spellcheck="false" list="lang-list"><button class="copy" tabindex="-1">Copy</button></div>' +
      '<div class="code-wrap"><pre class="hl" aria-hidden="true"></pre></div>';
    el.querySelector('.lang').value = b.lang || '';
    const pre = document.createElement('pre');
    pre.className = 'content';
    pre.contentEditable = 'plaintext-only';
    pre.spellcheck = false;
    pre.setAttribute('autocorrect', 'off');
    pre.textContent = b.text || '';
    el.querySelector('.code-wrap').append(pre);
    highlight(el);
  } else if (b.type === 'table') {
    const rows = b.rows || [['', '', ''], ['', '', ''], ['', '', '']];
    const t = document.createElement('table');
    rows.forEach((r, ri) => {
      const tr = t.insertRow();
      r.forEach(c => {
        const cell = document.createElement(ri ? 'td' : 'th');
        cell.className = 'cell';
        cell.contentEditable = 'true';
        cell.innerHTML = MD.inlineToHtml(c);
        linkTitles(cell);
        tr.append(cell);
      });
    });
    const wrapEl = document.createElement('div');
    wrapEl.className = 'table-wrap';
    wrapEl.append(t);
    el.append(wrapEl);
    el.insertAdjacentHTML('beforeend', '<div class="table-ctl">' +
      '<button data-op="row+" tabindex="-1">+ Row</button><button data-op="col+" tabindex="-1">+ Column</button>' +
      '<button data-op="row-" tabindex="-1">− Row</button><button data-op="col-" tabindex="-1">− Column</button>' +
      '<button data-op="del" tabindex="-1">Delete table</button></div>');
  } else if (b.type === 'divider') {
    el.tabIndex = 0;
    el.innerHTML = '<hr>';
  } else if (b.type === 'image') {
    el.tabIndex = 0;
    el.dataset.md = b.text;
    const { alt, src } = MD.imageParts(b.text);
    if (isWeb(src)) {
      const a = Object.assign(document.createElement('a'), { className: 'image-note', textContent: 'Image on the web: ' + (alt || src) });
      a.setAttribute('href', src);
      el.append(a);
      linkTitles(el);
    } else {
      el.append(Object.assign(document.createElement('img'), { alt, draggable: false }));
      showImage(el, src);
    }
  }
  return el;
}

// Syntax colors: the editable <pre> has transparent text and sits on top of a highlighted copy.
// This keeps the caret, selection and undo of a plain editable field.
function highlight(block) {
  const text = content(block).textContent;
  const langEl = block.querySelector('.lang');
  const lang = langEl.value.trim().toLowerCase();
  let html;
  try {
    if (lang && hljs.getLanguage(lang)) html = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
    else if (!lang && text.length < 20000) {
      const r = hljs.highlightAuto(text);
      html = r.value;
      langEl.placeholder = r.language && r.relevance > 4 ? r.language + ' (auto)' : 'language';
    }
  } catch {}
  block.querySelector('.hl').innerHTML = (html ?? MD.esc(text)) + '\n';
}

function readBlock(el) {
  const type = el.dataset.type, indent = +el.dataset.indent || 0;
  let out = { type };
  if (TEXT.has(type)) {
    const text = htmlToMd(content(el), type === 'callout').replace(/[ \t]+$/gm, '').trim();
    out = { type, indent, text, checked: el.querySelector('.check')?.checked };
    if (type === 'callout') out.kind = el.dataset.kind || 'NOTE';
  } else if (type === 'code') out = { type, lang: el.querySelector('.lang').value.trim(), text: content(el).innerText.replace(/\n$/, '') };
  else if (type === 'table') out = { type, rows: [...el.querySelectorAll('tr')].map(tr => [...tr.cells].map(c => htmlToMd(c).trim())) };
  else if (type === 'image') out.text = el.dataset.md;
  if (el._orig) out.orig = el._orig;
  return out;
}

function focusBlock(b, where) {
  if (!b) return;
  if (b.dataset.type === 'divider' || b.dataset.type === 'image') return b.focus();
  if (b.dataset.type === 'table') {
    const cells = b.querySelectorAll('.cell');
    return placeCaret(where === 'end' ? cells[cells.length - 1] : cells[0], where);
  }
  placeCaret(content(b), where);
}

function renumber() {
  const counters = [];
  for (const b of editor.children) {
    const t = b.dataset.type, lvl = +b.dataset.indent || 0;
    if (t === 'ol') {
      counters.length = lvl + 1;
      // A list that began at another number in the file still begins there.
      const o = b._orig, start = o && o.type === 'ol' && o.first ? o.n : 1;
      b.dataset.num = counters[lvl] = counters[lvl] == null ? start : counters[lvl] + 1;
    } else if (!LIST.has(t)) counters.length = 0;
  }
}

function changed() {
  scheduleSave();
  clearTimeout(snapTimer);
  snapTimer = setTimeout(snapshot, 600);
}

// Replace a block with one of another type; returns the new block.
function setType(block, type, caret = 0) {
  const old = readBlock(block);
  const flat = (old.text || '').replace(/\n/g, ' '); // only code and callouts hold several lines
  let nb;
  if (type === 'divider') {
    nb = makeBlock({ type });
    const after = makeBlock({ type: 'p', text: flat });
    block.replaceWith(nb, after);
    focusBlock(after, 0);
  } else if (type === 'table') {
    nb = makeBlock({ type });
    block.replaceWith(nb);
    if (old.text) nb.before(makeBlock({ type: 'p', text: flat }));
    focusBlock(nb, 0);
  } else if (type === 'code') {
    nb = makeBlock({ type, text: old.type === 'table' ? '' : old.text || '' });
    block.replaceWith(nb);
    placeCaret(content(nb), 'end');
  } else {
    nb = makeBlock({ type, text: type === 'callout' ? old.text || '' : flat, indent: old.indent, checked: false });
    block.replaceWith(nb);
    placeCaret(content(nb), caret);
  }
  renumber();
  changed();
  return nb;
}

function insertAfter(block, type) {
  const nb = makeBlock({ type });
  block.after(nb);
  if (type === 'divider') {
    const p = makeBlock({ type: 'p' });
    nb.after(p);
    focusBlock(p, 0);
  } else focusBlock(nb, 0);
  renumber();
  changed();
  return nb;
}

function setIndent(block, n) {
  if (!LIST.has(block.dataset.type)) return;
  n = Math.max(0, Math.min(6, n));
  block.dataset.indent = n;
  block.style.marginLeft = n * 26 + 'px';
  renumber();
  changed();
}

function splitBlock(block) {
  const c = content(block), type = block.dataset.type;
  if (LIST.has(type) && !c.textContent.trim()) {
    if (+block.dataset.indent > 0) setIndent(block, +block.dataset.indent - 1);
    else setType(block, 'p');
    return;
  }
  const nextType = LIST.has(type) ? type : 'p';
  if (caretOffset(c) === 0 && c.textContent) {
    // Enter at the very start: open an empty line above, keep the caret where it is.
    block.before(makeBlock({ type: LIST.has(type) ? type : 'p', indent: +block.dataset.indent }));
    renumber();
    changed();
    return;
  }
  const r = getSelection().getRangeAt(0);
  r.deleteContents();
  const tail = document.createRange();
  tail.setStart(r.startContainer, r.startOffset);
  tail.setEnd(c, c.childNodes.length);
  const frag = tail.extractContents();
  const nb = makeBlock({ type: nextType, indent: +block.dataset.indent });
  content(nb).append(frag);
  cleanEmpty(c);
  cleanEmpty(content(nb));
  block.after(nb);
  placeCaret(content(nb), 0);
  renumber();
  changed();
}

function backspaceAtStart(block) {
  const type = block.dataset.type, c = content(block);
  if (type !== 'p') {
    if (LIST.has(type) && +block.dataset.indent > 0) setIndent(block, +block.dataset.indent - 1);
    else setType(block, 'p');
    return;
  }
  const prev = block.previousElementSibling;
  if (!prev) return;
  if (prev.dataset.type === 'divider') { prev.remove(); changed(); return; }
  if (TEXT.has(prev.dataset.type)) {
    const pc = content(prev), len = pc.textContent.length;
    cleanEmpty(pc);
    while (c.firstChild) pc.append(c.firstChild);
    block.remove();
    placeCaret(pc, len);
  } else {
    if (!c.textContent) block.remove();
    focusBlock(prev, 'end');
  }
  renumber();
  changed();
}

function aroundCaret(c) {
  const r = getSelection().getRangeAt(0), before = document.createRange(), after = document.createRange();
  before.selectNodeContents(c);
  before.setEnd(r.startContainer, r.startOffset);
  after.selectNodeContents(c);
  after.setStart(r.endContainer, r.endOffset);
  return { before: htmlToMd(before.cloneContents(), true), after: htmlToMd(after.cloneContents(), true) };
}

function splitCallout(block) {
  const c = content(block), { before, after } = aroundCaret(c);
  const onEmptyLastLine = !after.trim() && before.endsWith('\n');
  if (c.textContent.trim() && !onEmptyLastLine) return document.execCommand('insertLineBreak');
  c.innerHTML = MD.inlineToHtml(readBlock(block).text);
  linkTitles(c);
  insertAfter(block, 'p');
}

function deleteAtEnd(block) {
  const next = block.nextElementSibling, c = content(block);
  if (!next) return;
  const isEmptyText = block.dataset.type === 'p' && !c.textContent;
  if (isEmptyText) {
    block.remove();
    focusBlock(next, 0);
  } else if (TEXT.has(next.dataset.type) && next.dataset.type !== 'callout') {
    const len = c.textContent.length;
    if (c.lastChild?.nodeName === 'BR') c.lastChild.remove();
    c.append(...content(next).childNodes);
    next.remove();
    placeCaret(c, len);
  } else if (next.dataset.type === 'divider') next.remove();
  else return focusBlock(next, 0);
  renumber();
  changed();
}

const TYPED_BEFORE = '(?:^|[^\\w*~`![])';
const TYPED_CHUNKS = [
  /\*\*[^*\s](?:[^*]*[^*\s])?\*\*/, /\*[^*\s](?:[^*]*[^*\s])?\*/, /_[^_\s](?:[^_]*[^_\s])?_/,
  /~~[^~\s](?:[^~]*[^~\s])?~~/, /`[^`]+`/, /\[\[[^[\]]+\]\]/, /\[[^[\]]+\]\([^()\s]+\)/,
].map(re => new RegExp(TYPED_BEFORE + '(' + re.source + ')([\\s.,;:!?)]?)$'));
const TYPED_ADDRESS = /(?:^|[\s(])(https?:\/\/[^\s]+)(\s?)$/;
function formatTyped(atEnd = false) {
  const sel = getSelection(), node = sel.anchorNode, at = sel.anchorOffset;
  if (!sel.isCollapsed || node?.nodeType !== 3 || node.parentElement.closest('a, code')) return;
  const typed = node.data.slice(0, at);
  const m = [...TYPED_CHUNKS, TYPED_ADDRESS].map(re => typed.match(re)).find(x => x && (atEnd || x[2]));
  if (!m) return;
  const holder = document.createElement('template');
  holder.innerHTML = MD.inlineToHtml(m[1]);
  if (!holder.content.firstElementChild) return;
  linkTitles(holder.content);
  const end = at - m[2].length, r = document.createRange();
  r.setStart(node, end - m[1].length);
  r.setEnd(node, end);
  r.deleteContents();
  const last = holder.content.lastChild;
  r.insertNode(holder.content);
  if (m[2]) sel.collapse(last.nextSibling, m[2].length);
  else { r.setStartAfter(last); r.collapse(true); sel.removeAllRanges(); sel.addRange(r); }
}

function moveBlock(block, up) {
  const sib = up ? block.previousElementSibling : block.nextElementSibling;
  if (!sib) return;
  const sel = getSelection(), r = sel.rangeCount ? sel.getRangeAt(0) : null;
  up ? sib.before(block) : sib.after(block);
  if (r) { sel.removeAllRanges(); sel.addRange(r); }
  renumber();
  changed();
}

function tableOp(block, op, cell) {
  const { rows } = readBlock(block);
  const ri = cell ? cell.parentElement.rowIndex : rows.length - 1;
  const ci = cell ? cell.cellIndex : rows[0].length - 1;
  if (op === 'del') {
    const p = makeBlock({ type: 'p' });
    block.replaceWith(p);
    focusBlock(p, 0);
    changed();
    return;
  }
  if (op === 'row+') rows.splice(ri + 1, 0, rows[0].map(() => ''));
  if (op === 'col+') rows.forEach(r => r.splice(ci + 1, 0, ''));
  if (op === 'row-' && rows.length > 1) rows.splice(ri, 1);
  if (op === 'col-' && rows[0].length > 1) rows.forEach(r => r.splice(ci, 1));
  const nb = makeBlock({ type: 'table', rows, orig: block._orig });
  block.replaceWith(nb);
  const t = nb.querySelector('table');
  const r2 = Math.min(op === 'row+' ? ri + 1 : ri, t.rows.length - 1);
  const c2 = Math.min(op === 'col+' ? ci + 1 : ci, t.rows[0].cells.length - 1);
  placeCaret(t.rows[r2].cells[c2], 0);
  changed();
}

// ---------- slash menu ----------
const slashEl = $('#slash');
let slash = null; // { block, el, start, items, index }

function openSlash(block, el, start, trigger = '/') {
  slash = { block, el, start, trigger, items: [], index: 0 };
  renderSlash();
}
function closeSlash() { slash = null; slashEl.hidden = true; }
function pageItems(q) {
  const shared = new Set();
  const seen = new Set();
  for (const p of pageList) { const t = p.title.toLowerCase(); seen.has(t) ? shared.add(t) : seen.add(t); }
  return pageList
    .filter(p => p.path !== current && !isSketch(p.path) && !/[[\]|]/.test(p.path) && p.title.toLowerCase().includes(q))
    .slice(0, 20)
    .map(p => ({ page: shared.has(p.title.toLowerCase()) ? p.path.replace(/\.md$/, '') : p.title, label: p.title, hint: dirOf(p.path) }));
}
function renderSlash() {
  const q = slash.el.textContent.slice(slash.start + slash.trigger.length, caretOffset(slash.el)).toLowerCase().trim();
  slash.items = slash.trigger === '[[' ? pageItems(q) : ITEMS.filter(i => !q || i.label.toLowerCase().includes(q) || i.keys.includes(q));
  if (!slash.items.length) return closeSlash();
  slash.index = Math.min(slash.index, slash.items.length - 1);
  slashEl.innerHTML = slash.items.map((it, i) =>
    `<div class="popup-item${i === slash.index ? ' sel' : ''}" data-i="${i}"><span>${MD.esc(it.label)}</span><span class="hint">${MD.esc(it.hint)}</span></div>`).join('');
  const r = getSelection().getRangeAt(0).getClientRects()[0] || slash.el.getBoundingClientRect();
  slashEl.hidden = false;
  const below = r.bottom + 6 + slashEl.offsetHeight < innerHeight;
  slashEl.style.left = Math.min(r.left, innerWidth - slashEl.offsetWidth - 8) + 'px';
  slashEl.style.top = (below ? r.bottom + 6 : r.top - slashEl.offsetHeight - 6) + 'px';
  slashEl.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
function applySlash(i) {
  const { block, el, start, trigger } = slash;
  const item = slash.items[i];
  const end = caretOffset(el);
  closeSlash();
  const typed = rangeAt(el, start, Math.max(end, start + trigger.length));
  typed.deleteContents();
  if (item.page) {
    const a = Object.assign(document.createElement('a'), { textContent: item.page });
    a.dataset.page = item.page;
    const space = document.createTextNode(' ');
    typed.insertNode(space);
    typed.insertNode(a);
    linkTitles(el);
    getSelection().collapse(space, 1);
    return changed();
  }
  cleanEmpty(el);
  if (item.type === 'image') { placeCaret(el, start); changed(); return pickImage(block); }
  if (!el.textContent.trim()) setType(block, item.type);
  else insertAfter(block, item.type);
}
function slashKey(e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const n = slash.items.length;
    slash.index = (slash.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    renderSlash();
  } else if (e.key === 'Enter' || e.key === 'Tab') applySlash(slash.index);
  else if (e.key === 'Escape') closeSlash();
  else return false;
  e.preventDefault();
  return true;
}
slashEl.addEventListener('mousedown', e => {
  e.preventDefault();
  const it = e.target.closest('.popup-item');
  if (it) applySlash(+it.dataset.i);
});

// ---------- editor events ----------
editor.addEventListener('keydown', e => {
  if (slash && slashKey(e)) return;
  const block = e.target.closest('.block');
  if (!block) return;
  const type = block.dataset.type;
  const mod = hasMod(e);

  // Cmd+A: first selects the block's text, a second press selects every block.
  if (mod && !e.shiftKey && e.key === 'a') {
    const field = e.target.closest('.content, .cell');
    const sel = getSelection();
    if (field && (!field.textContent || sel.toString().length >= field.textContent.length)) {
      e.preventDefault();
      selectBlocks(editor.firstElementChild, editor.lastElementChild);
    }
    return;
  }
  if (mod && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    return moveBlock(block, e.key === 'ArrowUp');
  }

  if (e.target.classList.contains('lang')) {
    if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); placeCaret(content(block), 0); }
    return;
  }

  if (type === 'divider' || type === 'image') {
    if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      const prev = block.previousElementSibling, next = block.nextElementSibling;
      block.remove();
      if (!prev && !next) editor.append(makeBlock({ type: 'p' }));
      prev ? focusBlock(prev, 'end') : focusBlock(next || editor.firstElementChild, 0);
      changed();
    } else if (e.key === 'Enter') { e.preventDefault(); insertAfter(block, 'p'); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); focusBlock(block.previousElementSibling, 'end'); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); focusBlock(block.nextElementSibling, 0); }
    return;
  }

  if (type === 'code') {
    const pre = content(block);
    if (e.key === 'Tab') { e.preventDefault(); document.execCommand('insertText', false, '  '); }
    else if (e.key === 'Escape' || (mod && e.key === 'Enter')) {
      e.preventDefault();
      const next = block.nextElementSibling;
      next && TEXT.has(next.dataset.type) ? focusBlock(next, 0) : insertAfter(block, 'p');
    } else if (e.key === 'Backspace' && !pre.textContent) { e.preventDefault(); setType(block, 'p'); }
    else if (e.key === 'ArrowUp' && caretOffset(pre) === 0 && block.previousElementSibling) { e.preventDefault(); focusBlock(block.previousElementSibling, 'end'); }
    else if (e.key === 'ArrowDown' && caretOffset(pre) === pre.textContent.length && block.nextElementSibling) { e.preventDefault(); focusBlock(block.nextElementSibling, 0); }
    return;
  }

  if (type === 'table') {
    const cell = e.target.closest('.cell');
    if (!cell) return;
    const cells = [...block.querySelectorAll('.cell')];
    const i = cells.indexOf(cell);
    const t = block.querySelector('table');
    const ri = cell.parentElement.rowIndex, ci = cell.cellIndex;
    if (e.key === 'Tab') {
      e.preventDefault();
      if (e.shiftKey) { if (i > 0) placeCaret(cells[i - 1], 'end'); }
      else if (i < cells.length - 1) placeCaret(cells[i + 1], 'end');
      else tableOp(block, 'row+', cell);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (mod) insertAfter(block, 'p');
      else if (ri < t.rows.length - 1) placeCaret(t.rows[ri + 1].cells[ci], 'end');
      else tableOp(block, 'row+', cell);
    } else if (e.key === 'Escape') { e.preventDefault(); insertAfter(block, 'p'); }
    else if (e.key === 'ArrowUp' && atEdge(cell, true)) {
      e.preventDefault();
      ri > 0 ? placeCaret(t.rows[ri - 1].cells[ci], 'end') : focusBlock(block.previousElementSibling, 'end');
    } else if (e.key === 'ArrowDown' && atEdge(cell, false)) {
      e.preventDefault();
      ri < t.rows.length - 1 ? placeCaret(t.rows[ri + 1].cells[ci], 'end') : focusBlock(block.nextElementSibling, 0);
    }
    return;
  }

  // Text blocks
  const c = content(block);
  if (mod && !e.shiftKey && e.key === 'b') { e.preventDefault(); document.execCommand('bold'); return; }
  if (mod && !e.shiftKey && e.key === 'i') { e.preventDefault(); document.execCommand('italic'); return; }
  if (mod && e.shiftKey && e.key.toLowerCase() === 'x') { e.preventDefault(); document.execCommand('strikeThrough'); return; }
  if (mod && !e.shiftKey && e.key === 'e') { e.preventDefault(); toggleInlineCode(c); return; }

  if (e.key === 'Enter') {
    e.preventDefault();
    formatTyped(true);
    type === 'callout' ? splitCallout(block) : splitBlock(block);
    return;
  }
  const atEnd = () => getSelection().isCollapsed && caretOffset(c) === c.textContent.length && !aroundCaret(c).after.trim();
  if (e.key === 'Delete' && !mod && !e.altKey && atEnd()) { e.preventDefault(); deleteAtEnd(block); return; }
  if (e.key === 'Backspace' && getSelection().isCollapsed && caretOffset(c) === 0 && !aroundCaret(c).before) { e.preventDefault(); backspaceAtStart(block); return; }
  if (e.key === 'Tab') {
    e.preventDefault();
    setIndent(block, +block.dataset.indent + (e.shiftKey ? -1 : 1));
    return;
  }
  const key = lineKey(e);
  if (key === 'ArrowUp' && !e.shiftKey && atEdge(c, true) && block.previousElementSibling) { e.preventDefault(); focusBlock(block.previousElementSibling, 'end'); }
  if (key === 'ArrowDown' && !e.shiftKey && atEdge(c, false) && block.nextElementSibling) { e.preventDefault(); focusBlock(block.nextElementSibling, 0); }
});

function toggleInlineCode(c) {
  const sel = getSelection();
  if (!sel.rangeCount) return;
  const r = sel.getRangeAt(0);
  const existing = r.commonAncestorContainer.parentElement?.closest('code');
  if (existing && c.contains(existing)) { existing.replaceWith(existing.textContent); changed(); return; }
  if (r.collapsed) return;
  const code = document.createElement('code');
  code.textContent = r.toString();
  r.deleteContents();
  r.insertNode(code);
  sel.removeAllRanges();
  const after = document.createRange();
  after.setStartAfter(code);
  sel.addRange(after);
  changed();
}

editor.addEventListener('input', e => {
  const block = e.target.closest('.block');
  if (!block) return;
  const type = block.dataset.type;
  const c = e.target.closest('.content');
  if (type === 'code') highlight(block);
  if (c && TEXT.has(type)) {
    if (c.innerHTML === '<br>') c.innerHTML = '';
    const text = c.textContent.replace(/ /g, ' ');
    const off = caretOffset(c);

    if (type === 'p') {
      for (const [re, t] of SHORTCUTS) {
        const m = text.match(re);
        if (m && off === m[0].length) {
          rangeAt(c, 0, m[0].length).deleteContents();
          setType(block, t, 0);
          return;
        }
      }
      if (text === '```') { c.textContent = ''; setType(block, 'code'); return; }
      if (text === '---') { c.textContent = ''; setType(block, 'divider'); return; }
    }

    if (slash) {
      if (slash.el !== c || off <= slash.start || !text.startsWith(slash.trigger, slash.start)) closeSlash();
      else renderSlash();
    } else if (text[off - 1] === '/' && (off === 1 || /\s/.test(text[off - 2]))) {
      openSlash(block, c, off - 1);
    } else if (text.slice(off - 2, off) === '[[') openSlash(block, c, off - 2, '[[');
  }
  if (type !== 'code' && e.inputType === 'insertText') formatTyped();
  changed();
});

// Edit > Undo from the menu bar goes through the same page history as ⌘Z.
editor.addEventListener('beforeinput', e => {
  if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
    e.preventDefault();
    undo(e.inputType === 'historyUndo' ? -1 : 1);
  } else if (snapTimer && e.inputType === 'insertText' && e.data === ' ') snapshot(); // one undo step per word
});
// Moving to another block or table cell starts a new undo step.
editor.addEventListener('focusin', () => { if (snapTimer) snapshot(); });

editor.addEventListener('change', e => {
  if (e.target.classList.contains('check')) {
    e.target.closest('.block').classList.toggle('done', e.target.checked);
    changed();
  }
});

editor.addEventListener('mousedown', e => {
  const icon = e.target.closest('.callout-icon');
  if (icon) {
    e.preventDefault();
    const block = icon.closest('.block');
    const cur = CALLOUT_KINDS.indexOf((block.dataset.kind || 'NOTE').toUpperCase());
    const next = CALLOUT_KINDS[(cur + 1) % CALLOUT_KINDS.length];
    block.dataset.kind = next;
    icon.textContent = CALLOUT_ICONS[next];
    icon.title = `${next} — click to change`;
    changed();
    return;
  }
  const btn = e.target.closest('.table-ctl button, .copy');
  if (!btn) return;
  e.preventDefault();
  const block = btn.closest('.block');
  if (btn.classList.contains('copy')) {
    navigator.clipboard.writeText(content(block).innerText).then(() => toast('Copied'));
    return;
  }
  const cell = block.contains(document.activeElement) && document.activeElement.closest('.cell');
  tableOp(block, btn.dataset.op, cell || null);
});

editor.addEventListener('click', e => {
  const a = e.target.closest('a');
  if (!a) return;
  e.preventDefault();
  if (!hasMod(e)) return;
  if (a.dataset.page) return openPageLink(a.dataset.page);
  const url = a.hasAttribute('data-bare') ? a.textContent.trim() : a.getAttribute('href');
  if (url) return invoke('open_url', { url }).catch(toast);
  const page = a.dataset.href && findPage(decodePath(a.dataset.href), true);
  if (page) openNote(page);
});

// ---------- block selection ----------
// Each block is its own editable field, so native text selection cannot cross blocks.
// Dragging out of the starting block switches to selecting whole blocks instead.
let dragAnchor = null, selBlocks = [];
function clearBlockSel() {
  selBlocks.forEach(b => b.classList.remove('selected'));
  selBlocks = [];
}
function selectBlocks(a, b) {
  clearBlockSel();
  const all = [...editor.children];
  let i = all.indexOf(a), j = all.indexOf(b);
  if (i < 0 || j < 0) return;
  if (i > j) [i, j] = [j, i];
  selBlocks = all.slice(i, j + 1);
  selBlocks.forEach(x => x.classList.add('selected'));
  getSelection().removeAllRanges();
  document.activeElement?.blur();
}
function blockAtY(y) {
  for (const b of editor.children) if (y < b.getBoundingClientRect().bottom) return b;
  return editor.lastElementChild;
}
function deleteSelectedBlocks() {
  const next = selBlocks[selBlocks.length - 1].nextElementSibling || selBlocks[0].previousElementSibling;
  selBlocks.forEach(b => b.remove());
  selBlocks = [];
  if (!editor.children.length) editor.append(makeBlock({ type: 'p' }));
  focusBlock(next && next.isConnected ? next : editor.firstElementChild, 0);
  renumber();
  changed();
}
function copySelectedBlocks() {
  const md = MD.serialize(selBlocks.map(readBlock));
  return navigator.clipboard.writeText(md).then(() => toast(`Copied ${selBlocks.length} block${selBlocks.length > 1 ? 's' : ''}`));
}
editor.addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  clearBlockSel();
  dragAnchor = e.target.closest('.table-ctl, .code-bar') ? null : e.target.closest('.block');
});
document.addEventListener('mousemove', e => {
  if (!dragAnchor || !(e.buttons & 1)) return;
  const b = blockAtY(e.clientY);
  if (b === dragAnchor && !selBlocks.length) return;
  selectBlocks(dragAnchor, b);
  // Scroll while dragging near the top or bottom edge.
  const main = $('#main'), r = main.getBoundingClientRect();
  if (e.clientY < r.top + 40) main.scrollTop -= 14;
  else if (e.clientY > r.bottom - 40) main.scrollTop += 14;
});
document.addEventListener('mouseup', () => { dragAnchor = null; });
document.addEventListener('mousedown', e => { if (!editor.contains(e.target)) clearBlockSel(); });
document.addEventListener('keydown', e => {
  if (!selBlocks.length) return;
  const mod = hasMod(e), k = e.key.toLowerCase();
  if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); deleteSelectedBlocks(); }
  else if (mod && k === 'c') { e.preventDefault(); copySelectedBlocks(); }
  else if (mod && k === 'x') { e.preventDefault(); copySelectedBlocks().then(deleteSelectedBlocks); }
  else if (e.key === 'Escape') clearBlockSel();
  else if (!mod && e.key.length === 1) clearBlockSel();
}, true);

// Rich paste (from Claude, browsers, Notion, Google Docs): convert HTML structure into blocks.
const INLINE_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'CODE', 'A', 'SPAN', 'S', 'DEL', 'STRIKE', 'U', 'BR', 'MARK', 'SUB', 'SUP', 'SMALL', 'LABEL', 'FONT']);
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'META', 'LINK', 'TITLE', 'BUTTON', 'svg', 'SVG', 'IMG', 'TEMPLATE', 'NOSCRIPT']);
function htmlToBlocks(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = [];
  const inline = el => htmlToMd(el).replace(/\s+/g, ' ').trim();
  function list(el, indent) {
    for (const li of el.children) {
      if (li.nodeName !== 'LI') continue;
      const c = li.cloneNode(true);
      c.querySelectorAll('ul, ol').forEach(n => n.remove());
      const cb = c.querySelector('input[type="checkbox"]');
      cb?.remove();
      const text = inline(c);
      if (cb) out.push({ type: 'todo', checked: cb.hasAttribute('checked'), text, indent });
      else out.push({ type: el.nodeName === 'OL' ? 'ol' : 'ul', text, indent });
      for (const sub of li.querySelectorAll(':scope > ul, :scope > ol')) list(sub, Math.min(6, indent + 1));
    }
  }
  function walk(parent) {
    let buf = [];
    const flush = () => {
      if (!buf.length) return;
      const d = document.createElement('div');
      buf.forEach(n => d.append(n.cloneNode(true)));
      const t = inline(d);
      if (t) out.push({ type: 'p', text: t });
      buf = [];
    };
    for (const n of parent.childNodes) {
      const tag = n.nodeName;
      if (n.nodeType === 3 || INLINE_TAGS.has(tag)) { buf.push(n); continue; }
      if (n.nodeType !== 1 || SKIP_TAGS.has(tag)) continue;
      flush();
      if (/^H[1-6]$/.test(tag)) {
        const t = inline(n).replace(/^\*\*(.*)\*\*$/, '$1');
        if (t) out.push({ type: 'h' + Math.min(3, +tag[1]), text: t });
      } else if (tag === 'P') {
        const t = inline(n);
        if (t) out.push({ type: 'p', text: t });
      } else if (tag === 'UL' || tag === 'OL') list(n, 0);
      else if (tag === 'PRE') {
        const lang = (n.querySelector('code')?.className.match(/language-([\w+#-]+)/) || [])[1] || '';
        out.push({ type: 'code', lang, text: n.textContent.replace(/\n$/, '') });
      } else if (tag === 'BLOCKQUOTE') {
        const t = inline(n);
        if (t) out.push({ type: 'quote', text: t });
      } else if (tag === 'TABLE') {
        const rows = [...n.rows].map(tr => [...tr.cells].map(c => inline(c)));
        if (!rows.length) continue;
        const w = Math.max(...rows.map(r => r.length));
        rows.forEach(r => { while (r.length < w) r.push(''); });
        out.push({ type: 'table', rows });
      } else if (tag === 'HR') out.push({ type: 'divider' });
      else walk(n);
    }
    flush();
  }
  walk(doc.body);
  return out;
}

const RICH_INLINE = 'a[href], b:not([style*="font-weight:normal"]), strong, i, em, s, del, code';
const CLEARLY_MARKDOWN = /^#{2,6} \S|^[ \t]*(?:```|~~~)|^[ \t]*[-*+] \[[ xX]\] |^[ \t]*(?:\|[ \t]*)?:?-{3,}:?[ \t]*\||\*\*[^*\s][^*\n]*\*\*|\[[^[\]\n]+\]\([^)\s]+\)/m;
function isMarkdownSource(html, blocks, text) {
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  if (blocks.length === 1 && blocks[0].type === 'code') {
    return /^(md|mdx|markdown)$/i.test(blocks[0].lang) || (!body.querySelector('code') && CLEARLY_MARKDOWN.test(text));
  }
  return blocks.every(b => b.type === 'p') && !body.querySelector(RICH_INLINE) && MD.parse(text).some(b => b.type !== 'p');
}

function insertInline(field, text) {
  const holder = document.createElement('template');
  holder.innerHTML = MD.inlineToHtml(text);
  if (!holder.content.querySelector(':not([data-bare])')) return document.execCommand('insertText', false, text);
  const endsFormatted = holder.content.lastChild.nodeType === 1;
  const isAtEnd = !aroundCaret(field).after.trim();
  document.execCommand('insertHTML', false, holder.innerHTML);
  if (endsFormatted && isAtEnd) {
    const space = document.createTextNode(' ');
    field.append(space);
    getSelection().collapse(space, 1);
  }
  linkTitles(field);
}

function insertBlocks(block, blocks) {
  const els = blocks.map(makeBlock);
  if (!els.length) return;
  if (TEXT.has(block.dataset.type) && !content(block).textContent.trim()) block.replaceWith(...els);
  else block.after(...els);
  focusBlock(els[els.length - 1], 'end');
  renumber();
  changed();
}

editor.addEventListener('paste', e => {
  const block = e.target.closest('.block');
  if (!block) return;
  e.preventDefault();
  const text = e.clipboardData.getData('text/plain');
  const html = e.clipboardData.getData('text/html');
  const plain = block.dataset.type === 'code' || e.target.classList.contains('lang');
  const cell = e.target.closest('.cell');
  const images = pickedImages(e.clipboardData.files);
  if (images.length && !text) return insertImages(block, images);
  const address = text.trim(), sel = getSelection();
  if (!plain && !sel.isCollapsed && /^(https?:\/\/|mailto:)\S+$/i.test(address) && !/^https?:\/\/\S+$/i.test(sel.toString().trim())) {
    document.execCommand('createLink', false, address.replace(/\(/g, '%28').replace(/\)/g, '%29'));
    linkTitles(block);
    sel.collapseToEnd();
    return changed();
  }
  if (html && !plain) {
    const blocks = htmlToBlocks(html);
    const single = blocks.length === 1 && blocks[0].type === 'p';
    // One paragraph (or any paste into a table cell) goes inline, keeping bold, links and code.
    const isSource = !cell && isMarkdownSource(html, blocks, text);
    if (!isSource && (single || (cell && blocks.length))) {
      const t = cell ? blocks.map(b => b.text || (b.rows || []).flat().join(' ')).join(' ') : blocks[0].text;
      document.execCommand('insertHTML', false, MD.inlineToHtml(t));
      return;
    }
    if (!isSource && blocks.length) return insertBlocks(block, blocks);
  }
  if (!text) return;
  if (plain) return document.execCommand('insertText', false, text);
  if (cell) return insertInline(cell, text.replace(/\s*\n\s*/g, ' '));
  const blocks = MD.parse(text).map(({ orig, ...b }) => b);
  const field = content(block);
  const startsBlock = !field?.textContent.trim() && blocks.some(b => b.type !== 'p');
  if (field && !text.includes('\n') && !startsBlock) return insertInline(field, text);
  insertBlocks(block, blocks);
});

const carriesFiles = e => !sketchPath && e.dataTransfer?.types.includes('Files');
document.addEventListener('dragover', e => { if (carriesFiles(e)) e.preventDefault(); });
document.addEventListener('drop', e => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  if (current) insertImages(blockAtY(e.clientY), pickedImages(e.dataTransfer.files));
});

// Click on the empty area below the blocks: continue writing at the end.
$('#page').addEventListener('mousedown', e => {
  if (e.target !== $('#page') && e.target !== editor) return;
  if (e.clientY < editor.getBoundingClientRect().bottom) return;
  e.preventDefault();
  const last = editor.lastElementChild;
  if (last && last.dataset.type === 'p' && !content(last).textContent) focusBlock(last, 0);
  else insertAfter(last || editor.appendChild(makeBlock({ type: 'p' })), 'p');
});

document.addEventListener('selectionchange', () => {
  if (slash && !slash.el.contains(getSelection().anchorNode)) closeSlash();
});

// ---------- title ----------
titleEl.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === 'ArrowDown') {
    e.preventDefault();
    let first = editor.firstElementChild;
    if (!first) editor.append((first = makeBlock({ type: 'p' })));
    focusBlock(first, 0);
  }
});
titleEl.addEventListener('input', () => {
  clearTimeout(renameTimer);
  renameTimer = setTimeout(renameCurrent, 700);
  holdTitle();
});
function holdTitle() {
  const name = titleEl.textContent.trim();
  if (current) invoke('hold_unsaved_title', { path: current, name: renameTimer && name && name !== base(current) ? name : null }).catch(() => {});
}
titleEl.addEventListener('blur', () => { if (renameTimer) renameCurrent(); });
titleEl.addEventListener('paste', e => {
  e.preventDefault();
  document.execCommand('insertText', false, e.clipboardData.getData('text/plain').replace(/\s+/g, ' '));
});

function renameCurrent() {
  clearTimeout(renameTimer);
  renameTimer = null;
  return enqueue(async () => {
    const name = titleEl.textContent.trim();
    if (!current || !name || name === base(current)) return holdTitle();
    try {
      if (draftNote) {
        const md = serializeDoc();
        await invoke('write_note', { path: current, content: md });
        lastSaved = md;
        draftNote = false;
      }
      const np = await invoke('rename', { path: current, name });
      moveKeys(current, np);
      current = np;
      store.set('last', current);
      showCrumbs();
      if (saveTimer) holdPage();
      await refreshTree(true);
    } catch (err) { toast(err); }
    holdTitle();
  });
}

// ---------- notes ----------
let eol = '\n'; // line ending of the open page
function serializeDoc() {
  const md = MD.serialize([...editor.children].map(readBlock));
  return eol === '\n' ? md : md.replace(/\n/g, eol);
}
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
  holdPage();
}
function holdPage() {
  if (!current) return;
  const md = serializeDoc();
  invoke('hold_unsaved_page', { path: current, content: md === lastSaved ? null : md, base: lastSaved }).catch(() => {});
}
function keepUnsaved(path, md, base, err) {
  if (!unsaved.has(path)) toast(`Could not save “${nameOf(path)}”. Your text is kept here and Hebdo tries again. ${err}`, 9000);
  unsaved.set(path, { md, base });
  if (path === current && !saveTimer) saveTimer = setTimeout(save, 3000);
  if (path === sketchPath && !sketchTimer) sketchTimer = setTimeout(saveSketch, 3000);
}
async function writeFile(path, md, base) {
  let outside;
  try { outside = await invoke('write_note', { path, content: md, base }); } catch (err) {
    keepUnsaved(path, md, base, err);
    return false;
  }
  if (outside) toast(`“${nameOf(path)}” was also changed outside Hebdo. That version is in its history.`, 9000);
  else if (unsaved.has(path)) toast(`Saved “${nameOf(path)}”`);
  unsaved.delete(path);
  return true;
}
function retryUnsaved() {
  for (const path of unsaved.keys()) {
    if (path === current) continue;
    if (path === sketchPath) { if (!sketchTimer) saveSketch(); continue; }
    enqueue(async () => {
      const u = unsaved.get(path);
      if (u && path !== current && path !== sketchPath) await writeFile(path, u.md, u.base);
    });
  }
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  return enqueue(async () => {
    if (!current) return;
    const path = current, md = serializeDoc();
    if (md === lastSaved) { unsaved.delete(path); return; }
    if (!await writeFile(path, md, lastSaved) || path !== current) return;
    lastSaved = md;
    if (draftNote) {
      draftNote = false;
      store.set('last', current);
      const d = dirOf(current);
      if (d) { openDirs.add(d); store.set('openDirs', [...openDirs]); }
      await refreshTree(true);
    }
  });
}
async function flushTyping() {
  while (renameTimer || (saveTimer && !unsaved.has(current))) await flush();
}
async function flush() {
  snapshot();
  await saveSketch();
  if (renameTimer) await renameCurrent();
  await save();
}

// ---------- undo ----------
// Native undo only sees typing inside one field. It can't follow block splits, merges,
// table edits, pasted blocks or a reload, so the app keeps whole-page snapshots instead.
// One history per page, kept while the app runs, so switching pages doesn't lose it.
const histories = new Map(); // path -> { states: [{ md, at }], i }
let snapTimer = null;
function focusedIndex() {
  const b = document.activeElement?.closest?.('#editor > .block');
  return b ? [...editor.children].indexOf(b) : -1;
}
function snapshot() {
  clearTimeout(snapTimer);
  snapTimer = null;
  if (!current) return;
  const md = serializeDoc();
  let h = histories.get(current);
  if (!h) return histories.set(current, { states: [{ md, at: focusedIndex() }], i: 0 });
  if (md === h.states[h.i].md) return;
  h.states.length = h.i + 1;
  h.states.push({ md, at: focusedIndex() });
  if (h.states.length > 500) h.states.shift();
  h.i = h.states.length - 1;
}
function undo(step) {
  snapshot();
  const h = histories.get(current);
  const j = h ? h.i + step : -1;
  if (j < 0 || j >= h.states.length) return;
  // Put the caret where the undone (or redone) change happened.
  const at = h.states[step < 0 ? h.i : j].at;
  h.i = j;
  render(h.states[j].md);
  const n = editor.children.length;
  focusBlock(editor.children[Math.min(Math.max(at, 0), n - 1)], 'end');
  scheduleSave();
}

function render(md) {
  eol = md.includes('\r\n') ? '\r\n' : '\n';
  editor.replaceChildren(...MD.parse(md).map(makeBlock));
  // What the editor reads back from a block right now is that block unchanged. While it
  // still reads the same at save time, the block is written exactly as it stood in the file.
  for (const el of editor.children) el._orig = { ...el._orig, key: MD.key(readBlock(el)) };
  if (!editor.children.length) editor.append(makeBlock({ type: 'p' }));
  renumber();
}
function showCrumbs() {
  const d = dirOf(current || '');
  $('#crumbs').textContent = d ? d.split('/').join(' / ') : '';
}
function showEmpty() {
  closeFind();
  closeSketch(false);
  current = null;
  draftNote = false;
  lastSaved = null;
  $('#page').hidden = true;
  applyPageView();
  store.set('last', null);
  invoke('drop_unsaved').catch(() => {});
  markActive();
}

async function readLatest(path) {
  const text = await invoke('read_note', { path }).catch(err => { if (!unsaved.has(path)) throw err; });
  await flushTyping();
  return text;
}

async function openNote(path, { focusTitle = false } = {}) {
  if (isSketch(path)) return openSketch(path);
  await flush();
  await closeSketch();
  closeSlash();
  closeFind();
  let md;
  try { md = await readLatest(path); } catch (err) { toast(err); return; }
  const kept = unsaved.get(path);
  if (kept) md = kept.base ?? '';
  current = path;
  draftNote = false;
  forgetImages();
  remember(path);
  applyPageView();
  lastSaved = md;
  selectedDir = dirOf(path);
  store.set('last', path);
  titleEl.textContent = base(path);
  showCrumbs();
  $('#page').hidden = false; // shown before render: code blocks read their text through layout
  render(kept ? kept.md : md);
  if (kept) scheduleSave();
  snapshot();
  $('#main').scrollTop = 0;
  expandTo(path);
  markActive();
  if (focusTitle) {
    titleEl.focus();
    getSelection().selectAllChildren(titleEl);
  } else if (!editor.textContent.trim()) focusBlock(editor.firstElementChild, 0);
}

async function newNote(dir = selectedDir) {
  if (inSketches(dir)) dir = '';
  await flush();
  try {
    const path = await invoke('create_note', { dir });
    await refreshTree(true);
    await openNote(path, { focusTitle: true });
  } catch (err) { toast(err); }
}
async function newSketch(dir = inSketches(selectedDir) ? selectedDir : SKETCHES) {
  await flush();
  try {
    const path = await invoke('create_note', { dir, sketch: true });
    if (dir !== SKETCHES) openDirs.add(dir);
    await refreshTree(true);
    await openNote(path);
    startRename(path);
  } catch (err) { toast(err); }
}
async function newFolder(dir = selectedDir) {
  try {
    const path = await invoke('create_folder', { dir });
    if (dir) openDirs.add(dir);
    await refreshTree(true);
    startRename(path);
  } catch (err) { toast(err); }
}

const RECENT_MAX = 20;
let recent = store.get('recent', []);
function remember(path) {
  recent = [path, ...recent.filter(p => p !== path)].slice(0, RECENT_MAX);
  store.set('recent', recent);
}
function moveKeys(from, to) {
  const moved = k => k === from || k.startsWith(from + '/') ? to + k.slice(from.length) : k;
  remapPageViews(from, to);
  for (const map of [histories, unsaved]) {
    for (const [k, v] of [...map]) if (moved(k) !== k) { map.delete(k); map.set(moved(k), v); }
  }
  recent = recent.map(moved);
  store.set('recent', recent);
}

// Keep the open note pointed at the right file after its folder or itself moves.
function remap(from, to) {
  moveKeys(from, to);
  if (sketchPath && (sketchPath === from || sketchPath.startsWith(from + '/'))) {
    sketchPath = to + sketchPath.slice(from.length);
    store.set('last', sketchPath);
  }
  if (!current) return;
  if (current === from) current = to;
  else if (current.startsWith(from + '/')) current = to + current.slice(from.length);
  else return;
  store.set('last', current);
  titleEl.textContent = base(current);
  showCrumbs();
  if (saveTimer) holdPage();
}

// ---------- sketches ----------
// Whiteboards are Excalidraw files under Sketches/. The Excalidraw bundle (ui/sketch, built from
// sketch/) is loaded the first time a sketch opens, so notes start as fast as before.
const SKETCHES = 'Sketches';
const isSketch = p => p.endsWith('.excalidraw');
const inSketches = p => p === SKETCHES || p.startsWith(SKETCHES + '/');
const sketchEl = $('#sketch');
let sketch = null, sketchPath = null, sketchSaved = null, sketchTimer = null, sketchLib = null;
function loadSketchLib() {
  if (!sketchLib) {
    window.EXCALIDRAW_ASSET_PATH = new URL('sketch/', location.href).href;
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'sketch/main.css';
    document.head.append(css);
    sketchLib = import('./sketch/main.js').catch(err => { sketchLib = null; throw err; });
  }
  return sketchLib;
}
const themeNow = () => settings.theme !== 'system' ? settings.theme
  : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

async function openSketch(path) {
  await flush();
  let json;
  try { json = await readLatest(path); } catch (err) { toast(err); return; }
  await closeSketch();
  const kept = unsaved.get(path);
  if (kept) json = kept.base ?? '';
  closeSlash();
  closeFind();
  current = null;
  draftNote = false;
  lastSaved = null;
  $('#page').hidden = true;
  applyPageView();
  document.body.classList.add('sketching');
  sketchEl.hidden = false;
  sketchPath = path;
  sketchSaved = json;
  remember(path);
  selectedDir = dirOf(path);
  store.set('last', path);
  expandTo(path);
  markActive();
  let lib;
  try { lib = await loadSketchLib(); } catch (err) { toast('Could not load the whiteboard: ' + err); return; }
  if (sketchPath !== path || sketch) return; // another file was opened while loading
  sketch = lib.mount(sketchEl, {
    json: kept ? kept.md : json,
    theme: themeNow(),
    onChange: () => { clearTimeout(sketchTimer); sketchTimer = setTimeout(saveSketch, 400); },
  });
}
sketchEl.addEventListener('pointerup', () => setTimeout(() => { if (sketchTimer) saveSketch(); }, 30));
function saveSketch() {
  clearTimeout(sketchTimer);
  sketchTimer = null;
  const path = sketchPath, json = sketch?.json();
  if (!path || !json) return Promise.resolve();
  if (json === sketchSaved) { unsaved.delete(path); return Promise.resolve(); }
  const before = sketchSaved;
  sketchSaved = json;
  return enqueue(async () => {
    if (!await writeFile(path, json, before) && path === sketchPath) sketchSaved = before;
  });
}
// save=false when the file is gone (trashed or deleted outside the app), so it isn't written back.
async function closeSketch(save = true) {
  if (sketch) {
    if (save) await saveSketch();
    sketch.unmount();
    sketch = null;
  }
  clearTimeout(sketchTimer);
  sketchTimer = null;
  sketchPath = sketchSaved = null;
  sketchEl.hidden = true;
  document.body.classList.remove('sketching');
}
// Presenting: full screen without the sidebar. Works for notes and sketches.
// Export as PDF: the macOS print dialog has a PDF button. Print CSS shows only the page.
async function exportPdf(path = current) {
  if (!path || isSketch(path)) return toast('Open a page to export it');
  if (path !== current) await openNote(path);
  await flush();
  invoke('print_page', { title: base(path) }).catch(toast);
}

async function togglePresent() {
  const win = window.__TAURI__.window.getCurrentWindow();
  try {
    const full = !(await win.isFullscreen());
    await win.setFullscreen(full);
    document.body.classList.toggle('no-sidebar', full);
  } catch (err) { toast(err); }
}

// ---------- tree ----------
const ICON_PAGE = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M4 1.5h5.5L13 5v9.5H4z"/><path d="M9.5 1.5V5H13"/></svg>';
const ICON_SKETCH = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M2 14l1-4 8-8 3 3-8 8z"/><path d="M9.5 3.5l3 3"/></svg>';
const ICON_LINK = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M1.5 3.5h4.5l1.5 1.5h7v8.5h-13z"/><path d="M6.5 11.5l3.5-3.5M7.5 8h2.5v2.5"/></svg>';
const ICON_FOLDER = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M1.5 3.5h4.5l1.5 1.5h7v8.5h-13z"/></svg>';

let treeRun = 0, treeShown = 0;
function flatPages(nodes) {
  return nodes.flatMap(n => n.dir ? flatPages(n.children) : [{ title: n.name, path: n.path }]);
}
async function refreshTree(force) {
  if (treeEl.querySelector('input')) return; // don't clobber an inline rename
  const run = ++treeRun;
  const nodes = await invoke('tree');
  if (run < treeShown || treeEl.querySelector('input')) return;
  treeShown = run;
  const json = JSON.stringify(nodes);
  if (!force && json === treeJson) return;
  treeJson = json;
  pageList = flatPages(nodes);
  collectJournalPaths(nodes);
  const focused = treeEl.contains(document.activeElement) ? document.activeElement.dataset.path : null;
  treeEl.replaceChildren();
  const sk = nodes.find(n => n.dir && n.path === SKETCHES);
  const notes = nodes.filter(n => n !== sk);
  const emptyRow = text => Object.assign(document.createElement('div'), { className: 'empty-tree', textContent: text });
  treeEl.append(sectionRow('Notes', ''));
  if (!notes.length) treeEl.append(emptyRow('No pages yet'));
  renderNodes(notes, treeEl, 0);
  treeEl.append(sectionRow('Sketches', SKETCHES));
  if (!sk?.children.length) treeEl.append(emptyRow('No sketches yet'));
  renderNodes(sk?.children || [], treeEl, 0);
  markActive();
  if (focused != null) focusRow(rowOf(focused));
}
// Section headers act as drop targets: Notes for the top level, Sketches for the Sketches folder.
function sectionRow(label, path) {
  const row = document.createElement('div');
  row.className = 'item section';
  row.dataset.path = path;
  row.dataset.dir = path ? '1' : '';
  row.dataset.section = '1';
  row.textContent = label;
  return row;
}
function renderNodes(nodes, parent, depth) {
  for (const n of nodes) {
    const row = document.createElement('div');
    row.className = 'item';
    row.dataset.path = n.path;
    row.dataset.dir = n.dir ? '1' : '';
    if (n.link) { row.dataset.link = '1'; row.title = 'Linked folder'; }
    row.draggable = true;
    row.style.paddingLeft = depth * 14 + 4 + 'px';
    const isOpen = openDirs.has(n.path);
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-level', depth + 1);
    if (n.dir) row.setAttribute('aria-expanded', isOpen);
    row.tabIndex = -1;
    row.innerHTML = `<span class="twisty">${n.dir ? (isOpen ? '▼' : '▶') : ''}</span><span class="icon">${n.link ? ICON_LINK : n.dir ? ICON_FOLDER : isSketch(n.path) ? ICON_SKETCH : ICON_PAGE}</span><span class="label"></span>`;
    row.querySelector('.label').textContent = n.name;
    parent.append(row);
    if (n.dir && isOpen) {
      if (!n.children.length) {
        const e = document.createElement('div');
        e.className = 'empty-tree';
        e.style.paddingLeft = (depth + 1) * 14 + 26 + 'px';
        e.textContent = 'Empty';
        parent.append(e);
      }
      renderNodes(n.children, parent, depth + 1);
    }
  }
}
const treeRows = () => [...treeEl.querySelectorAll('.item:not(.section)')];
const rowOf = path => treeRows().find(el => el.dataset.path === path);
function focusRow(row) {
  if (!row) return;
  for (const el of treeRows()) el.tabIndex = el === row ? 0 : -1;
  row.focus();
}
treeEl.addEventListener('keydown', async e => {
  const row = e.target;
  if (!row.classList.contains('item') || hasMod(e) || e.altKey) return;
  const rows = treeRows(), i = rows.indexOf(row), path = row.dataset.path;
  const isOpen = row.dataset.dir && openDirs.has(path);
  const steps = { ArrowDown: rows[i + 1], ArrowUp: rows[i - 1], Home: rows[0], End: rows[rows.length - 1] };
  if (e.key in steps) focusRow(steps[e.key]);
  else if (e.key === 'ArrowRight') row.dataset.dir && !isOpen ? row.click() : focusRow(rows[i + 1]);
  else if (e.key === 'ArrowLeft') isOpen ? row.click() : focusRow(rowOf(dirOf(path)));
  else if (e.key === 'F2') startRename(path);
  else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    if (row.dataset.dir) return row.click();
    await openNote(path);
    if (current === path) focusBlock(editor.firstElementChild, 0);
    return;
  } else return;
  e.preventDefault();
});
function markActive() {
  const open = current || sketchPath;
  for (const el of treeEl.querySelectorAll('.item')) el.classList.toggle('active', el.dataset.path === open);
  const reachable = treeEl.querySelector('.item.active:not(.section)') || treeRows()[0];
  for (const el of treeRows()) { el.tabIndex = el === reachable ? 0 : -1; el.setAttribute('aria-selected', el.dataset.path === open); }
  renderCalendar();
}
function expandTo(path) {
  const parts = path.split('/');
  let changedDirs = false;
  for (let i = 1; i < parts.length; i++) {
    const d = parts.slice(0, i).join('/');
    if (!openDirs.has(d)) { openDirs.add(d); changedDirs = true; }
  }
  if (changedDirs) { store.set('openDirs', [...openDirs]); refreshTree(true); }
}

treeEl.addEventListener('click', e => {
  const row = e.target.closest('.item');
  if (!row || row.dataset.section || row.querySelector('input')) return;
  const path = row.dataset.path;
  if (row.dataset.dir) {
    selectedDir = path;
    openDirs.has(path) ? openDirs.delete(path) : openDirs.add(path);
    store.set('openDirs', [...openDirs]);
    refreshTree(true);
  } else openNote(path);
});

function startRename(path) {
  const row = treeEl.querySelector(`.item[data-path="${CSS.escape(path)}"]`);
  if (!row) return;
  const label = row.querySelector('.label');
  const input = document.createElement('input');
  input.value = label.textContent;
  label.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async ok => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    input.remove();
    if (ok && name && name !== base(path)) {
      await flush();
      try {
        const np = await enqueue(() => invoke('rename', { path, name }));
        if (openDirs.delete(path)) { openDirs.add(np); store.set('openDirs', [...openDirs]); }
        remap(path, np);
      } catch (err) { toast(err); }
    }
    refreshTree(true);
  };
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', e => e.stopPropagation());
}

async function trashItem(path) {
  await flush();
  try {
    await enqueue(() => invoke('delete', { path }));
    const open = current || sketchPath;
    for (const k of unsaved.keys()) if (k === path || k.startsWith(path + '/')) unsaved.delete(k);
    if (open && (open === path || open.startsWith(path + '/'))) showEmpty();
    toast('Moved to Trash');
    refreshTree(true);
  } catch (err) { toast(err); }
}

// Linked folders: a folder elsewhere on disk, shown here through a symlink.
async function linkFolder(dir) {
  try {
    const p = await invoke('link_folder', { dir });
    if (!p) return;
    if (dir) openDirs.add(dir);
    openDirs.add(p);
    store.set('openDirs', [...openDirs]);
    refreshTree(true);
  } catch (err) { toast(err); }
}
async function unlinkFolder(path) {
  await flush();
  if ([...unsaved.keys()].some(k => k.startsWith(path + '/'))) return toast('A page in this folder is not saved yet, so the folder stays linked.', 6000);
  try {
    await enqueue(() => invoke('delete', { path }));
    const open = current || sketchPath;
    if (open && open.startsWith(path + '/')) showEmpty();
    toast('Folder unlinked. Its files are untouched');
    refreshTree(true);
  } catch (err) { toast(err); }
}

// Drag and drop to move pages and folders.
let dragPath = null;
treeEl.addEventListener('dragstart', e => {
  dragPath = e.target.closest('.item')?.dataset.path;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragPath);
});
// Dropping on a folder moves into it; on a page, into that page's folder; on empty space, to the top level.
function dropTarget(e) {
  const row = e.target.closest('.item');
  if (!row) return treeEl;
  if (row.dataset.dir) return row;
  const parent = dirOf(row.dataset.path);
  return parent ? treeEl.querySelector(`.item[data-path="${CSS.escape(parent)}"]`) || treeEl : treeEl;
}
treeEl.addEventListener('dragover', e => {
  if (!dragPath) return;
  const t = dropTarget(e);
  treeEl.querySelectorAll('.drop').forEach(x => x.classList.remove('drop'));
  treeEl.classList.remove('drop-root');
  if (!t) return;
  e.preventDefault();
  t === treeEl ? treeEl.classList.add('drop-root') : t.classList.add('drop');
});
treeEl.addEventListener('dragleave', e => { if (!treeEl.contains(e.relatedTarget)) clearDrop(); });
function clearDrop() {
  treeEl.querySelectorAll('.drop').forEach(x => x.classList.remove('drop'));
  treeEl.classList.remove('drop-root');
}
treeEl.addEventListener('drop', async e => {
  e.preventDefault();
  const t = dropTarget(e);
  clearDrop();
  const from = dragPath;
  dragPath = null;
  if (!t || !from) return;
  const dir = t === treeEl ? '' : t.dataset.path;
  if (dir === dirOf(from)) return;
  await flush();
  try {
    const np = await enqueue(() => invoke('move_item', { path: from, dir }));
    if (dir) openDirs.add(dir);
    remap(from, np);
    readOutsideEdits();
    refreshTree(true);
  } catch (err) { toast(err); }
});
treeEl.addEventListener('dragend', () => { dragPath = null; clearDrop(); });

// ---------- context menu ----------
const ctx = $('#ctx');
function showMenu(x, y, items) {
  ctx.innerHTML = items.map((it, i) => it === '-' ? '<div class="popup-sep"></div>'
    : `<div class="popup-item${it.danger ? ' danger' : ''}" data-i="${i}">${it.label}</div>`).join('');
  ctx.hidden = false;
  ctx.style.left = Math.min(x, innerWidth - ctx.offsetWidth - 8) + 'px';
  ctx.style.top = Math.min(y, innerHeight - ctx.offsetHeight - 8) + 'px';
  ctx.onmousedown = e => {
    e.preventDefault();
    const el = e.target.closest('.popup-item');
    if (!el) return;
    ctx.hidden = true;
    items[+el.dataset.i].run();
  };
}
document.addEventListener('mousedown', e => {
  if (!ctx.contains(e.target)) ctx.hidden = true;
  if (!slashEl.contains(e.target) && slash) closeSlash();
});
const SEP = IS_WIN ? '\\' : '/';
const copyPath = p => navigator.clipboard.writeText(rootDir + (p ? SEP + p.replaceAll('/', SEP) : '')).then(() => toast('Path copied'));
$('#sidebar').addEventListener('contextmenu', e => {
  e.preventDefault();
  const row = e.target.closest('.item');
  if (row?.dataset.path === SKETCHES) {
    return showMenu(e.clientX, e.clientY, [
      { label: 'New sketch', run: () => newSketch(SKETCHES) },
      { label: 'New folder', run: () => newFolder(SKETCHES) },
      '-',
      { label: 'Copy sketches folder path', run: () => copyPath(SKETCHES) },
    ]);
  }
  if (!row || row.dataset.section) {
    return showMenu(e.clientX, e.clientY, [
      { label: 'New page', run: () => newNote('') },
      { label: 'New sketch', run: () => newSketch(SKETCHES) },
      { label: 'New folder', run: () => newFolder('') },
      { label: 'Link folder from disk…', run: () => linkFolder('') },
      '-',
      { label: 'Copy notes folder path', run: () => copyPath('') },
    ]);
  }
  const path = row.dataset.path, sk = inSketches(path);
  const items = row.dataset.dir
    ? [{ label: sk ? 'New sketch inside' : 'New page inside', run: () => { openDirs.add(path); sk ? newSketch(path) : newNote(path); } },
       { label: 'New folder inside', run: () => newFolder(path) },
       ...(sk ? [] : [{ label: 'Link folder from disk…', run: () => linkFolder(path) }]), '-']
    : [{ label: 'Open', run: () => openNote(path) },
       { label: isSketch(path) ? 'Sketch history…' : 'Page history…', run: () => openHistory(path) },
       ...(isSketch(path) ? [] : [{ label: 'Export as PDF…', run: () => exportPdf(path) }]), '-'];
  items.push(
    { label: 'Rename', run: () => startRename(path) },
    { label: 'Copy path', run: () => copyPath(path) },
    '-',
    row.dataset.link
      ? { label: 'Unlink folder', run: () => unlinkFolder(path) }
      : { label: 'Move to Trash', danger: true, run: () => trashItem(path) },
  );
  showMenu(e.clientX, e.clientY, items);
});

// ---------- search palette ----------
const palette = $('#palette'), pInput = $('#palette-input'), pResults = $('#palette-results');
let hits = [], hitIndex = 0, searchTimer = null;
let historyPath = null; // set while the palette lists saved versions of a page
function openPalette() {
  historyPath = null;
  pInput.placeholder = 'Search pages…';
  palette.hidden = false;
  pInput.value = '';
  runSearch();
  pInput.focus();
}
function closePalette() { palette.hidden = true; pInput.blur(); }
let searchRun = 0;
function recentHits() {
  const open = current || sketchPath;
  const known = new Map(pageList.map(p => [p.path, p]));
  const first = recent.filter(p => known.has(p)).map(p => known.get(p));
  const rest = pageList.filter(p => !recent.includes(p.path)).sort((a, b) => a.title.localeCompare(b.title));
  return [...first, ...rest].filter(p => p.path !== open).slice(0, 50).map(p => ({ ...p, snippet: p.path }));
}
async function runSearch() {
  const run = ++searchRun, query = pInput.value.trim();
  const found = query ? await invoke('search', { query }) : recentHits();
  if (run !== searchRun || historyPath) return;
  hits = found;
  hitIndex = 0;
  renderHits();
}
function renderHits() {
  pResults.innerHTML = hits.length ? '' : '<div class="popup-empty">No results</div>';
  hits.forEach((h, i) => {
    const el = document.createElement('div');
    el.className = 'result' + (i === hitIndex ? ' sel' : '');
    el.innerHTML = '<div class="t"></div><div class="snip"></div>';
    el.querySelector('.t').textContent = h.title;
    el.querySelector('.snip').textContent = h.snippet;
    el.onmousedown = e => { e.preventDefault(); pick(i); };
    pResults.append(el);
  });
  pResults.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
function pick(i) {
  closePalette();
  if (!hits[i]) return;
  if (historyPath) restoreVersion(historyPath, hits[i]);
  else openNote(hits[i].path);
}

// ---------- page history ----------
// The backend copies a page's previous text aside at most every 10 minutes while it is edited.
function ago(secs) {
  const d = new Date(secs * 1000), mins = Math.round((Date.now() - d) / 60000);
  const time = d.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const rel = mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} d ago`;
  return `${time} · ${rel}`;
}
async function openHistory(path = current || sketchPath) {
  if (!path) return;
  await flush();
  let list;
  try { list = await invoke('history', { path }); } catch (err) { return toast(err); }
  if (!list.length) return toast('No older versions yet. One is saved every 10 minutes while you edit.');
  historyPath = path;
  const unit = isSketch(path) ? 'elements' : 'words';
  hits = list.map(v => ({ id: v.id, title: ago(+v.id), snippet: `${v.words} ${unit}` }));
  hitIndex = 0;
  pInput.value = '';
  pInput.placeholder = `Restore an older version of “${base(path)}”`;
  palette.hidden = false;
  pInput.focus();
  renderHits();
}
async function restoreVersion(path, v) {
  let md;
  try { md = await invoke('read_version', { path, id: v.id }); } catch (err) { return toast(err); }
  if (isSketch(path)) {
    if (path !== sketchPath || !sketch) await openSketch(path);
    if (path !== sketchPath || !sketch) return;
    sketch.load(md);
    return toast(keys('Restored. Press ⌘Z to undo.'));
  }
  if (path !== current) await openNote(path);
  if (path !== current) return;
  render(md);
  snapshot();
  scheduleSave();
  focusBlock(editor.firstElementChild, 0);
  toast(keys('Restored. Press ⌘Z to undo.'));
}

pInput.addEventListener('input', () => {
  if (historyPath) return; clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 60); });
pInput.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown') { e.preventDefault(); hitIndex = Math.min(hitIndex + 1, hits.length - 1); renderHits(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); hitIndex = Math.max(hitIndex - 1, 0); renderHits(); }
  else if (e.key === 'Enter') { e.preventDefault(); pick(hitIndex); }
  else if (e.key === 'Escape') closePalette();
});
palette.addEventListener('mousedown', e => { if (e.target === palette) closePalette(); });

// ---------- settings ----------
// Stored per machine in the app's local storage. Font names map to CSS stacks.
const FONTS = {
  'System': '-apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, sans-serif',
  'New York': 'ui-serif, "New York", Georgia, serif',
  'SF Mono': 'ui-monospace, SFMono-Regular, Menlo, monospace',
  'Rounded': 'ui-rounded, "SF Pro Rounded", -apple-system, sans-serif',
  'Helvetica Neue': '"Helvetica Neue", Helvetica, sans-serif',
  'Avenir Next': '"Avenir Next", Avenir, sans-serif',
  'Inter': 'Inter, -apple-system, sans-serif',
  'Georgia': 'Georgia, serif',
  'Charter': 'Charter, Georgia, serif',
  'Iowan Old Style': '"Iowan Old Style", Georgia, serif',
  'Palatino': 'Palatino, "Palatino Linotype", serif',
  'Baskerville': 'Baskerville, Georgia, serif',
  'Menlo': 'Menlo, monospace',
  'Courier New': '"Courier New", Courier, monospace',
};
const DEFAULTS = { theme: 'light', uiFont: 'New York', pageFont: 'New York', codeFont: 'SF Mono', pageSize: '16', calMode: 'daily', carryTodos: 'on', updates: 'off' };
const settings = { ...DEFAULTS, ...store.get('settings', {}) };
const fontStack = name => FONTS[name] || `"${name.replace(/"/g, '')}", ${FONTS.System}`;

function applySettings() {
  const root = document.documentElement;
  if (settings.theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = settings.theme;
  // Native window chrome (traffic lights, scrollbars) follows the same choice.
  window.__TAURI__.window.getCurrentWindow().setTheme(settings.theme === 'system' ? null : settings.theme).catch(() => {});
  root.style.setProperty('--ui-font', fontStack(settings.uiFont));
  root.style.setProperty('--page-font', fontStack(settings.pageFont));
  root.style.setProperty('--code-font', fontStack(settings.codeFont));
  root.style.setProperty('--page-size', settings.pageSize + 'px');
  for (const b of $('#theme-seg').children) b.classList.toggle('on', b.dataset.theme === settings.theme);
  for (const b of $('#cal-mode-seg').children) b.classList.toggle('on', b.dataset.cal === settings.calMode);
  for (const b of $('#carry-seg').children) b.classList.toggle('on', b.dataset.carry === settings.carryTodos);
  for (const b of $('#updates-seg').children) b.classList.toggle('on', b.dataset.updates === settings.updates);
  const tl = $('#today-label');
  if (tl) tl.textContent = settings.calMode === 'daily' ? 'Today' : 'This week';
  $('#today-btn').title = keys(settings.calMode === 'daily' ? 'Today (⌘T)' : 'This week (⌘T)');
  renderCalendar();
  sketch?.setTheme(themeNow());
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => sketch?.setTheme(themeNow()));
function setSetting(k, v) {
  settings[k] = v;
  store.set('settings', settings);
  applySettings();
}
$('#lang-list').innerHTML = hljs.listLanguages().map(l => `<option value="${l}">`).join('');
$('#font-list').innerHTML = Object.keys(FONTS).map(f => `<option value="${f}">`).join('');
const fontInputs = { uiFont: '#set-ui-font', pageFont: '#set-page-font', codeFont: '#set-code-font' };
for (const [k, sel] of Object.entries(fontInputs)) {
  const el = $(sel);
  el.addEventListener('input', () => { if (el.value.trim()) setSetting(k, el.value.trim()); });
  el.addEventListener('focus', () => { el.dataset.prev = el.value; el.value = ''; }); // show the full list
  el.addEventListener('blur', () => { if (!el.value.trim()) el.value = el.dataset.prev; });
}
$('#set-page-size').addEventListener('change', e => setSetting('pageSize', e.target.value));
$('#theme-seg').addEventListener('click', e => { if (e.target.dataset.theme) setSetting('theme', e.target.dataset.theme); });
$('#cal-mode-seg').addEventListener('click', e => { if (e.target.dataset.cal) setSetting('calMode', e.target.dataset.cal); });
$('#carry-seg').addEventListener('click', e => { if (e.target.dataset.carry) setSetting('carryTodos', e.target.dataset.carry); });
$('#updates-seg').addEventListener('click', e => {
  if (!e.target.dataset.updates) return;
  setSetting('updates', e.target.dataset.updates);
  if (settings.updates === 'on') checkForUpdate();
});

const RELEASES = 'https://github.com/dominik-hurcik/hebdo/releases/latest';
const LATEST_RELEASE = 'https://api.github.com/repos/dominik-hurcik/hebdo/releases/latest';
const DAY = 24 * 60 * 60 * 1000;
let appVersion = '';
function isNewer(a, b) {
  const [x, y] = [a, b].map(v => v.replace(/^v/, '').split('.').map(Number));
  const i = [0, 1, 2].find(n => (x[n] || 0) !== (y[n] || 0));
  return i !== undefined && (x[i] || 0) > (y[i] || 0);
}
async function checkForUpdate() {
  store.set('updateCheckedAt', Date.now());
  const note = $('#update-note');
  note.textContent = 'Checking…';
  try {
    const res = await fetch(LATEST_RELEASE, { cache: 'no-store', referrerPolicy: 'no-referrer' });
    if (!res.ok) throw Error('GitHub answered ' + res.status);
    const { tag_name: tag } = await res.json();
    const newer = isNewer(tag, appVersion);
    note.textContent = newer ? `Hebdo ${tag.replace(/^v/, '')} is out` : 'You have the latest version';
    $('#update-btn').hidden = !newer;
  } catch (err) { note.textContent = 'Could not check. ' + (err.message || err); }
}
function checkForUpdateDaily() {
  if (settings.updates === 'on' && Date.now() - store.get('updateCheckedAt', 0) > DAY) checkForUpdate();
}
$('#check-update-btn').onclick = checkForUpdate;
$('#update-btn').onclick = () => invoke('open_url', { url: RELEASES }).catch(toast);

function showRootPath() {
  const short = rootDir.replace(/^\/Users\/[^/]+/, '~');
  $('#root-path').textContent = short;
  const sr = $('#set-root-path');
  if (sr) { sr.textContent = '\u200e' + short; sr.title = rootDir; }
}
function openSettings() {
  for (const [k, sel] of Object.entries(fontInputs)) $(sel).value = settings[k];
  $('#set-page-size').value = settings.pageSize;
  showRootPath();
  $('#settings').hidden = false;
}
$('#set-root-btn').onclick = async () => {
  try {
    const np = await invoke('pick_root_dir');
    if (!np || np === rootDir) return;
    await flush();
    if (unsaved.size) return toast('Some pages are not saved yet, so the notes folder stays the same.', 6000);
    await enqueue(async () => {
      await invoke('use_picked_root_dir');
      showEmpty();
    });
    histories.clear();
    recent = [];
    store.set('recent', recent);
    rootDir = np;
    selectedDir = '';
    openDirs.clear();
    store.set('openDirs', []);
    showRootPath();
    await refreshTree(true);
    toast('Notes folder updated');
  } catch (err) { toast(err); }
};
const settingsEl = $('#settings');
settingsEl.addEventListener('mousedown', e => { if (e.target === settingsEl) settingsEl.hidden = true; });
settingsEl.addEventListener('keydown', e => { if (e.key === 'Escape') settingsEl.hidden = true; });
applySettings();

// ---------- find in page (⌘F) ----------
const findBar = $('#find-bar'), findInput = $('#find-input'), findCount = $('#find-count');
let findRanges = [], findIdx = 0;
function clearFindHighlights() {
  if (window.CSS?.highlights) {
    CSS.highlights.delete('find-all');
    CSS.highlights.delete('find-current');
  }
}
function openFind() {
  if (!current) return;
  findBar.hidden = false;
  findInput.focus();
  findInput.select();
  runFind();
}
function closeFind() {
  if (findBar.hidden) return;
  findBar.hidden = true;
  findRanges = [];
  findIdx = 0;
  findCount.textContent = '';
  clearFindHighlights();
}
function runFind() {
  clearFindHighlights();
  findRanges = [];
  findIdx = 0;
  const q = findInput.value.toLowerCase();
  if (!q || !current) { findCount.textContent = ''; return; }
  for (const field of [titleEl, ...editor.querySelectorAll('.content, .cell')]) {
    const hay = field.textContent.toLowerCase();
    for (let pos = hay.indexOf(q); pos !== -1; pos = hay.indexOf(q, pos + q.length)) {
      findRanges.push(rangeAt(field, pos, pos + q.length));
    }
  }
  showFindMatch(0);
}
function showFindMatch(i) {
  if (!findRanges.length) {
    findCount.textContent = findInput.value ? '0 / 0' : '';
    clearFindHighlights();
    return;
  }
  findIdx = ((i % findRanges.length) + findRanges.length) % findRanges.length;
  findCount.textContent = `${findIdx + 1} / ${findRanges.length}`;
  const r = findRanges[findIdx];
  if (window.CSS?.highlights && window.Highlight) {
    CSS.highlights.set('find-all', new Highlight(...findRanges));
    CSS.highlights.set('find-current', new Highlight(r));
  } else {
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }
  const el = r.startContainer.parentElement;
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
findInput.addEventListener('input', runFind);
findInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); showFindMatch(findIdx + (e.shiftKey ? -1 : 1)); }
  else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
});
$('#find-prev').onclick = () => showFindMatch(findIdx - 1);
$('#find-next').onclick = () => showFindMatch(findIdx + 1);
$('#find-close').onclick = closeFind;

// ---------- calendar & weekly/daily notes ----------
const calEl = $('#calendar');

function collectJournalPaths(nodes) {
  journalPaths.clear();
  const walk = list => {
    for (const n of list) {
      if (n.dir) walk(n.children || []);
      else if (n.path.startsWith('Journal/')) journalPaths.add(n.path);
    }
  };
  walk(nodes);
}

function renderCalendar() {
  const el = $('#calendar');
  if (!el) return;
  const focusedDay = el.contains(document.activeElement) ? document.activeElement.dataset.date : null;
  const mode = settings.calMode || 'daily';
  el.className = mode;
  const todayKey = CAL.dateKey(new Date());
  const rows = CAL.monthGrid(calYear, calMonth);
  let html = `<div class="cal-head">` +
    `<button class="cal-title" data-cal="home" title="Jump to current month">${CAL.MONTHS[calMonth]} ${calYear}</button>` +
    `<div class="cal-nav"><button data-cal="prev" aria-label="Previous month">‹</button><button data-cal="next" aria-label="Next month">›</button></div>` +
    `</div><div class="cal-dow"><span>W</span><span>M</span><span>T</span><span>W</span><span>T</span><span>F</span><span>S</span><span>S</span></div>`;
  for (const r of rows) {
    const wkPath = `Journal/${r.key}.md`;
    const wkActive = current === wkPath;
    const wkHas = journalPaths.has(wkPath);
    html += `<div class="cal-row${wkActive ? ' active' : ''}" data-week="${r.key}" data-date="${r.days[0].key}">`;
    html += `<span class="cal-wk${wkHas ? ' has-note' : ''}" title="Open the note for week ${r.week}">${r.week}</span>`;
    for (const d of r.days) {
      const dayPath = `Journal/${d.key}.md`;
      const cls = ['cal-day'];
      if (!d.inMonth) cls.push('out');
      if (d.key === todayKey) cls.push('today');
      if (mode === 'daily' && current === dayPath) cls.push('active');
      if (journalPaths.has(dayPath)) cls.push('has-note');
      html += `<span class="${cls.join(' ')}" data-date="${d.key}" role="button" tabindex="-1" aria-label="${d.date.toDateString()}">${d.date.getDate()}</span>`;
    }
    html += '</div>';
  }
  el.innerHTML = html;
  const reachable = el.querySelector('.cal-day.active, .cal-day.today') || el.querySelector('.cal-day:not(.out)');
  reachable.tabIndex = 0;
  if (focusedDay) focusDay(focusedDay);
}
function focusDay(key) {
  const day = calEl.querySelector(`.cal-day[data-date="${key}"]`);
  if (!day) return;
  calEl.querySelectorAll('.cal-day').forEach(d => { d.tabIndex = d === day ? 0 : -1; });
  day.focus();
}
const dayFrom = key => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); };
calEl.addEventListener('keydown', e => {
  const key = e.target.closest('.cal-day')?.dataset.date;
  if (!key || hasMod(e)) return;
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
  if (step) {
    e.preventDefault();
    const d = dayFrom(key);
    d.setDate(d.getDate() + step);
    const isShown = calEl.querySelector(`.cal-day:not(.out)[data-date="${CAL.dateKey(d)}"]`);
    if (!isShown) { calYear = d.getFullYear(); calMonth = d.getMonth(); renderCalendar(); }
    focusDay(CAL.dateKey(d));
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    openCalendarNote(dayFrom(key), e.shiftKey ? 'weekly' : settings.calMode);
  }
});

async function openTodosBefore(note) {
  const path = settings.carryTodos === 'on' && CAL.previousNote(journalPaths, note.key);
  if (!path) return [];
  try { return MD.parse(await invoke('read_note', { path })); } catch { return []; }
}
async function openCalendarNote(d = new Date(), mode = settings.calMode) {
  await flush();
  const noteFor = mode === 'daily' ? CAL.dailyNote : CAL.weeklyNote;
  const note = noteFor(d);
  if (journalPaths.has(note.path) || unsaved.has(note.path)) return openNote(note.path);
  const isNow = note.key === noteFor(new Date()).key;
  const blocks = CAL.carryTodos(MD.parse(note.template), isNow ? await openTodosBefore(note) : []);
  // Open as an unsaved draft so browsing empty days never clutters Journal/.
  await closeSketch();
  await flushTyping();
  closeSlash();
  closeFind();
  const normalized = MD.serialize(blocks);
  forgetImages();
  current = note.path;
  draftNote = true;
  lastSaved = normalized;
  selectedDir = 'Journal';
  applyPageView();
  titleEl.textContent = base(note.path);
  showCrumbs();
  $('#page').hidden = false;
  render(normalized);
  histories.delete(note.path);
  snapshot();
  $('#main').scrollTop = 0;
  markActive();
  const todo = [...editor.querySelectorAll('.block[data-type="todo"]')].find(b => !content(b).textContent.trim());
  focusBlock(todo || editor.firstElementChild, 0);
}

calEl.addEventListener('click', e => {
  const nav = e.target.closest('button[data-cal]');
  if (nav) {
    const op = nav.dataset.cal;
    if (op === 'home') { const n = new Date(); calYear = n.getFullYear(); calMonth = n.getMonth(); }
    else {
      calMonth += op === 'next' ? 1 : -1;
      if (calMonth < 0) { calMonth = 11; calYear--; }
      else if (calMonth > 11) { calMonth = 0; calYear++; }
    }
    renderCalendar();
    return;
  }
  const day = e.target.closest('.cal-day');
  const row = e.target.closest('.cal-row');
  if (!row) return;
  const isWeek = !!e.target.closest('.cal-wk');
  const key = (settings.calMode === 'daily' && day) ? day.dataset.date : row.dataset.date;
  openCalendarNote(dayFrom(key), isWeek ? 'weekly' : settings.calMode);
});

// ---------- global ----------
$('#today-btn').onclick = () => {
  const n = new Date();
  calYear = n.getFullYear();
  calMonth = n.getMonth();
  renderCalendar();
  openCalendarNote(n);
};
$('#settings-btn').onclick = openSettings;
$('#search-btn').onclick = openPalette;
$('#new-note-btn').onclick = () => newNote();
$('#new-folder-btn').onclick = () => newFolder();
$('#new-sketch-btn').onclick = () => newSketch();
$('#root-path').onclick = () => copyPath('');

document.addEventListener('keydown', e => {
  if (!hasMod(e)) return;
  const k = e.key.toLowerCase();
  if (k === 'z' || k === 'y') {
    // Page undo whenever the page has focus or blocks are selected; native undo elsewhere (title, search).
    const a = document.activeElement;
    if (current && palette.hidden && settingsEl.hidden && !a?.closest('input:not(.check), select, #title')) {
      e.preventDefault();
      undo(k === 'y' || e.shiftKey ? 1 : -1);
    }
    return;
  }
  if (k === 'e' && e.shiftKey) { e.preventDefault(); exportPdf(); return; }
  if (k === 'k' || k === 'p') { e.preventDefault(); palette.hidden ? openPalette() : closePalette(); }
  else if (k === 'n' && e.shiftKey) { e.preventDefault(); newFolder(); }
  else if (e.code === 'KeyN' && e.altKey) { e.preventDefault(); newSketch(); }
  else if (k === 'f' && e.shiftKey) { e.preventDefault(); togglePresent(); }
  else if (k === 'f' && current) { e.preventDefault(); openFind(); }
  else if (k === 't') { e.preventDefault(); $('#today-btn').click(); }
  else if (k === 'n') { e.preventDefault(); newNote(); }
  else if (k === 's') { e.preventDefault(); flush(); }
  else if (k === ',') { e.preventDefault(); settingsEl.hidden ? openSettings() : (settingsEl.hidden = true); }
  else if (k === '\\') { e.preventDefault(); document.body.classList.toggle('no-sidebar'); }
});

// Pick up edits made outside the app (AI agents, other editors, sync) every 2 seconds.
setInterval(() => {
  refreshTree().catch(() => {});
  retryUnsaved();
  checkForUpdateDaily();
  readOutsideEdits();
}, 2000);
function readOutsideEdits() {
  return enqueue(async () => {
    if (sketchPath && sketch && !sketchTimer) {
      const path = sketchPath, seen = sketchSaved;
      const isStale = () => path !== sketchPath || !sketch || sketchTimer || unsaved.has(path) || seen !== sketchSaved;
      let json;
      try { json = await invoke('read_note', { path }); } catch { return isStale() ? undefined : showEmpty(); }
      if (!isStale() && json !== sketchSaved) { sketchSaved = json; sketch.load(json); }
      return;
    }
    if (!current || draftNote || saveTimer || renameTimer) return;
    const path = current;
    const isStale = () => path !== current || draftNote || saveTimer || renameTimer || unsaved.has(path);
    let md;
    try { md = await invoke('read_note', { path }); } catch { return isStale() ? undefined : showEmpty(); }
    if (!isStale() && md !== lastSaved) {
      const hadFocus = editor.contains(document.activeElement);
      const idx = focusedIndex();
      const activeField = document.activeElement?.closest?.('.content, .cell');
      const off = activeField ? caretOffset(activeField) : null;
      lastSaved = md;
      render(md);
      snapshot();
      if (hadFocus && idx >= 0) {
        const target = editor.children[Math.min(idx, editor.children.length - 1)];
        if (target) focusBlock(target, off ?? 'end');
      }
      if (!findBar.hidden) runFind();
    }
  });
}
window.addEventListener('blur', () => flush());

(async () => {
  rootDir = await invoke('root_dir');
  showRootPath();
  appVersion = await window.__TAURI__.app.getVersion();
  $('#app-version').textContent = 'Hebdo ' + appVersion;
  if (settings.updates === 'on') checkForUpdate();
  await refreshTree(true);
  const last = store.get('last', null);
  if (last) await openNote(last).catch(() => {});
  else if (!treeEl.querySelector('.item:not(.section)')) {
    // First run: drop in a welcome page so the editor is not empty.
    const path = await invoke('create_note', { dir: '' });
    const np = await invoke('rename', { path, name: 'Welcome' }).catch(() => path);
    await invoke('write_note', { path: np, content: WELCOME });
    await refreshTree(true);
    await openNote(np);
  }
})();

const WELCOME = keys(`Type **/** on an empty line to insert any block: headings, lists, to-dos, tables, code, quotes, callouts and dividers.

## Shortcuts

- **⌘N** new page, **⇧⌘N** new folder, **⌘K** search
- **⌘B** bold, **⌘I** italic, **⌘E** inline code, **⇧⌘X** strikethrough
- **Tab** / **⇧Tab** indent list items, **⇧⌘↑/↓** move a block
- Markdown works as you type: \`# \`, \`- \`, \`1. \`, \`[] \`, \`> \`, \`---\`, and three backticks for code

## Your notes are plain files

Every page is a Markdown file in your notes folder (path in the bottom-left corner). AI agents can read and edit them directly, and changes show up here within 2 seconds.

- [ ] Try the slash menu
- [ ] Make a table

| Feature | Status |
| --- | --- |
| Folders | Done |
| Search | Done |
`);
