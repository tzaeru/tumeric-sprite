// Timeline (#timeline): an exposure sheet. Rows = layers (top layer first), columns = frames,
// each cell shows which drawing of that layer the frame shows (A, B, ...) or nothing. A drawing
// linked over several frames shows a continuation line instead of repeating its letter. A layer
// with a proposal layer (proposal.js) has an indented sub-row right under its own row: its eye,
// an In game switch, and a mark in each frame whose drawing has proposal pixels; clicking it
// works on the proposal side of that layer. Above the frame headers, animation (tag) bars. A
// toolbar with layer / frame / this-frame / playback / onion / proposals / duration controls
// sits on top; the top edge drags to resize. Commands live in timeline-actions.js, menus and
// popover editors in timeline-menus.js.
//
// Mouse: click a cell = go there; Shift+click = extend the frame selection; drag along a row
// from a drawing = link it over the dragged frames; double-click a cell = on / off in that frame
// (T); hover a cell = a thumbnail of its drawing; right-click anything = its menu. Frame
// headers: click = go to the frame, Shift+click / drag select frames, double-click = change the
// duration (of the selected frames when it is inside the selection). Animation bars: click =
// select its frames (the preview shows it), drag an end = change its frames, double-click =
// edit. Layer headers: eye (Alt+click: show only this layer), padlock, double-click the name to
// rename (a new layer opens its name field at once), drag to reorder, the Guide toggle (a layer
// never in the game; a faded one has an opacity slider).
//
// Height: unless the user dragged the edge, the timeline fits its rows, proposal rows included
// (compact rows when there are many), within a cap that leaves the canvas most of the room, and
// gives up a few rows when that lets the art fit at the next whole zoom (a room at 2x instead of
// 1x). H (focus mode) hides the side panel and the timeline until pressed again.

import * as shortcuts from '../shortcuts.js';
import * as F from '../frames.js';
import * as A from './timeline-actions.js';
import * as menus from './timeline-menus.js';
import { framesLabel } from './timeline-actions.js';
import { drawingLetter, drawingUsage, formatFrameList, hasPixels } from '../doc.js';
import { slugify } from '../docio.js';
import { ICONS } from '../icons.js';
import { closePopup } from './popup.js';
import { FIT_PAD } from '../view.js';
import { clamp, loadJSON, saveJSON } from '../util.js';
import { $, h, esc, actionButton, numberText } from './dom.js';

const STORE_KEY = 'tq-sprite.timeline-height';
const MIN_H = 110;
const MIN_AUTO_H = 200; // the automatic height never goes below this (unless a zoom step needs it)
const ROW_H = 26;
const ROW_H_COMPACT = 20;
const COMPACT_FROM = 7; // rows (layers and proposal rows) from which rows get compact
const LANE_H = 20; // matches --lane-h
const FHEAD_H = 34; // matches --fhead-h
const SCROLLBAR_ROOM = 16; // under the last row when the sheet scrolls sideways
const ZOOM_STEP_MAX = 4; // shrink for the next zoom only up to this zoom (big sprites)
const MIN_ROWS = 4; // layer rows that stay visible when shrinking for a zoom step
const THUMB_DELAY = 350;

let ed;
let root;
let scroller;
let sheet;
let dropLine;
let infoEl;
let playBtn;
let onionBtn;
let proposalsBtn;
let onionWrap;
let durInput;
let durWhat;
let focusChip;
let cells = []; // cells[layerIndex][frame]
let pcells = []; // proposal row cells: pcells[layerIndex][frame] (layers with a proposal layer)
let fheads = [];
let lheads = []; // by layer index
let pheads = []; // proposal row headers, by layer index
let tagEls = [];
let drag = null;
let anchor = 0; // first frame of a Shift+click range
let headPress = { f: -1, time: 0, sel: null }; // last press on a frame header (for double-clicks)
let focusMode = false;
const buttons = [];

// Rows of the sheet: one per layer plus one per proposal layer.
const rowCount = () => (ed.doc?.layers ?? []).reduce((n, l) => n + (l.proposal ? 2 : 1), 0);
const rowHeight = () => (rowCount() >= COMPACT_FROM ? ROW_H_COMPACT : ROW_H);

// ---------- rendering ----------

function layerHead(layer, li) {
  const name = esc(layer.name);
  const guide = F.isGuide(layer);
  const solo = 'Alt+click: show only this layer';
  const note = esc(A.visibilityNote(layer));
  const eye = layer.visible
    ? `<button type="button" class="tl-ic tl-eye" data-act="visible" title="Hide &quot;${name}&quot; while you work (${note}) · ${solo}">${ICONS.eye}</button>`
    : `<button type="button" class="tl-ic tl-eye off" data-act="visible" title="&quot;${name}&quot; is hidden (${note}) — click to show it · ${solo}">${ICONS.eyeOff}</button>`;
  const lock = layer.locked
    ? `<button type="button" class="tl-ic tl-lock on" data-act="locked" title="&quot;${name}&quot; is locked — click to unlock it for painting">${ICONS.lock}</button>`
    : `<button type="button" class="tl-ic tl-lock" data-act="locked" title="Lock &quot;${name}&quot; so it cannot be changed">${ICONS.unlock}</button>`;
  let badges = '';
  if (layer.reference) {
    const pct = Math.round((layer.opacity / 255) * 100);
    badges += `<input type="range" class="tl-opacity" min="0" max="255" step="1" value="${layer.opacity}" data-l="${li}" title="Guide opacity ${pct}% (only in the editor)" aria-label="Guide layer opacity">`;
  }
  badges += layer.glow
    ? `<button type="button" class="tl-badge tl-guide tl-light on" data-act="glow" aria-pressed="true" title="Glow layer: what is drawn on it shines by itself in the game; it is written as a strip of its own (name.glow.png) — click to make it a plain guide layer">Glow</button>`
    : layer.light
    ? `<button type="button" class="tl-badge tl-guide tl-light on" data-act="light" aria-pressed="true" title="Light layer: where it is drawn the room keeps its colors in a mood${ed.project.moods ? ' (Moods…)' : ''}; a room exports it as light.png, never into its sheets — click to make it a plain guide layer">Light</button>`
    : guide
    ? `<button type="button" class="tl-badge tl-guide on" data-act="guide" aria-pressed="true" title="Guide layer: ${layer.reference ? 'shown faded, any colors, ' : ''}never in the game — click to make it a normal layer in the game">Guide</button>`
    : `<button type="button" class="tl-badge tl-guide" data-act="guide" aria-pressed="false" title="Make &quot;${name}&quot; a guide layer: shown faded, any colors, never in the game (a sketch or a tracing reference)">${ICONS.ref}</button>`;
  return `<div class="tl-lhead${layer.visible ? '' : ' hidden'}${guide ? ' guide' : ''}" data-l="${li}">`
    + '<span class="tl-grip" title="Drag to reorder layers" aria-hidden="true"></span>'
    + eye + lock
    + `<span class="tl-lname" title="${name} — double-click to rename, drag to reorder">${name}</span>`
    + `<span class="tl-badges">${badges}</span></div>`;
}

