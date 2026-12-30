// The timeline's right-click menus (cell, layer, proposal row, frame, animation), its small
// popover editors (frame duration, new animation, edit animation, onion skin) and drawing
// thumbnails. Every command goes through timeline-actions.js (Propose fill… through its action);
// the sheet (timeline.js) opens these from its pointer handlers and toolbar.

import * as shortcuts from '../shortcuts.js';
import * as F from '../frames.js';
import * as A from './timeline-actions.js';
import { framesLabel } from './timeline-actions.js';
import { layerDrawings, layerProposals, drawingLetter, hasPixels, DEFAULT_DURATION } from '../doc.js';
import { canHaveProposal } from '../proposal.js';
import { fillTarget } from '../propose-fill.js';
import { bbox, unionRect } from '../pixels.js';
import { makeBuffer } from '../canvas.js';
import { clamp, intProblem, plural, thumbFit } from '../util.js';
import { $, h, segmented, numberText } from './dom.js';
import { openMenu, openPopover, closePopup, popupAnchor } from './popup.js';

export const DIRECTIONS = [
  { value: 'forward', label: 'Forward', glyph: '→' },
  { value: 'reverse', label: 'Reverse', glyph: '←' },
  { value: 'pingpong', label: 'Ping-pong', glyph: '↔' },
];
const DURATION_PRESETS = [50, 80, 100, 150, 250, 500, 1000];
const ONION_MAX = 3;

let ed;
let rename; // (layer index) -> starts renaming in the sheet

const keys = (id) => shortcuts.keysLabel(id);

// Right-clicking outside the selected frames selects the clicked frame first.
function selectForMenu(f) {
  const { from, to } = ed.frameSel;
  if (f < from || f > to) ed.setFrameSel(f);
  ed.setFrame(f);
}

// ---------- drawing thumbnails ----------

// The part of the canvas a layer draws in (all its drawings and proposals, a little margin), so
// thumbnails of a small mouth or eye layer show the mouth, not a mostly empty character. Null
// when empty.
export function layerBounds(doc, layer) {
  let r = null;
  for (const d of [...layerDrawings(layer), ...layerProposals(layer)]) r = unionRect(r, bbox(d.pixels, doc.width, doc.height));
  if (!r) return null;
  const pad = Math.max(2, Math.round(Math.max(r.w, r.h) * 0.08));
  const x = clamp(r.x - pad, 0, doc.width);
  const y = clamp(r.y - pad, 0, doc.height);
  return { x, y, w: Math.min(doc.width, r.x + r.w + pad) - x, h: Math.min(doc.height, r.y + r.h + pad) - y };
}