function cellHtml(layer, li, f, run) {
  const name = esc(layer.name);
  const row = layer.visible ? '' : ' l-hidden';
  if (!run.drawing) {
    return `<div class="tl-cell empty${row}" data-l="${li}" data-f="${f}" title="${name} · frame ${f + 1}: nothing in this frame — double-click or T to show the layer here"><i class="tl-dot"></i></div>`;
  }
  let cls = `tl-cell${row}`;
  let inner = '';
  if (run.start) {
    cls += run.end ? ' single' : ' start';
    inner = `<b class="tl-chip">${run.letter}</b>`;
  } else {
    cls += run.end ? ' hold end' : ' hold';
  }
  // No title: hovering shows the drawing's thumbnail with the same text (showThumb).
  return `<div class="${cls}" data-l="${li}" data-f="${f}" aria-label="${name} · frame ${f + 1}: drawing ${run.letter}${run.start ? '' : ' (linked)'}">${inner}</div>`;
}

// The proposal row's header: indented under its layer, with its own eye, a label and the In game
// switch (off by default).
function proposalHead(layer, li) {
  const p = layer.proposal;
  const name = esc(layer.name);
  const shown = layer.visible && p.visible;
  const eye = p.visible
    ? `<button type="button" class="tl-ic tl-eye" data-act="proposal-visible" title="Hide the proposal of &quot;${name}&quot; while you work (only in the editor: In game decides what the game gets)">${ICONS.eye}</button>`
    : `<button type="button" class="tl-ic tl-eye off" data-act="proposal-visible" title="The proposal of &quot;${name}&quot; is hidden — click to show it">${ICONS.eyeOff}</button>`;
  let game;
  if (F.isGuide(layer)) {
    game = `<button type="button" class="tl-badge tl-ingame" disabled aria-pressed="false" title="&quot;${name}&quot; is a guide layer: never in the game, and neither is its proposal">In game</button>`;
  } else if (p.inGame) {
    game = `<button type="button" class="tl-badge tl-ingame on" data-act="proposal-game" aria-pressed="true" title="In game: the export flattens these proposal pixels over the drawings of &quot;${name}&quot;. Here they stay apart on this row. Click to keep them out of the game again">In game</button>`;
  } else {
    game = `<button type="button" class="tl-badge tl-ingame" data-act="proposal-game" aria-pressed="false" title="Not in the game: the export has only the hand-drawn pixels of &quot;${name}&quot;. Click to put these proposal pixels into the game too, flattened over the drawings; here they stay apart, and you can switch back any time">In game</button>`;
  }
  return `<div class="tl-lhead tl-phead${shown ? '' : ' hidden'}" data-l="${li}" data-side="proposal">`
    + '<span class="tl-pindent" aria-hidden="true"></span>'
    + eye
    + `<span class="tl-pname" title="Proposal layer of &quot;${name}&quot;: machine-made pixels, kept apart from the hand-drawn ones. Click a frame to paint or select on it; right-click for Merge into drawing, Clear and Delete">`
    + `<span class="tl-picon">${ICONS.proposal}</span><span class="tl-plabel">proposal</span></span>`
    + `<span class="tl-badges">${game}</span></div>`;
}

// A cell of a proposal row: a mark when the frame's drawing has proposal pixels.
function proposalCellHtml(layer, li, f, has) {
  const name = esc(layer.name);
  const d = layer.cels[f];
  const row = layer.visible && layer.proposal.visible ? '' : ' l-hidden';
  const base = `class="tl-cell tl-pcell%s${row}" data-l="${li}" data-f="${f}" data-side="proposal"`;
  if (!d) return `<div ${base.replace('%s', ' none')} title="${name} · frame ${f + 1}: nothing in this frame — painting the proposal here makes an empty drawing for it"></div>`;
  const letter = drawingLetter(layer, d);
  return has(d)
    ? `<div ${base.replace('%s', ' has')} aria-label="Proposal of ${name} drawing ${letter} · frame ${f + 1}: has proposal pixels"><i class="tl-pmark"></i></div>`
    : `<div ${base.replace('%s', '')} title="Proposal of ${name} drawing ${letter} · frame ${f + 1}: empty"></div>`;
}

function tagHtml(t, i, lane) {
  const dir = menus.DIRECTIONS.find((d) => d.value === t.direction) ?? menus.DIRECTIONS[0];
  const name = esc(t.name);
  const title = `${t.name} · ${framesLabel(t.from, t.to)} · ${dir.label.toLowerCase()}, ${t.loop ? 'loops' : 'plays once'} — click: select its frames (the preview shows it) · drag its ends: change its frames · double-click: edit · Enter plays it`;
  return `<div class="tl-tag" data-tag="${i}" style="--tag:${esc(t.color || F.TAG_COLORS[0])}; --from:${t.from}; --len:${t.to - t.from + 1}; --lane:${lane}" title="${esc(title)}">`
    + `<span class="tl-tag-end from" data-end="from" title="Drag: where &quot;${name}&quot; starts"></span>`
    + `<span class="tl-tag-name">${name}</span><span class="tl-tag-dir">${dir.glyph}${t.loop ? '' : '<i class="tl-once">1×</i>'}</span>`
    + `<span class="tl-tag-end to" data-end="to" title="Drag: where &quot;${name}&quot; ends"></span></div>`;
}

function render() {
  const doc = ed.doc;
  if (!doc) return;
  hideThumb();
  const N = doc.frames.length;
  const L = doc.layers.length;
  const { lanes, count } = F.tagLanes(doc.tags);
  sheet.style.setProperty('--frames', N);
  sheet.style.setProperty('--lanes', Math.max(1, count));
  sheet.style.setProperty('--rows', rowCount());
  root.style.setProperty('--row-h', `${rowHeight()}px`);
  root.classList.toggle('compact', rowHeight() === ROW_H_COMPACT);
  const out = [];
  out.push('<div class="tl-corner"><span class="tl-corner-tags">Animations</span>'
    + '<span class="tl-corner-heads"><span>Layers</span><span class="tl-corner-ms" title="Frame numbers, durations in milliseconds below — double-click a frame to change its duration">frame · ms</span></span></div>');
  out.push('<div class="tl-tags">');
  doc.tags.forEach((t, i) => out.push(tagHtml(t, i, lanes[i])));
  if (!doc.tags.length) {
    out.push('<div class="tl-tags-hint">No animations yet — “Animation” adds one (idle, walk, blink…)</div>');
  }
  out.push('</div>');
  doc.frames.forEach((fr, f) => {
    out.push(`<div class="tl-fhead" data-f="${f}" title="Frame ${f + 1} · ${fr.duration} ms — click to go there, Shift+click or drag to select several, double-click to change the duration">`
      + `<span class="tl-fnum">${f + 1}</span><span class="tl-fdur">${fr.duration}</span></div>`);
  });
  const marks = new Map(); // drawing -> whether its proposal has pixels (each one scanned once)
  const has = (d) => {
    if (!marks.has(d)) marks.set(d, hasPixels(d.proposal));
    return marks.get(d);
  };
  for (let r = 0; r < L; r++) {
    const li = L - 1 - r;
    const layer = doc.layers[li];
    out.push(layerHead(layer, li));
    const runs = F.celRuns(layer);
    for (let f = 0; f < N; f++) out.push(cellHtml(layer, li, f, runs[f]));
    if (!layer.proposal) continue;
    out.push(proposalHead(layer, li));
    for (let f = 0; f < N; f++) out.push(proposalCellHtml(layer, li, f, has));
  }
  sheet.innerHTML = out.join('');
  sheet.append(dropLine);
  renameTip?.remove();

  cells = doc.layers.map(() => new Array(N));
  pcells = doc.layers.map((l) => (l.proposal ? new Array(N) : null));
  for (const el of sheet.querySelectorAll('.tl-cell')) (el.dataset.side === 'proposal' ? pcells : cells)[+el.dataset.l][+el.dataset.f] = el;
  fheads = [...sheet.querySelectorAll('.tl-fhead')];
  lheads = [];
  pheads = [];
  for (const el of sheet.querySelectorAll('.tl-lhead')) (el.dataset.side === 'proposal' ? pheads : lheads)[+el.dataset.l] = el;
  tagEls = [...sheet.querySelectorAll('.tl-tag')];
  for (const input of sheet.querySelectorAll('.tl-opacity')) bindOpacity(input);
  syncWide();
  syncHighlights();
  syncToolbar();
}

// Room for a sideways scrollbar under the last row only when the sheet is wider than the view.
function syncWide() {
  const f = fheads[0];
  const wide = !!f && f.offsetLeft + fheads.length * f.offsetWidth > scroller.clientWidth + 1;
  sheet.classList.toggle('wide', wide);
  return wide;
}

// The current cell, its row and the cells linked to it are marked on the side being worked on
// only (the drawing row or the proposal row), so which one a stroke goes into is plain to see.
function syncHighlights() {
  const doc = ed.doc;
  if (!doc || !cells.length) return;
  const f = ed.frame;
  const l = ed.layer;
  const { from, to } = ed.frameSel;
  const multi = to > from;
  const cur = doc.layers[l]?.cels[f] ?? null;
  fheads.forEach((el, i) => {
    el.classList.toggle('cur', i === f);
    el.classList.toggle('sel', multi && i >= from && i <= to);
  });
  const mark = (grid, side) => grid.forEach((row, li) => {
    const cels = doc.layers[li]?.cels;
    const here = li === l && ed.side === side;
    row?.forEach((el, i) => {
      el.classList.toggle('cur-f', i === f);
      el.classList.toggle('cur-l', here);
      el.classList.toggle('cur', i === f && here);
      el.classList.toggle('sel-f', multi && i >= from && i <= to);
      el.classList.toggle('related', here && !!cur && i !== f && cels?.[i] === cur);
    });
  });
  mark(cells, 'drawing');
  mark(pcells, 'proposal');
  lheads.forEach((el, li) => el?.classList.toggle('cur', li === l && ed.side === 'drawing'));
  pheads.forEach((el, li) => el?.classList.toggle('cur', li === l && ed.side === 'proposal'));
  const playing = ed.playing ? A.playingTagName() : undefined;
  const picked = A.getPreferredTag();
  tagEls.forEach((el, i) => {
    const t = doc.tags[i];
    el.classList.toggle('cur', !!t && t.from <= f && f <= t.to);
    el.classList.toggle('picked', !!t && t === picked);
    el.classList.toggle('playing', !!t && playing === t.name);
  });
}

// Keeps the current cell in view (the sticky headers cover the top and left edges).
function ensureVisible() {
  const c = (ed.side === 'proposal' ? pcells : cells)[ed.layer]?.[ed.frame];
  if (!c || !fheads.length) return;
  const headW = lheads[ed.layer]?.offsetWidth ?? 0;
  const topH = (sheet.querySelector('.tl-tags')?.offsetHeight ?? 0) + fheads[0].offsetHeight;
  const sc = scroller;
  const left = c.offsetLeft;
  const right = left + c.offsetWidth;
  if (left - headW < sc.scrollLeft) sc.scrollLeft = left - headW;
  else if (right > sc.scrollLeft + sc.clientWidth) sc.scrollLeft = right - sc.clientWidth;
  const top = c.offsetTop;
  const bottom = top + c.offsetHeight;
  if (top - topH < sc.scrollTop) sc.scrollTop = top - topH;
  else if (bottom > sc.scrollTop + sc.clientHeight) sc.scrollTop = bottom - sc.clientHeight;
}

// ---------- toolbar ----------