// A canvas showing `drawing` (the part in `area`, default the whole canvas) at most maxW x maxH
// CSS px: whole-number scaling when it fits (crisp pixels), smooth shrinking when it must.
export function drawingThumb(doc, drawing, maxW, maxH, { area = null, cls = 'tl-thumb-img' } = {}) {
  const r = area ?? { x: 0, y: 0, w: doc.width, h: doc.height };
  const { width: w, height: hh } = thumbFit(r.w, r.h, maxW, maxH);
  const dpr = window.devicePixelRatio || 1;
  const canvas = h('canvas', { class: cls, width: Math.round(w * dpr), height: Math.round(hh * dpr), style: { width: `${w}px`, height: `${hh}px` } });
  const src = makeBuffer(doc.width, doc.height);
  src.data.set(drawing.pixels);
  src.ctx.putImageData(src.image, 0, 0, r.x, r.y, r.w, r.h);
  const g = canvas.getContext('2d');
  g.imageSmoothingEnabled = w < r.w;
  g.drawImage(src.canvas, r.x, r.y, r.w, r.h, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// ---------- context menus ----------

export function cellMenu(at, l, f) {
  ed.setLayer(l);
  selectForMenu(f);
  const layer = ed.doc.layers[l];
  const { from, to } = A.frameRange();
  const cur = layer.cels[f];
  const locked = layer.locked;
  const shown = layer.cels.slice(from, to + 1);
  const items = [{ heading: `${layer.name} · ${framesLabel(from, to)}${locked ? ' · locked' : ''}` }];
  const area = layerBounds(ed.doc, layer);
  for (const d of layerDrawings(layer).slice(0, 12)) {
    const letter = drawingLetter(layer, d);
    items.push({
      label: h('span', { class: 'tl-mlabel' },
        h('span', { class: 'tl-mthumb' }, drawingThumb(ed.doc, d, 50, 26, { area })), `Show drawing ${letter}`),
      checked: shown.every((c) => c === d),
      disabled: locked,
      action: () => A.showDrawing(l, f, d),
    });
  }
  items.push(
    { label: from === to ? 'Empty in this frame' : 'Empty in these frames', keys: keys('cel.clear').split(' / ')[0], checked: shown.every((c) => !c), disabled: locked, action: () => A.emptyCel(l, f) },
    'sep',
    { label: 'In this frame on/off', keys: keys('cel.toggle'), disabled: locked, action: () => A.toggleCel(l, f) },
    { label: 'New blank drawing', disabled: locked, action: () => A.newBlankDrawing(l, f) },
    { label: 'Unlink: own copy for this frame', keys: keys('cel.unique'), disabled: locked || !cur, action: () => A.makeUnique(l, f) },
    { label: 'Same as previous frame (linked)', disabled: locked || f === 0 || layer.cels[f - 1] === cur, action: () => A.sameAsPrevious(l, f) },
  );
  if (locked) items.push('sep', { label: `Unlock "${layer.name}"`, action: () => A.setLayerProp(l, 'locked', false) });
  openMenu(at, items);
}

export function layerMenu(at, l) {
  ed.setLayer(l);
  const layer = ed.doc.layers[l];
  const merge = F.mergeDownProblem(ed.doc, l);
  // Guide layers are never offered a proposal layer; a layer that has one has its own row.
  const proposal = !layer.proposal && canHaveProposal(layer)
    ? [{ label: 'Add proposal layer', id: 'proposal.add', disabled: layer.locked, hint: layer.locked ? `Unlock "${layer.name}" first` : 'A row of its own for machine-made pixels (Propose fill…), kept apart from the hand-drawn ones and out of the game until you say so', action: () => A.addProposalLayer(l) }]
    : [];
  if (canHaveProposal(layer)) proposal.push(proposeFillItem());
  openMenu(at, [
    { heading: layer.name },
    { label: 'New layer above', keys: keys('layer.new'), action: () => A.addLayer() },
    { label: 'Duplicate layer', action: () => A.duplicateLayer(l) },
    { label: 'Rename…', hint: 'Or double-click the name', action: () => rename(l) },
    { label: 'Merge down', disabled: l === 0, hint: merge || `Merge "${layer.name}" into the layer below it`, action: () => A.mergeDown(l) },
    ...proposal,
    'sep',
    { label: 'Visible', checked: layer.visible, hint: `Hiding only helps you see (${A.visibilityNote(layer)})`, action: () => A.toggleLayerProp(l, 'visible') },
    { label: 'Show only this layer', keys: keys('layer.solo'), action: () => shortcuts.run('layer.solo', { layer: l }) },
    { label: 'Locked', checked: layer.locked, action: () => A.toggleLayerProp(l, 'locked') },
    { label: 'Guide layer (never in the game)', checked: F.isGuide(layer), hint: 'A guide is shown faded, may hold any colors and is never exported', action: () => A.toggleGuide(l) },
    // Only a project with moods makes Light layers (one a sprite already has keeps its badge).
    ...(ed.project.moods ? [{ label: 'Light layer (lit in a mood)', checked: !!layer.light, hint: 'A guide layer whose drawn pixels stay lit in a mood (Moods…): a window at night, a lamp. A room exports it as light.png', action: () => A.setLight(l, !layer.light) }] : []),
    // The same for the Glow layers of a project whose game reads strips.
    ...(ed.project.strips ? [{ label: 'Glow layer (shines in the game)', checked: !!layer.glow, hint: 'A guide layer whose pixels shine by themselves in the dark: eyes, embers, a lit window. It is written as a strip of its own, name.glow.png', action: () => A.setGlow(l, !layer.glow) }] : []),
    'sep',
    { label: 'Delete layer', danger: true, disabled: ed.doc.layers.length <= 1, action: () => A.deleteLayer(l) },
  ]);
}

// "Propose fill…" for the current layer and frame: disabled with the reason when it cannot run.
function proposeFillItem() {
  const t = fillTarget(ed);
  return {
    label: 'Propose fill…', id: 'proposal.fill', disabled: !!t.problem,
    hint: t.problem || 'Machine-made pixels for the selection, from your own sprites; you see them before anything changes',
    action: () => shortcuts.run('proposal.fill', { source: 'menu' }),
  };
}

// The proposal row of layer l (a cell in frame f, or its header: the current frame).
export function proposalMenu(at, l, f) {
  const layer = ed.doc.layers[l];
  if (!layer?.proposal) return;
  ed.setLayer(l, 'proposal');
  selectForMenu(f);
  const d = layer.cels[f];
  const letter = d ? drawingLetter(layer, d) : '';
  const has = hasPixels(d?.proposal);
  const locked = layer.locked;
  const sel = !!ed.selection?.mask;
  const none = !d ? `Nothing in frame ${f + 1}` : !has ? `Drawing ${letter} has no proposal pixels` : '';
  openMenu(at, [
    { heading: `Proposal of ${layer.name}${d ? ` · drawing ${letter}` : ''} · frame ${f + 1}${locked ? ' · locked' : ''}` },
    {
      label: 'Merge into drawing', id: 'proposal.merge', disabled: locked || !has,
      hint: none || `Mixes ${sel ? 'the selected' : 'these'} proposal pixels into the hand-drawn pixels of drawing ${letter} for good (In game keeps them apart instead)`,
      action: () => A.mergeProposal(l, f),
    },
    { label: 'Clear proposal in this drawing', id: 'proposal.clear', disabled: locked || !has, hint: none || `Every proposal pixel of drawing ${letter} (Delete clears the selected ones)`, action: () => A.clearProposal(l, f) },
    proposeFillItem(),
    'sep',
    { label: 'Visible', checked: !!layer.proposal.visible, hint: 'Only while you work: In game decides what the game gets', action: () => A.toggleProposalProp(l, 'visible') },
    {
      label: 'In game', checked: !!layer.proposal.inGame, disabled: F.isGuide(layer),
      hint: F.isGuide(layer) ? 'A guide layer is never in the game' : 'On: the export flattens the proposal over its drawings; here they stay apart',
      action: () => A.toggleProposalProp(l, 'inGame'),
    },
    'sep',
    { label: 'Delete proposal layer', id: 'proposal.delete', danger: true, disabled: locked, hint: locked ? `Unlock "${layer.name}" first` : 'Every proposal pixel of this layer goes (Ctrl+Z brings them back)', action: () => A.deleteProposalLayer(l) },
    ...(locked ? ['sep', { label: `Unlock "${layer.name}"`, action: () => A.setLayerProp(l, 'locked', false) }] : []),
  ]);
}

export function frameMenu(at, f) {
  selectForMenu(f);
  const { from, to } = A.frameRange();
  const n = ed.doc.frames.length;
  openMenu(at, [
    { heading: from === to ? `Frame ${f + 1} · ${ed.doc.frames[f].duration} ms` : `Frames ${from + 1}-${to + 1}` },
    { label: 'New frame (linked)', keys: keys('frame.new'), hint: 'Shows the same drawings: paint over them, or unlink one', action: () => A.newFrame('hold') },
    { label: 'Duplicate frame (independent copies)', keys: keys('frame.duplicate'), action: () => A.newFrame('copy') },
    { label: 'New empty frame', action: () => A.newFrame('empty') },
    'sep',
    { label: 'Duration…', hint: 'Or the Duration field in the timeline bar', action: () => editDuration(f) },
    { label: 'Move left', keys: keys('frame.move-left'), disabled: from === 0, action: () => A.moveFrames(-1) },
    { label: 'Move right', keys: keys('frame.move-right'), disabled: to >= n - 1, action: () => A.moveFrames(1) },
    'sep',
    { label: `New animation from ${framesLabel(from, to)}…`, action: () => promptNewTag('selected') },
    { label: 'New animation (new frames at the end)…', action: () => promptNewTag('new') },
    'sep',
    { label: from === to ? 'Delete frame' : `Delete ${to - from + 1} frames`, danger: true, disabled: to - from + 1 >= n, action: () => A.deleteFrames() },
  ]);
}

export function tagMenu(at, i) {
  const tag = ed.doc.tags[i];
  const sel = A.frameRange();
  const same = sel.from === tag.from && sel.to === tag.to;
  openMenu(at, [
    { heading: `${tag.name} · ${framesLabel(tag.from, tag.to)}` },
    { label: `Play "${tag.name}"`, keys: keys('anim.play'), action: () => { A.selectTag(i); A.play(); } },
    { label: 'Select its frames', action: () => A.selectTag(i) },
    { label: `Use ${framesLabel(sel.from, sel.to)} (the selection)`, disabled: same, hint: 'Select frames first, then change the animation to them — or drag the ends of its bar', action: () => A.updateTag(i, { from: sel.from, to: sel.to }) },
    { label: 'Edit…', hint: 'Or double-click the bar', action: () => editTag(i) },
    { label: 'Loop', checked: !!tag.loop, hint: 'Off: plays once and stops (in the game too)', action: () => A.updateTag(i, { loop: !tag.loop }) },
    'sep',
    { label: 'Delete animation (keeps the frames)', danger: true, action: () => A.deleteTag(i) },
  ]);
}

// ---------- popover editors ----------

const frameRect = (f) => $(`#timeline .tl-fhead[data-f="${f}"]`).getBoundingClientRect();

// A titled popover; its first field gets the focus. sub: text or an element (kept up to date by
// the caller). opts: openPopover options (onClose).
function popover(at, title, sub, content, opts = {}) {
  return openPopover(at, h('div', { class: 'tl-pop-body' },
    h('div', { class: 'tl-pop-head' }, h('span', { class: 'tl-pop-title' }, title),
      sub instanceof Node ? sub : sub ? h('span', { class: 'tl-pop-sub' }, sub) : null),
    content), { cls: 'tl-pop', label: title, ...opts });
}

const actions = (...buttons) => h('div', { class: 'tl-pop-actions' }, ...buttons);
const button = (label, onclick, cls, props = {}) => h('button', { type: 'button', class: cls, onclick, ...props }, label);
const numberInput = (value, min, max, label, cls = 'tl-num') => h('input', {
  type: 'number', class: cls, min: String(min), max: String(max), step: '1', value: String(value), 'aria-label': label,
});

// Why a typed duration cannot be used ('' when it can): whole milliseconds, 1 to MAX_DURATION.
export const durationProblem = (text) => intProblem(text, 1, F.MAX_DURATION, 'Duration');

export function editDuration(f) {
  if (!ed.doc) return;
  selectForMenu(f);
  const { from, to } = A.frameRange();
  const input = numberInput(ed.doc.frames[from].duration, 1, F.MAX_DURATION, 'Duration in milliseconds');
  const fps = h('span', { class: 'tl-pop-sub' });
  const err = h('div', { class: 'tl-pop-error', role: 'alert' });
  const applyBtn = button('Apply', () => apply(), 'primary');
  const check = () => {
    const problem = durationProblem(numberText(input));
    const v = Number(input.value);
    fps.textContent = problem ? '' : `≈ ${(1000 / v).toFixed(v >= 100 ? 1 : 0)} fps`;
    err.textContent = problem ? `${problem}.` : '';
    input.classList.toggle('invalid', !!problem);
    applyBtn.disabled = !!problem;
    return !problem;
  };
  input.addEventListener('input', check);
  check();
  const apply = () => {
    if (!check()) { input.focus(); return; }
    closePopup();
    A.setDuration(from, to, Number(input.value));
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });
  popover(frameRect(from), 'Duration', from === to ? `frame ${from + 1}` : `frames ${from + 1}-${to + 1} (all get this)`, [
    h('div', { class: 'tl-row' }, input, h('span', { class: 'muted' }, 'ms'), fps),
    err,
    h('div', { class: 'tl-presets' }, DURATION_PRESETS.map((ms) => button(String(ms), () => { input.value = String(ms); apply(); }, 'tl-preset'))),
    actions(button('Cancel', closePopup), applyBtn)]);
}

// A good start for new frames: the duration every frame shares, else the default.
function usualDuration() {
  const ds = ed.doc.frames.map((fr) => fr.duration);
  return ds.every((d) => d === ds[0]) ? ds[0] : DEFAULT_DURATION;
}

// "New animation": either from the selected frames, or as new frames after the last one (outside
// every other animation, e.g. a blink next to "idle"). mode: 'selected' | 'new' | null (the
// selected frames when several are selected, else new frames).
export function promptNewTag(mode = null) {
  if (!ed.doc) return;
  const doc = ed.doc;
  const { from, to } = A.frameRange();
  const last = doc.frames.length - 1;
  mode = mode ?? (to > from ? 'selected' : 'new');
  const name = h('input', { type: 'text', class: 'tl-name-input', value: F.uniqueTagName(doc), maxLength: 48, 'aria-label': 'Animation name' });
  const count = numberInput(2, 1, F.MAX_NEW_FRAMES, 'Number of new frames', 'tl-num tl-num-s');
  const dur = numberInput(usualDuration(), 1, F.MAX_DURATION, 'Duration of each new frame in milliseconds', 'tl-num tl-num-m');
  const err = h('div', { class: 'tl-pop-error', role: 'alert' });
  const note = h('p', { class: 'tl-pop-note' });
  const seg = segmented([
    { value: 'new', label: 'New frames at the end', title: `New frames after frame ${last + 1}, outside every other animation` },
    { value: 'selected', label: from === to ? `Frame ${from + 1}` : `Frames ${from + 1}–${to + 1}`, title: `The selected ${framesLabel(from, to)}` },
  ], mode, (v) => { mode = v; sync(); (mode === 'new' ? count : name).focus(); }, { cls: 'tl-anim-mode', label: 'Which frames' });
  const newRow = h('div', { class: 'tl-row tl-new-frames' },
    count, h('span', { class: 'muted' }, 'frames of'), dur, h('span', { class: 'muted' }, 'ms'));
  const sync = () => {
    seg.sync(mode);
    newRow.hidden = mode !== 'new';
    note.textContent = mode === 'new'
      ? `Added after frame ${last + 1}, linked to its drawings: paint over them (${keys('cel.unique')} unlinks a frame).`
      : from === to ? 'Only this frame — Shift+click frame numbers first to include more.' : `${plural(to - from + 1, 'frame')}: ${from + 1} to ${to + 1}.`;
    err.textContent = '';
  };
  const fields = () => [
    [name, () => F.tagNameProblem(ed.doc, name.value)],
    [count, () => mode === 'new' && intProblem(numberText(count), 1, F.MAX_NEW_FRAMES, 'The number of frames')],
    [dur, () => mode === 'new' && intProblem(numberText(dur), 1, F.MAX_DURATION, 'The duration')],
  ];
  const create = () => {
    let problem = '';
    for (const [input, check] of fields()) {
      const p = check();
      input.classList.toggle('invalid', !!p);
      if (p && !problem) { problem = p; input.focus(); }
    }
    problem = problem || (mode === 'new'
      ? A.newAnimation({ name: name.value, count: numberText(count), duration: numberText(dur) })
      : A.newTag(from, to, name.value));
    if (!problem) return closePopup();
    err.textContent = problem;
  };
  for (const input of [name, count, dur]) {
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); create(); } });
    input.addEventListener('input', () => { err.textContent = ''; input.classList.remove('invalid'); });
  }
  sync();
  popover(frameRect(from), 'New animation', ed.doc.exportSettings.mode === 'strip' ? 'A name for some of the frames (the strip has all of them, one after another)' : 'Each one becomes an animation in Godot (idle, walk, talk…)', [
    name, seg, newRow, note, err,
    actions(button('Cancel', closePopup), button('Create', create, 'primary'))]);
}