function syncToolbar() {
  for (const b of buttons) b.update();
  const doc = ed.doc;
  const layer = ed.currentLayer();
  const d = ed.currentCel();
  const toggle = buttons.find((b) => b.dataset.action === 'cel.toggle');
  if (toggle && layer) {
    const keys = shortcuts.keysLabel('cel.toggle');
    const r = A.frameRange();
    if (d || layer.cels.slice(r.from, r.to + 1).some(Boolean)) toggle.title = `Off: hide "${layer.name}" in ${framesLabel(r.from, r.to)} (${keys})`;
    else {
      const target = F.toggleTarget(layer, r.from);
      toggle.title = target
        ? `On: show drawing ${drawingLetter(layer, target)} of "${layer.name}" in ${framesLabel(r.from, r.to)} (${keys})`
        : `"${layer.name}" in this frame on/off (${keys}) — paint here first`;
    }
  }
  playBtn.innerHTML = ed.playing ? ICONS.stop : ICONS.play;
  playBtn.append(h('span', { class: 'btn-label' }, ed.playing ? 'Stop' : 'Play'));
  playBtn.classList.toggle('active', ed.playing);
  if (doc) {
    const tag = F.tagAt(doc, ed.frame, A.getPreferredTag());
    playBtn.title = shortcuts.tooltip('anim.play', ed.playing ? 'Stop' : tag ? `Play "${tag.name}"` : 'Play all frames');
  }
  onionBtn.classList.toggle('active', ed.onion.on);
  onionBtn.title = shortcuts.tooltip('onion.toggle', `Onion skin ${ed.onion.on ? 'on' : 'off'}: ${ed.onion.before} previous, ${ed.onion.after} next — ▾ or right-click for how many`);
  syncProposals();
  syncDuration();
  const info = layer && d ? A.celInfo() : null;
  if (info?.linked) {
    infoEl.innerHTML = `${ICONS.link}<span>Linked: <b>${info.letter}</b> in frames ${info.frames}</span>`;
    infoEl.title = `Drawing ${info.letter}${info.side === 'proposal' ? ' and its proposal are' : ' is'} shown in frames ${info.frames}: painting changes all of them. ${shortcuts.keysLabel('cel.unique')} unlinks this frame (its own copy).`;
    infoEl.hidden = false;
  } else {
    infoEl.hidden = true;
  }
}

// The Proposals toggle: every proposal shown or hidden (view state); proposal rows fade when off.
function syncProposals() {
  if (!proposalsBtn) return;
  const n = ed.doc?.layers.filter((l) => l.proposal).length ?? 0;
  proposalsBtn.classList.toggle('active', ed.showProposals);
  proposalsBtn.setAttribute('aria-pressed', String(ed.showProposals));
  const has = n ? `${n === 1 ? 'one layer has' : `${n} layers have`} a proposal layer` : 'no layer has a proposal layer yet (right-click a layer: Add proposal layer)';
  proposalsBtn.title = shortcuts.tooltip('view.proposals', `Proposals ${ed.showProposals ? 'shown' : 'hidden'} on the canvas — machine-made pixels, kept apart from the hand-drawn ones; ${has}. Only the view: In game decides what the game gets`);
  root.classList.toggle('no-proposals', !ed.showProposals);
}

// The toolbar's Duration field: the duration of the selected frames (empty when they differ).
function syncDuration() {
  if (!durInput || !ed.doc) return;
  const { from, to } = A.frameRange();
  durWhat.textContent = `· ${framesLabel(from, to)}`;
  if (document.activeElement === durInput) return; // being typed in
  const d = A.sharedDuration(from, to);
  durInput.value = d == null ? '' : String(d);
  durInput.placeholder = d == null ? 'mixed' : '';
  durInput.classList.remove('invalid');
}

function applyDuration() {
  const { from, to } = A.frameRange();
  const text = numberText(durInput);
  const shared = A.sharedDuration(from, to);
  if ((text === '' && shared == null) || Number(text) === shared) return; // nothing new typed
  const problem = menus.durationProblem(text);
  if (problem) {
    ed.status(`${problem} — the duration was not changed`, 'warn');
    durInput.classList.add('invalid');
    return;
  }
  A.setDuration(from, to, Number(text));
}

function buildDuration() {
  durInput = h('input', {
    type: 'number', class: 'tl-dur-input', min: '1', max: String(F.MAX_DURATION), step: '1',
    'aria-label': 'Duration of the selected frames in milliseconds',
  });
  durWhat = h('span', { class: 'tl-dur-what' });
  durInput.addEventListener('change', applyDuration);
  durInput.addEventListener('input', () => durInput.classList.remove('invalid'));
  durInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyDuration();
      durInput.blur();
    } else if (e.key === 'Escape') { // puts the duration back as it was
      e.preventDefault();
      e.stopPropagation();
      const d = A.sharedDuration(A.frameRange().from, A.frameRange().to);
      durInput.value = d == null ? '' : String(d);
      durInput.blur();
    }
  });
  durInput.addEventListener('blur', () => setTimeout(syncDuration));
  return h('label', { class: 'tl-dur', title: 'How long the selected frames show, in milliseconds (Enter applies; also: double-click a frame number)' },
    h('span', { class: 'tl-dur-label' }, 'Duration'), durInput, h('span', { class: 'tl-dur-unit' }, 'ms'), durWhat);
}

function buildToolbar() {
  const btn = (id, icon, opts = {}) => {
    const b = actionButton(id, { icon, cls: `tl-btn ${opts.label ? '' : 'icon-btn'}`, ...opts });
    buttons.push(b);
    return b;
  };
  const group = (label, ...items) => h('div', { class: 'tl-group', role: 'group', 'aria-label': label },
    h('span', { class: 'tl-group-label' }, label), ...items);
  const sep = () => h('span', { class: 'tl-sep', role: 'separator' });
  const doc = () => ed.doc;

  playBtn = btn('anim.play', ICONS.play, { label: 'Play' });
  playBtn.classList.add('tl-play');
  onionBtn = btn('onion.toggle', ICONS.onion, { label: 'Onion' });
  proposalsBtn = btn('view.proposals', ICONS.proposal, { label: 'Proposals' });
  proposalsBtn.classList.add('tl-proposals');
  const more = h('button', {
    type: 'button', class: 'tl-btn icon-btn tl-more', html: ICONS.chevron,
    title: 'Onion skin: how many frames before and after (or right-click Onion)', 'aria-label': 'Onion skin settings', 'aria-haspopup': 'dialog',
    onclick: () => menus.onionPopover(more),
  });
  onionWrap = h('div', { class: 'tl-onion' }, onionBtn, more);
  onionBtn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    menus.onionPopover(more);
  });
  infoEl = h('div', { class: 'tl-info', hidden: true });

  return h('div', { class: 'tl-bar', role: 'toolbar', 'aria-label': 'Timeline' },
    group('Layer',
      btn('layer.new', ICONS.plus),
      btn('layer.duplicate', ICONS.dup),
      btn('layer.delete', ICONS.trash, { isEnabled: () => doc()?.layers.length > 1 })),
    sep(),
    group('Frame',
      btn('frame.new', ICONS.plus),
      btn('frame.duplicate', ICONS.dup),
      btn('frame.delete', ICONS.trash, { isEnabled: () => doc()?.frames.length > 1 })),
    sep(),
    group('This frame',
      btn('cel.toggle', ICONS.cel, { label: 'On/off' }),
      btn('cel.unique', ICONS.unlink, { label: 'Unlink', isEnabled: () => !!A.celInfo()?.linked })),
    sep(),
    playBtn,
    btn('anim.new', ICONS.tag, { label: 'Animation' }),
    sep(),
    onionWrap,
    proposalsBtn,
    sep(),
    buildDuration(),
    h('div', { class: 'tl-spacer' }),
    infoEl,
    btn('view.focus', ICONS.focus),
  );
}