export function editTag(i) {
  const tag = ed.doc?.tags[i];
  if (!tag) return;
  A.selectTag(i);
  const current = () => ed.doc.tags[i];
  const n = ed.doc.frames.length;
  let deleting = false;
  const err = h('div', { class: 'tl-pop-error', role: 'alert' });
  const report = (problem) => { err.textContent = problem ?? ''; return !problem; };
  const sub = h('span', { class: 'tl-pop-sub' });
  const syncSub = () => {
    const t = current();
    if (!t) return;
    const ms = F.sequenceDuration(ed.doc, F.playSequence(ed.doc, t).frames);
    sub.textContent = `${framesLabel(t.from, t.to)} · ${ms} ms per pass`;
  };
  const changed = (problem) => { report(problem); syncSub(); };
  const input = h('input', { type: 'text', class: 'tl-name-input', value: tag.name, maxLength: 48, 'aria-label': 'Animation name' });
  const commitName = () => {
    if (current() && input.value.trim() !== current().name) report(A.updateTag(i, { name: input.value }));
  };
  // Frames: typed as frame numbers (1-based); applied when a field changes (Enter, arrows, leaving it).
  const fromIn = numberInput(tag.from + 1, 1, n, 'First frame', 'tl-num tl-num-s');
  const toIn = numberInput(tag.to + 1, 1, n, 'Last frame', 'tl-num tl-num-s');
  const commitRange = () => {
    const t = current();
    if (!t) return true;
    const f = Number(numberText(fromIn)) - 1;
    const l = Number(numberText(toIn)) - 1;
    if (f === t.from && l === t.to) return report('');
    const problem = A.updateTag(i, { from: f, to: l });
    fromIn.classList.toggle('invalid', !!problem);
    toIn.classList.toggle('invalid', !!problem);
    changed(problem);
    return !problem;
  };
  const done = () => { commitName(); if (!err.textContent && commitRange() && !err.textContent) closePopup(); };
  for (const field of [input, fromIn, toIn]) {
    field.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); done(); } });
    field.addEventListener('input', () => report(''));
  }
  input.addEventListener('change', commitName);
  fromIn.addEventListener('change', commitRange);
  toIn.addEventListener('change', commitRange);

  const dir = segmented(DIRECTIONS.map((d) => ({ value: d.value, label: `${d.glyph} ${d.label}`, title: d.label })), tag.direction, (v) => {
    changed(A.updateTag(i, { direction: v }));
    dir.sync(current()?.direction);
  }, { cls: 'tl-dir', label: 'Direction' });
  const loop = h('input', { type: 'checkbox', checked: !!tag.loop, onchange: () => changed(A.updateTag(i, { loop: loop.checked })) });
  const swatches = h('div', { class: 'tl-swatches', role: 'group', 'aria-label': 'Color' });
  const syncSwatches = () => {
    for (const b of swatches.children) b.classList.toggle('active', (current()?.color ?? '').toLowerCase() === b.dataset.color);
  };
  for (const c of F.TAG_COLORS) {
    swatches.append(h('button', {
      type: 'button', class: 'tl-swatch', dataset: { color: c }, title: c, 'aria-label': `Color ${c}`, style: { background: c },
      onclick: () => { report(A.updateTag(i, { color: c })); syncSwatches(); },
    }));
  }
  syncSwatches();
  syncSub();
  const at = $(`#timeline .tl-tag[data-tag="${i}"]`)?.getBoundingClientRect() ?? frameRect(tag.from);
  popover(at, 'Animation', sub, [
    input,
    h('div', { class: 'tl-field tl-range', title: 'Its first and last frame (or drag the ends of its bar)' },
      h('span', { class: 'tl-field-label' }, 'Frames'), fromIn, h('span', { class: 'muted' }, 'to'), toIn),
    err,
    h('div', { class: 'tl-field col' }, h('span', { class: 'tl-field-label' }, 'Direction'), dir),
    h('label', { class: 'tl-field tl-check', title: 'Off: plays once and stops (in the game too)' }, loop, h('span', {}, 'Loop')),
    h('div', { class: 'tl-field col' }, h('span', { class: 'tl-field-label' }, 'Color'), swatches),
    actions(button('Delete', () => { deleting = true; closePopup(); A.deleteTag(i); }, 'danger'), h('span', { class: 'tl-spacer' }), button('Done', done, 'primary'))],
    // Everything else here applies as it changes; a name typed but not yet confirmed counts too
    // when the popover closes by a press elsewhere. Esc puts the animation back as it was.
    {
      onClose: (reason) => {
        if (reason !== 'escape' && !deleting) {
          commitName();
          if (err.textContent) ed.status(`Animation name not changed: ${err.textContent}`, 'warn');
          else if (!commitRange()) ed.status(`Animation frames not changed: ${err.textContent}`, 'warn');
        }
        A.endTagEdit(session, reason === 'escape'); // one undo step; Esc reverts the changes
      },
    });
  const session = A.beginTagEdit(i);
}