// A proposal painted, merged or cleared: the marks of its row follow (one scan per change).
function syncProposalMarks({ drawing }) {
  const doc = ed.doc;
  if (!doc || !drawing) return;
  doc.layers.forEach((layer, li) => {
    const row = pcells[li];
    if (!row || !layer.proposal) return;
    let has = null;
    layer.cels.forEach((c, f) => {
      if (c?.proposal !== drawing || !row[f]) return;
      has ??= hasPixels(drawing);
      if (row[f].classList.contains('has') === has) return;
      row[f].classList.toggle('has', has);
      row[f].innerHTML = has ? '<i class="tl-pmark"></i>' : '';
    });
  });
}

// ---------- drawing thumbnails (hover) ----------

let thumbEl = null;
let thumbTimer = 0;
let thumbCell = null;

function hideThumb() {
  clearTimeout(thumbTimer);
  thumbTimer = 0;
  thumbCell = null;
  thumbEl?.remove();
  thumbEl = null;
}

function showThumb(cell) {
  const l = +cell.dataset.l;
  const f = +cell.dataset.f;
  const proposal = cell.dataset.side === 'proposal';
  const layer = ed.doc?.layers[l];
  const d = layer?.cels[f];
  thumbEl?.remove();
  thumbEl = null;
  if (!d || !cell.isConnected || (proposal && !d.proposal)) return;
  const usage = drawingUsage(layer, d);
  const letter = drawingLetter(layer, d);
  const where = usage.length > 1 ? `frames ${formatFrameList(usage)} (linked)` : `frame ${f + 1} only`;
  const area = menus.layerBounds(ed.doc, layer);
  thumbEl = h('div', { class: 'tl-thumb', role: 'tooltip' },
    h('div', { class: 'tl-thumb-pic' }, menus.drawingThumb(ed.doc, proposal ? d.proposal : d, 168, 112, { area })),
    h('div', { class: 'tl-thumb-cap' }, h('b', {}, proposal ? `Proposal of drawing ${letter}` : `Drawing ${letter}`), ` · ${layer.name} · ${where}`),
    h('div', { class: 'tl-thumb-hint' }, proposal
      ? `Machine-made pixels, kept apart · ${layer.proposal?.inGame ? 'in the game' : 'not in the game'} · right-click: Merge into drawing, Clear`
      : 'Double-click or T: off in this frame · drag along the row: link it to more frames'));
  $('#popup-root').append(thumbEl);
  const r = cell.getBoundingClientRect();
  const t = thumbEl.getBoundingClientRect();
  const left = clamp(r.left + r.width / 2 - t.width / 2, 6, window.innerWidth - t.width - 6);
  const top = r.top - t.height - 6 >= 6 ? r.top - t.height - 6 : r.bottom + 6;
  thumbEl.style.left = `${Math.round(left)}px`;
  thumbEl.style.top = `${Math.round(top)}px`;
}

function onCellOver(e) {
  const cell = e.target.closest?.('.tl-cell');
  if (cell === thumbCell) return;
  thumbCell = cell;
  clearTimeout(thumbTimer);
  const blank = cell && (cell.classList.contains('empty') || (cell.dataset.side === 'proposal' && !cell.classList.contains('has')));
  if (!cell || drag || blank || document.querySelector('#popup-root > .menu, #popup-root > .popover')) {
    thumbEl?.remove();
    thumbEl = null;
    return;
  }
  if (thumbEl) showThumb(cell); // one is showing: follow the pointer at once
  else thumbTimer = setTimeout(() => showThumb(cell), THUMB_DELAY);
}

// ---------- pointer interaction ----------

function frameAt(clientX) {
  if (!fheads.length) return 0;
  const r = fheads[0].getBoundingClientRect();
  return clamp(Math.floor((clientX - r.left) / r.width), 0, fheads.length - 1);
}

function autoScroll(e) {
  const r = scroller.getBoundingClientRect();
  const headW = lheads[ed.layer]?.offsetWidth ?? 0;
  if (e.clientX > r.right - 24) scroller.scrollLeft += 16;
  else if (e.clientX < r.left + headW + 12) scroller.scrollLeft -= 16;
}

function onPointerDown(e) {
  hideThumb();
  if (e.button !== 0 || !ed.doc) return;
  const t = e.target;
  if (t.closest('button, input, select')) return;
  const cell = t.closest('.tl-cell');
  const fh = t.closest('.tl-fhead');
  const lh = t.closest('.tl-lhead');
  const end = t.closest('.tl-tag-end');
  const tag = t.closest('.tl-tag');
  if (cell) cellDown(e, +cell.dataset.l, +cell.dataset.f, cell.dataset.side);
  else if (fh) headDown(e, +fh.dataset.f);
  else if (lh?.dataset.side === 'proposal') ed.setLayer(+lh.dataset.l, 'proposal');
  else if (lh && !t.closest('.tl-rename')) layerDown(e, +lh.dataset.l);
  else if (end) tagEndDown(e, +tag.dataset.tag, end.dataset.end);
  else if (tag) {
    if (ed.playing) A.stop();
    A.selectTag(+tag.dataset.tag);
  }
}

// Drags listen on the window (no pointer capture, so click / dblclick keep their targets).
function startDrag(e, d) {
  drag = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, moved: false, ...d };
}

// Press on frame f: select it (which anchors later Shift+clicks), or with Shift extend the
// selection from the anchor. True when a drag may start.
function pressFrame(e, f) {
  if (ed.playing) A.stop();
  ed.setFrame(f);
  ed.setFrameSel(e.shiftKey ? anchor : f, f);
  return !e.shiftKey;
}

// side 'proposal': a cell of the layer's proposal row (a drag there selects frames).
function cellDown(e, l, f, side = 'drawing') {
  ed.setLayer(l, side);
  if (!pressFrame(e, f)) return;
  const d = side === 'proposal' ? null : ed.doc.layers[l]?.cels[f] ?? null;
  startDrag(e, { kind: d ? 'expose' : 'frames', l, f, to: f, drawing: d });
}

function headDown(e, f) {
  // Remember the selection before the first press of a double-click, which edits the durations
  // of all of it when the frame is inside it. A Shift+click is never the first press of one.
  if (e.shiftKey) headPress = { f: -1, time: 0, sel: null };
  else if (headPress.f !== f || e.timeStamp - headPress.time > 600) headPress = { f, time: e.timeStamp, sel: { ...ed.frameSel } };
  else headPress.time = e.timeStamp;
  if (pressFrame(e, f)) startDrag(e, { kind: 'frames', f, to: f });
}

function layerDown(e, l) {
  ed.setLayer(l);
  startDrag(e, { kind: 'layer', l });
}

// Dragging an end of an animation bar: the bar follows frame by frame, one undo step on release.
function tagEndDown(e, i, end) {
  const t = ed.doc.tags[i];
  if (!t) return;
  if (ed.playing) A.stop();
  startDrag(e, { kind: 'tag-end', tag: i, end, from: t.from, to: t.to, moved: false, el: tagEls[i] });
  drag.el?.classList.add('resizing');
}

function onPointerMove(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
  drag.moved = true;
  if (drag.kind === 'layer') {
    layerDragMove(e);
    return;
  }
  autoScroll(e);
  const f = frameAt(e.clientX);
  if (drag.kind === 'tag-end') {
    tagEndMove(f);
    return;
  }
  if (f === drag.to) return;
  drag.to = f;
  if (drag.kind === 'frames') {
    ed.setFrame(f);
    ed.setFrameSel(drag.f, f);
  } else if (drag.kind === 'expose') {
    const [a, b] = [Math.min(drag.f, f), Math.max(drag.f, f)];
    cells[drag.l]?.forEach((el, i) => el.classList.toggle('expose', i >= a && i <= b && i !== drag.f));
    const letter = drawingLetter(ed.doc.layers[drag.l], drag.drawing);
    ed.status(a === b ? 'Drag along the row to link the drawing to more frames' : `Link drawing ${letter} in ${framesLabel(a, b)} — release to apply, Esc cancels`);
  }
}

function tagEndMove(f) {
  const t = ed.doc.tags[drag.tag];
  if (!t) return;
  const from = drag.end === 'from' ? Math.min(f, t.to) : t.from;
  const to = drag.end === 'to' ? Math.max(f, t.from) : t.to;
  if (from === drag.from && to === drag.to) return;
  drag.from = from;
  drag.to = to;
  drag.el?.style.setProperty('--from', from);
  drag.el?.style.setProperty('--len', to - from + 1);
  ed.status(`"${t.name}": ${framesLabel(from, to)} — release to apply, Esc cancels`);
}

function layerDragMove(e) {
  const L = ed.doc.layers.length;
  const rows = [];
  for (let r = 0; r < L; r++) rows.push(lheads[L - 1 - r]);
  let slot = L;
  for (let r = 0; r < L; r++) {
    const rr = rows[r].getBoundingClientRect();
    if (e.clientY < rr.top + rr.height / 2) { slot = r; break; }
  }
  drag.slot = slot;
  const ref = slot < L ? rows[slot] : pheads[0] ?? rows[L - 1]; // the bottom layer's proposal row is last
  const y = slot < L ? ref.offsetTop : ref.offsetTop + ref.offsetHeight;
  dropLine.style.top = `${y - 1}px`;
  dropLine.hidden = false;
  sheet.classList.add('dragging-layer');
}

function onPointerUp(e) {
  const d = drag;
  if (!d || e.pointerId !== d.pointerId) return;
  endDrag();
  if (!d.moved) {
    if (d.kind === 'tag-end') A.selectTag(d.tag); // a click on the end of a bar is a click on the bar
    return;
  }
  if (d.kind === 'expose' && d.to !== d.f) {
    A.expose(d.l, d.f, d.to, d.drawing);
  } else if (d.kind === 'tag-end') {
    const t = ed.doc.tags[d.tag];
    if (t && (t.from !== d.from || t.to !== d.to)) {
      const problem = A.updateTag(d.tag, { from: d.from, to: d.to });
      if (problem) ed.status(problem, 'warn');
      else ed.status(`"${ed.doc.tags[d.tag].name}" is now ${framesLabel(d.from, d.to)} (Ctrl+Z undoes)`);
    }
    render();
  } else if (d.kind === 'layer' && d.slot != null) {
    const L = ed.doc.layers.length;
    const fromDisplay = L - 1 - d.l;
    const toDisplay = d.slot > fromDisplay ? d.slot - 1 : d.slot;
    const to = L - 1 - toDisplay;
    if (to !== d.l) A.moveLayer(d.l, to);
  }
}

function endDrag() {
  if (!drag) return;
  if (drag.kind === 'expose') cells[drag.l]?.forEach((el) => el.classList.remove('expose'));
  if (drag.kind === 'tag-end') drag.el?.classList.remove('resizing');
  drag = null;
  dropLine.hidden = true;
  sheet.classList.remove('dragging-layer');
}

function cancelDrag() {
  if (!drag) return false;
  const tagDrag = drag.kind === 'tag-end';
  endDrag();
  if (tagDrag) render(); // the bar goes back where it was
  ed.status('Cancelled');
  return true;
}

function onClick(e) {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const l = +btn.closest('.tl-lhead').dataset.l;
  const act = btn.dataset.act;
  if (act === 'visible' && e.altKey) shortcuts.run('layer.solo', { layer: l });
  else if (act === 'guide') A.toggleGuide(l);
  else if (act === 'light') A.setLight(l, false);
  else if (act === 'glow') A.setGlow(l, false);
  else if (act === 'proposal-visible') A.toggleProposalProp(l, 'visible');
  else if (act === 'proposal-game') A.toggleProposalProp(l, 'inGame');
  else A.toggleLayerProp(l, act);
}

function onDblClick(e) {
  const t = e.target;
  if (t.closest('button, input, select')) return;
  const name = t.closest('.tl-lname');
  if (name) {
    startRename(+name.closest('.tl-lhead').dataset.l);
    return;
  }
  const cell = t.closest('.tl-cell');
  if (cell) {
    if (cell.dataset.side !== 'proposal') A.toggleCel(+cell.dataset.l, +cell.dataset.f);
    return;
  }
  const fh = t.closest('.tl-fhead');
  if (fh) {
    const f = +fh.dataset.f;
    const s = headPress.f === f ? headPress.sel : null;
    if (s && s.to > s.from && f >= s.from && f <= s.to) ed.setFrameSel(s.from, s.to);
    menus.editDuration(f);
    return;
  }
  const tag = t.closest('.tl-tag');
  if (tag) menus.editTag(+tag.dataset.tag);
}