// Onion skin settings from the Onion button's ▾ (or a right-click on it): on / off and how many
// previous (red) and next (blue) frames show. Changing a count turns onion skin on.
export function onionPopover(anchor) {
  if (popupAnchor() === anchor) {
    closePopup();
    return;
  }
  const on = h('input', { type: 'checkbox', checked: ed.onion.on, onchange: () => ed.setOnion({ on: on.checked }) });
  const stepper = (key, label) => {
    const value = h('span', { class: `tl-step-val ${key}`, 'aria-live': 'polite' });
    const set = (d) => {
      ed.setOnion({ [key]: clamp(ed.onion[key] + d, 0, ONION_MAX), on: true });
      sync();
    };
    const minus = button('−', () => set(-1), 'tl-step', { 'aria-label': `Fewer ${label}`, title: `Fewer ${label}`, dataset: { key, d: '-1' } });
    const plus = button('+', () => set(1), 'tl-step', { 'aria-label': `More ${label}`, title: `More ${label} (up to ${ONION_MAX})`, dataset: { key, d: '1' } });
    const sync = () => {
      value.textContent = String(ed.onion[key]);
      minus.disabled = ed.onion[key] <= 0;
      plus.disabled = ed.onion[key] >= ONION_MAX;
      on.checked = ed.onion.on;
    };
    sync();
    return h('div', { class: `tl-field tl-onion-row ${key}` }, h('span', { class: 'tl-field-label' }, label), minus, value, plus);
  };
  openPopover(anchor, h('div', { class: 'tl-pop-body' },
    h('label', { class: 'tl-field tl-check' }, on, h('span', {}, `Onion skin (${keys('onion.toggle')})`)),
    stepper('before', 'Previous frames (red)'),
    stepper('after', 'Next frames (blue)'),
    h('p', { class: 'tl-pop-note' }, 'Neighbouring frames shown faintly under the layer you draw on.'),
  ), { cls: 'tl-pop tl-onion-pop', label: 'Onion skin', align: 'left', focus: on });
}

export function init(editor, { onRename }) {
  ed = editor;
  rename = onRename;
}