function onContextMenu(e) {
  e.preventDefault();
  if (!ed.doc) return;
  endDrag();
  hideThumb();
  const t = e.target;
  const cell = t.closest('.tl-cell');
  const fh = t.closest('.tl-fhead');
  const lh = t.closest('.tl-lhead');
  const tag = t.closest('.tl-tag');
  if (ed.playing) A.stop();
  const at = { x: e.clientX, y: e.clientY };
  if (cell?.dataset.side === 'proposal') menus.proposalMenu(at, +cell.dataset.l, +cell.dataset.f);
  else if (cell) menus.cellMenu(at, +cell.dataset.l, +cell.dataset.f);
  else if (fh) menus.frameMenu(at, +fh.dataset.f);
  else if (lh?.dataset.side === 'proposal') menus.proposalMenu(at, +lh.dataset.l, ed.frame);
  else if (lh) menus.layerMenu(at, +lh.dataset.l);
  else if (tag) menus.tagMenu(at, +tag.dataset.tag);
}

// ---------- layer rename ----------

let renameTip = null; // the inline error under the name being edited

// Why layer l cannot be called name ('' when it can). Names are unique in a sprite, ignoring
// case, because they become file names when each layer is exported separately; in that mode
// two names that make the same file name ("Tree 1", "tree-1") clash too.
export function layerNameProblem(doc, l, name) {
  const n = String(name ?? '').trim();
  if (!n) return 'A layer needs a name';
  const layer = doc.layers[l];
  if (layer && n === layer.name) return '';
  const exports = (x) => x.exported && !x.reference;
  for (const [i, other] of doc.layers.entries()) {
    if (i === l) continue;
    if (other.name.trim().toLowerCase() === n.toLowerCase()) return `There is already a layer called "${other.name}"`;
  }
  if (doc.exportSettings?.mode === 'layers' && (!layer || exports(layer))) {
    const slug = slugify(n);
    const clash = doc.layers.find((other, i) => i !== l && exports(other) && slugify(other.name) === slug);
    if (clash) return `"${n}" and "${clash.name}" would export as the same file (…-${slug}.png)`;
  }
  return '';
}

// entry: the "New layer" history step when the layer was just added (its name joins that step).
function startRename(l, entry = null) {
  const head = lheads[l];
  const doc = ed.doc;
  const layer = doc?.layers[l];
  const nameEl = head?.querySelector('.tl-lname');
  if (!nameEl || !layer || focusMode) return;
  const input = h('input', { type: 'text', class: 'tl-rename', value: layer.name, maxLength: 64, 'aria-label': 'Layer name', spellcheck: false });
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  renameTip?.remove();
  const tip = h('div', { class: 'tl-rename-error', role: 'alert', hidden: true });
  renameTip = tip;
  $('#popup-root').append(tip);
  // The layer by identity: the sheet may have changed under the field.
  const index = () => (ed.doc === doc ? doc.layers.indexOf(layer) : -1);
  const validate = () => {
    const problem = index() < 0 ? '' : layerNameProblem(doc, index(), input.value);
    input.classList.toggle('invalid', !!problem);
    input.setAttribute('aria-invalid', String(!!problem));
    tip.textContent = problem;
    tip.hidden = !problem;
    if (problem) {
      const r = input.getBoundingClientRect();
      tip.style.left = `${Math.round(r.left)}px`;
      tip.style.top = `${Math.round(r.bottom + 4)}px`;
    }
    return problem;
  };
  input.addEventListener('input', validate);
  let done = false;
  // Enter with a name that cannot be used keeps editing; leaving the field (or Ctrl+S) keeps
  // the old name and says why.
  const finish = (commit) => {
    if (done) return;
    if (commit && index() >= 0 && input.isConnected) {
      const problem = validate();
      if (problem && document.activeElement === input) return;
      if (problem) {
        ed.status(`Layer not renamed: ${problem}`, 'warn');
        commit = false;
      }
    } else commit = false;
    done = true;
    tip.remove();
    if (renameTip === tip) renameTip = null;
    if (!(commit && A.renameLayer(index(), input.value, entry)) && input.isConnected) render();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('pointerdown', (e) => e.stopPropagation());
}

// ---------- guide opacity ----------

function bindOpacity(input) {
  const l = +input.dataset.l;
  let start = null;
  input.addEventListener('pointerdown', (e) => e.stopPropagation());
  input.addEventListener('input', () => {
    const layer = ed.doc.layers[l];
    if (!layer) return;
    if (start == null) start = layer.opacity;
    layer.opacity = Number(input.value);
    input.title = `Guide opacity ${Math.round((layer.opacity / 255) * 100)}% (only in the editor)`;
    ed.view?.invalidate();
  });
  input.addEventListener('change', () => {
    const from = start;
    start = null;
    input.blur();
    A.setOpacity(l, Number(input.value), from);
  });
}

// ---------- height ----------

let userHeight = false; // the user dragged the edge (remembered); otherwise fit the layers
let gripDrag = false; // the edge is being dragged right now

// The tallest the timeline grows by itself: the canvas keeps most of the workspace.
function maxAutoHeight() {
  const ws = root.closest('.workspace')?.clientHeight || window.innerHeight;
  return Math.max(MIN_H, Math.min(Math.round(window.innerHeight * 0.42), ws - Math.max(300, Math.round(ws * 0.55))));
}

// Toolbar, animation lanes and frame headers: everything above the layer rows.
function chromeHeight() {
  const bar = root.querySelector('.tl-bar')?.offsetHeight ?? 40;
  const lanes = Math.max(1, F.tagLanes(ed.doc.tags).count);
  return bar + lanes * LANE_H + 8 + FHEAD_H;
}

// The height that shows every row, proposal rows included (and the sideways scrollbar when
// there is one).
function naturalHeight() {
  return chromeHeight() + rowCount() * rowHeight() + (syncWide() ? SCROLLBAR_ROOM : 2);
}

// A few rows fewer when that lets the art fit at the next whole zoom (as view.js fit() computes
// it: whole zoom levels, FIT_PAD around the art): a room at 2x instead of 1x. Only for big
// sprites (low zoom), and never below MIN_ROWS visible layer rows.
function zoomFriendly(target, current) {
  const box = ed.view?.container;
  const doc = ed.doc;
  if (!box?.clientWidth || !doc) return target;
  const availW = box.clientWidth - 2 * FIT_PAD;
  const availH = box.clientHeight + (current - target) - 2 * FIT_PAD;
  const zoom = Math.max(1, Math.floor(Math.min(availW / doc.width, availH / doc.height)));
  const next = zoom + 1;
  if (next > ZOOM_STEP_MAX || availW < next * doc.width) return target;
  const short = next * doc.height - availH;
  if (short <= 0) return target;
  const floor = Math.max(MIN_H, chromeHeight() + Math.min(rowCount(), MIN_ROWS) * rowHeight());
  return target - short >= floor ? target - short : target;
}

// Without a remembered height, open tall enough for every layer (within maxAutoHeight), or a
// little less when the canvas then fits the art at the next zoom level.
function fitHeight() {
  if (userHeight || gripDrag || !ed.doc || focusMode) return;
  const before = root.getBoundingClientRect().height;
  const target = zoomFriendly(Math.min(Math.max(MIN_AUTO_H, naturalHeight()), maxAutoHeight()), before);
  const after = setHeight(target);
  // The canvas area changes size: a fitted view fits the art again once it has resized.
  if (Math.abs(after - before) > 1 && ed.view?.fitted) ed.view.fitPending = true;
}

function setHeight(px) {
  const v = clamp(Math.round(px), MIN_H, Math.max(MIN_H, Math.round(window.innerHeight * 0.7)));
  root.closest('.workspace')?.style.setProperty('--timeline-h', `${v}px`);
  return v;
}

function buildResizer() {
  const grip = h('div', { class: 'tl-resize', title: 'Drag to resize the timeline · double-click to fit it to the layers again', 'aria-hidden': 'true' });
  let start = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    start = { y: e.clientY, h: root.getBoundingClientRect().height, id: e.pointerId };
    gripDrag = true;
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('active');
  });
  grip.addEventListener('pointermove', (e) => {
    if (start && e.pointerId === start.id) setHeight(start.h - (e.clientY - start.y));
  });
  const end = () => {
    if (!start) return;
    start = null;
    gripDrag = false;
    grip.classList.remove('active');
    userHeight = true;
    saveJSON(STORE_KEY, Math.round(root.getBoundingClientRect().height));
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', () => {
    userHeight = false;
    saveJSON(STORE_KEY, null);
    fitHeight();
  });
  return grip;
}

// ---------- focus mode (H) ----------

// Hides the side panel and the timeline (the canvas gets the whole window) until H again.
// Nothing is remembered: a reload shows the panels.
function setFocusMode(on) {
  on = !!on;
  if (on === focusMode) return;
  focusMode = on;
  hideThumb();
  closePopup();
  if (on && root.contains(document.activeElement)) document.activeElement.blur();
  root.closest('.workspace')?.classList.toggle('focus-mode', on);
  focusChip.hidden = !on;
  if (ed.view) ed.view.fitPending = true;
  if (!on) fitHeight();
  ed.status(on ? 'Focus mode: panels and timeline hidden — H shows them again' : 'Panels and timeline are back');
}

// ---------- init ----------

export function init(editor) {
  ed = editor;
  A.init(editor, { layerAdded: (l, entry) => startRename(l, entry) });
  menus.init(editor, { onRename: startRename });
  root = $('#timeline');
  root.textContent = '';
  root.classList.add('tl-root');
  scroller = h('div', { class: 'tl-scroll' });
  sheet = h('div', { class: 'tl-sheet' });
  dropLine = h('div', { class: 'tl-drop', hidden: true });
  scroller.append(sheet);
  root.append(buildResizer(), buildToolbar(), scroller);
  focusChip = h('button', {
    type: 'button', class: 'tl-focus-chip', hidden: true,
    title: shortcuts.tooltip('view.focus', 'Show the panels and the timeline again'),
    onclick: () => setFocusMode(false),
  }, h('span', { class: 'tl-focus-icon', html: ICONS.focus }), 'Focus mode · H shows the panels');
  $('#canvas-area')?.append(focusChip);
  const saved = Number(loadJSON(STORE_KEY));
  if (saved > 0) {
    userHeight = true;
    setHeight(saved);
  }

  sheet.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', () => endDrag());
  window.addEventListener('blur', () => { endDrag(); hideThumb(); });
  sheet.addEventListener('click', onClick);
  sheet.addEventListener('dblclick', onDblClick);
  sheet.addEventListener('contextmenu', onContextMenu);
  sheet.addEventListener('pointerover', onCellOver);
  sheet.addEventListener('pointerleave', hideThumb);
  scroller.addEventListener('scroll', hideThumb, { passive: true });
  root.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('resize', () => {
    if (userHeight) setHeight(root.getBoundingClientRect().height);
    else fitHeight();
  });
  // The canvas box also changes when a note appears under it or goes away: fit again (next
  // frame, so the timeline never resizes inside the observer's own callback).
  let boxH = 0;
  let boxRaf = 0;
  if (ed.view?.container) {
    new ResizeObserver(() => {
      const hNow = ed.view.container.clientHeight;
      if (Math.abs(hNow - boxH) < 1 || boxRaf) return;
      boxH = hNow;
      boxRaf = requestAnimationFrame(() => { boxRaf = 0; fitHeight(); });
    }).observe(ed.view.container);
  }

  // Pressing the canvas does not move focus (it prevents default), so a focused field here
  // would keep the keyboard: let go of it on any press outside it.
  window.addEventListener('pointerdown', (e) => {
    const a = document.activeElement;
    if (a && a !== document.body && root.contains(a) && !a.contains(e.target)) a.blur();
  }, true);
  shortcuts.handle('anim.new', () => { menus.promptNewTag(); });
  shortcuts.handle('cancel', () => cancelDrag());
  shortcuts.handle('view.focus', () => { setFocusMode(!focusMode); });

  const onPosition = () => {
    // Keyboard steps select one frame: that frame anchors the next Shift+click.
    if (ed.frameSel.from === ed.frameSel.to) anchor = ed.frameSel.from;
    syncHighlights();
    syncToolbar();
    ensureVisible();
  };
  ed.on('doc', () => { anchor = 0; scroller.scrollTo(0, 0); render(); fitHeight(); ensureVisible(); });
  ed.on('structure', () => { render(); });
  ed.on('pixels', syncProposalMarks);
  ed.on('proposals', syncProposals);
  ed.on('frame', onPosition);
  ed.on('layer', onPosition);
  ed.on('onion', syncToolbar);
  ed.on('animation', syncHighlights);
  ed.on('playing', () => { root.classList.toggle('playing', ed.playing); syncHighlights(); syncToolbar(); });
  ed.on('selection', syncToolbar);
  if (ed.doc) render();
}
