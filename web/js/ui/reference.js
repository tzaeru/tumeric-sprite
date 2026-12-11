// Scale reference ("Compare with…" in the top bar): shows another project sprite over or under
// the canvas at the same zoom, e.g. the main character's walk cycle inside the room being drawn
// (door heights, path widths) or a whole room around a character (its size and colors there).
//
// It is only drawn by the view (view.setOverlay): never part of the document, so it is not
// saved, exported, undone or picked by the eyedropper or a sample-merged fill. Inside the canvas
// it shows behind or in front of the layers; what sticks out of the canvas shows dimmed around
// it. Each frame of the reference is composited once (cached); the view redraws only when the
// shown frame changes, so painting costs the same with or without it.
//
// The chip over the canvas names it and holds its controls: the animation (playing at the
// sprite's own frame timing) or a still frame, a drag handle that moves it (arrow keys nudge
// while the handle is focused: 1 px, Shift 10 px), behind / in front, opacity, "Fit to
// reference" (Fit shows all of it, at a whole zoom) and ×. Outside the canvas the reference can
// also be dragged directly (a grab hand there); inside the canvas the pointer stays with the
// drawing tools. Which sprite, animation, position, mode, opacity and fit are remembered per
// edited file in localStorage (reference.js STORE_KEY); reopening the file brings the reference
// back, and a reference whose file is gone is dropped quietly.
//
// editor.reference: the shown reference {path, name, w, h, anim, x, y, mode, opacity, fit,
// frame, doc} or null. Emits 'reference' when it changes.

import * as api from '../api.js';
import * as shortcuts from '../shortcuts.js';
import * as F from '../frames.js';
import * as R from '../reference.js';
import { docFromJson } from '../codec.js';
import { compositeFrame } from '../doc.js';
import { makeBuffer, makeRoom } from '../canvas.js';
import { baseName, stemOf } from '../docio.js';
import { ICONS } from '../icons.js';
import { clamp, loadJSON, saveJSON } from '../util.js';
import { openDialog, dialogOpen } from './dialog-base.js';
import { fileFilter, fileRow, folderTitle, groupByFolder, openPicked } from './file-list.js';
import { h, segmented } from './dom.js';

const REST_MS = 900; // a non-looping animation rests on its last frame this long, then restarts

let ed;
let ref = null; // the shown reference (see the top of this file) + player, cache
let loadSeq = 0; // the newest load; older ones that finish late are ignored
let raf = 0;
let last = 0;
let chip;
let els = {};
let grabbing = null; // a drag of the reference itself, outside the canvas: {id, cx, cy, x, y}
let hovering = false; // the pointer is over the reference outside the canvas: it can be grabbed
let spaceHeld = false; // Space + drag pans, wherever it starts

// ---------- frames ----------

const filter = (l) => l.visible && !l.reference; // as the preview panel shows a sprite
const proposals = (l) => !!(l.proposal?.inGame && l.proposal.visible); // ... with its proposals in the game

function frameCanvas(f) {
  const cache = ref.cache;
  let b = cache.get(f);
  if (b) {
    cache.delete(f); // most recently used last
    cache.set(f, b);
    return b.canvas;
  }
  makeRoom(cache, ref.w, ref.h);
  b = makeBuffer(ref.w, ref.h);
  compositeFrame(ref.doc, f, { out: b.data, filter, proposals });
  b.ctx.putImageData(b.image, 0, 0);
  cache.set(f, b);
  return b.canvas;
}

function showFrame(f) {
  ref.frame = f;
  updateOverlay();
}

function updateOverlay() {
  if (!ref) {
    ed.view.setOverlay(null);
    return;
  }
  ed.view.setOverlay({
    canvas: frameCanvas(ref.frame), x: ref.x, y: ref.y, w: ref.w, h: ref.h,
    opacity: ref.opacity / 100, behind: ref.mode === 'behind', fit: ref.fit,
    outline: hovering || !!grabbing || gripActive(),
  });
}

// The handle is hovered, focused (arrow keys nudge) or dragged: the view outlines the reference,
// so a mostly transparent one shows where it is.
const gripActive = () => !!els.grip && (document.activeElement === els.grip || els.grip.matches(':hover') || chip.classList.contains('dragging'));

// ---------- playback ----------

function startPlayback() {
  const a = R.resolveAnim(ref.doc, ref.anim);
  ref.anim = a.value;
  ref.player = null;
  if (a.still != null) {
    showFrame(a.still);
  } else {
    ref.player = F.Player.for(ref.doc, a.tag);
    showFrame(ref.player.frame);
  }
  if (ref.player && ref.player.frames.length > 1 && !raf) {
    last = performance.now();
    raf = requestAnimationFrame(tick);
  }
}

function tick(now) {
  raf = 0;
  const p = ref?.player;
  if (!p || p.frames.length < 2) return;
  const dt = clamp(now - last, 0, 1000);
  last = now;
  p.advance(dt);
  if (p.done) {
    p.rest = (p.rest ?? 0) + dt;
    if (p.rest > REST_MS) ref.player = F.Player.for(ref.doc, R.resolveAnim(ref.doc, ref.anim).tag);
  }
  if (ref.player.frame !== ref.frame) showFrame(ref.player.frame);
  raf = requestAnimationFrame(tick);
}

// ---------- show / hide / remember ----------

const canvasSize = () => ({ w: ed.doc.width, h: ed.doc.height });

// Shows refDoc (loaded from path) with the remembered settings in `entry` (any missing ones
// take the defaults for this canvas). With fit on and the reference sticking out of the canvas,
// the view fits it in: always when the user just picked it (picked), else only while the view
// is still at its fit zoom (a file reopening).
function show(path, refDoc, entry = null, picked = false) {
  const size = { w: refDoc.width, h: refDoc.height };
  const def = R.defaultPlacement(canvasSize(), size);
  const pos = R.clampPlacement(entry ?? def, canvasSize(), size);
  ref = {
    path, name: stemOf(path), doc: refDoc, w: size.w, h: size.h,
    anim: entry?.anim ?? R.defaultAnim(refDoc), x: pos.x, y: pos.y,
    mode: entry?.mode ?? def.mode, opacity: entry?.opacity ?? R.OPACITY_MAX, fit: entry?.fit ?? def.fit,
    frame: 0, player: null, cache: new Map(),
  };
  ed.reference = ref;
  startPlayback();
  renderChip();
  remember();
  if (ref.fit && R.sticksOut(ref, canvasSize()) && (picked || ed.view.fitted)) ed.view.fit();
  ed.emit('reference', ref);
}

// Takes the reference off the canvas; forget = also for the next time this file opens. A view
// fitted around the reference fits the canvas again.
function hide(forget = false) {
  if (forget && ed.doc?.path) saveJSON(R.STORE_KEY, R.forgetEntry(loadJSON(R.STORE_KEY, {}), ed.doc.path));
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  const had = !!ref;
  const refit = !!ed.view.overlay?.fit && ed.view.fitted;
  dropGrab();
  ref = null;
  setHover(false);
  ed.reference = null;
  ed.view.setOverlay(null);
  if (refit) ed.view.fit();
  if (chip) chip.hidden = true;
  if (had) ed.emit('reference', null);
}

function remember() {
  if (!ref || !ed.doc?.path) return;
  const entry = { path: ref.path, anim: ref.anim, x: ref.x, y: ref.y, mode: ref.mode, opacity: ref.opacity, fit: ref.fit };
  saveJSON(R.STORE_KEY, R.rememberEntry(loadJSON(R.STORE_KEY, {}), ed.doc.path, entry));
}

async function loadSprite(path) {
  const res = await api.openFile(path);
  return docFromJson(res.doc);
}

// A file just opened in the editor: bring back its reference, if it had one.
function restore(doc) {
  const seq = ++loadSeq;
  hide();
  const entry = R.entryFor(loadJSON(R.STORE_KEY, {}), doc?.path);
  if (!entry) return;
  loadSprite(entry.path).then((refDoc) => {
    if (seq === loadSeq && ed.doc === doc) show(entry.path, refDoc, entry);
  }, (e) => {
    if (seq !== loadSeq || ed.doc !== doc) return;
    if (e.status === 404 || e.status === 400) {
      saveJSON(R.STORE_KEY, R.forgetEntry(loadJSON(R.STORE_KEY, {}), doc.path)); // gone: drop it quietly
    } else {
      ed.status(`Could not show the reference sprite ${entry.path}: ${e.message}`, 'warn');
    }
  });
}

// ---------- changes from the chip ----------

// Returns true when the reference moved.
function moveTo(x, y, save = true) {
  if (!ref) return false;
  const p = R.clampPlacement({ x, y }, canvasSize(), ref);
  const moved = p.x !== ref.x || p.y !== ref.y;
  if (moved) {
    ref.x = p.x;
    ref.y = p.y;
    updateOverlay();
    syncChip();
  }
  if (save) remember();
  return moved;
}

const dragFrom = (e) => ({ id: e.pointerId, cx: e.clientX, cy: e.clientY, x: ref.x, y: ref.y });
function dragTo(drag, e) {
  const [dx, dy] = R.dragDelta(e.clientX - drag.cx, e.clientY - drag.cy, ed.view.scale, ed.view.dpr);
  moveTo(drag.x + dx, drag.y + dy, false);
}

function changed(save = true) {
  updateOverlay();
  syncChip();
  if (save) remember();
}

function setMode(mode) {
  if (!ref || ref.mode === mode) return;
  ref.mode = mode;
  changed();
}

function setOpacity(v, save = true) {
  if (!ref) return;
  ref.opacity = clamp(Math.round(v), R.OPACITY_MIN, R.OPACITY_MAX);
  changed(save);
}

function setAnim(value) {
  if (!ref) return;
  ref.anim = value;
  startPlayback();
  syncChip();
  remember();
}

// "Fit to reference": Fit shows the canvas and all of the reference (on) or only the canvas;
// the view fits right away so the change shows.
function setFit(on) {
  if (!ref) return;
  ref.fit = !!on;
  changed();
  ed.view.fit();
  const keys = shortcuts.keysLabel('view.fit');
  ed.status(`${ref.fit ? `Fit shows all of ${ref.name} around the canvas` : 'Fit shows only the canvas'} (${ed.view.zoom}×)${keys ? ` · ${keys} fits again` : ''}`);
}

// ---------- grabbing the reference outside the canvas ----------

// Whether a pointer event on the view canvas grabs the reference: a plain left press (or hover)
// over the reference where it sticks out of the canvas. Modifiers and Space (pan) leave the
// pointer to the tools.
function grabs(e) {
  if (!ref || !ed.doc || e.target !== ed.view.canvas) return false;
  if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || spaceHeld) return false;
  return R.grabsReference(ed.view.toPixel(e.clientX, e.clientY), ref, canvasSize());
}

function setHover(on) {
  if (hovering === on) return;
  hovering = on;
  if (!grabbing) ed.view.setCursorOverride(on ? 'grab' : null);
  if (ref) updateOverlay();
}

// Ends a grab without moving anything; returns it.
function dropGrab() {
  const g = grabbing;
  if (!g) return null;
  grabbing = null;
  try { ed.view.canvas.releasePointerCapture(g.id); } catch { /* already released */ }
  chip?.classList.remove('dragging');
  ed.view.setCursorOverride(hovering ? 'grab' : null);
  return g;
}

// Ends a grab: commit keeps the new place, else the reference goes back where it was.
function endGrab(commit = true) {
  const g = dropGrab();
  if (!g || !ref) return;
  if (!commit) moveTo(g.x, g.y, false);
  updateOverlay();
  remember();
  if (commit) {
    els.grip.focus({ preventScroll: true }); // the arrow keys nudge it now, as after using the handle
    ed.status(`Reference at ${ref.x}, ${ref.y} · arrow keys nudge it 1 px (Shift: 10 px) · drag it outside the canvas to move it again`);
  }
}

// Capture-phase listeners on the view box: they see a press on the canvas before the drawing
// tools (which listen on the canvas itself) and keep it from them when it grabs the reference.
function bindGrab() {
  const box = ed.view.container;
  const canvas = ed.view.canvas;
  box.addEventListener('pointerdown', (e) => {
    if (grabbing || e.button !== 0 || !grabs(e)) return;
    e.preventDefault();
    e.stopPropagation();
    canvas.setPointerCapture(e.pointerId);
    grabbing = dragFrom(e);
    chip.classList.add('dragging');
    ed.view.setCursorOverride('grabbing');
    updateOverlay();
  }, true);
  box.addEventListener('pointermove', (e) => {
    if (grabbing) {
      if (e.pointerId !== grabbing.id) return;
      e.stopPropagation();
      dragTo(grabbing, e);
      return;
    }
    setHover(!e.buttons && grabs(e));
  }, true);
  const up = (e) => {
    if (!grabbing || e.pointerId !== grabbing.id) return;
    e.stopPropagation();
    setHover(grabs(e));
    endGrab(e.type === 'pointerup');
  };
  box.addEventListener('pointerup', up, true);
  box.addEventListener('pointercancel', up, true);
  canvas.addEventListener('pointerleave', () => { if (!grabbing) setHover(false); });
  canvas.addEventListener('lostpointercapture', (e) => {
    if (grabbing && e.pointerId === grabbing.id) endGrab(true);
  });
  // Space pans and modifiers belong to the tools: no grab hand while they are held.
  const keys = (e) => {
    if (e.key === ' ' && (e.type === 'keyup' || !shortcuts.isTyping(e.target))) spaceHeld = e.type === 'keydown';
    if ([' ', 'Shift', 'Control', 'Alt', 'Meta'].includes(e.key) && e.type === 'keydown') setHover(false);
  };
  window.addEventListener('keydown', keys);
  window.addEventListener('keyup', keys);
  window.addEventListener('blur', () => { spaceHeld = false; });
  // Esc while dragging puts it back where it was.
  shortcuts.handle('cancel', () => {
    if (!grabbing) return false;
    endGrab(false);
    ed.status('Reference move cancelled');
    return true;
  });
}

// ---------- the chip ----------

function buildChip() {
  const name = h('button', {
    type: 'button', class: 'ref-name ghost', title: 'Compare with another sprite instead…',
    onclick: () => openPicker(),
  });
  const anim = h('select', { class: 'ref-anim', title: 'Animation of the reference (plays at its own timing) or a still frame', 'aria-label': 'Reference animation' });
  anim.addEventListener('change', () => {
    setAnim(anim.value);
    anim.blur();
  });
  const pos = h('span', { class: 'ref-pos' });
  const grip = h('div', {
    class: 'ref-grip', tabindex: '0', 'aria-label': 'Move the reference',
    title: 'Drag to move the reference (outside the canvas you can also drag the reference itself)\nArrow keys nudge it 1 px (Shift: 10 px) while this is focused',
    html: ICONS.move,
  }, pos);
  const mode = segmented([
    { value: 'behind', label: 'Behind', title: 'Behind the layers: shows through transparent pixels (a room behind a character)' },
    { value: 'front', label: 'In front', title: 'In front of the layers (a character in a room)' },
  ], 'front', setMode, { cls: 'ref-mode', label: 'Reference behind or in front' });
  const opacity = h('input', { type: 'range', min: R.OPACITY_MIN, max: R.OPACITY_MAX, step: 5, 'aria-label': 'Reference opacity' });
  const opacityOut = h('span', { class: 'ref-opacity-value' });
  opacity.addEventListener('input', () => setOpacity(Number(opacity.value), false));
  opacity.addEventListener('change', () => {
    setOpacity(Number(opacity.value));
    opacity.blur();
  });
  const fitBox = h('input', { type: 'checkbox', 'aria-label': 'Fit to reference' });
  fitBox.addEventListener('change', () => {
    setFit(fitBox.checked);
    fitBox.blur();
  });
  const fit = h('label', {
    class: 'chip ref-fit',
    title: `On: Fit (${shortcuts.keysLabel('view.fit') || 'the Fit button'}) shows all of the reference around the canvas, at a whole zoom — a character in the whole room\nOff: Fit shows only the canvas`,
  }, fitBox, h('span', {}, 'Fit to reference'));
  const close = h('button', {
    type: 'button', class: 'icon-btn ghost ref-close', html: ICONS.close,
    title: 'Hide the reference (this file stops showing it)', 'aria-label': 'Hide the reference',
    onclick: () => hide(true),
  });
  chip = h('div', { class: 'ref-chip', role: 'toolbar', 'aria-label': 'Reference sprite', hidden: true },
    h('span', { class: 'ref-icon', html: ICONS.refSprite, 'aria-hidden': 'true' }),
    h('span', { class: 'ref-label caps', title: 'Another sprite shown as a guide (the reference): never saved or exported' }, 'Comparing with'),
    name, anim, grip, mode,
    h('label', { class: 'ref-opacity', title: 'Opacity of the reference' }, opacity, opacityOut),
    fit, close);
  els = { name, anim, pos, grip, mode, opacity, opacityOut, fit, fitBox };
  ed.view.container.append(chip);

  // Dragging the handle moves the reference by whole art pixels at the current zoom.
  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    if (!ref || e.button !== 0) return;
    e.preventDefault();
    grip.focus({ preventScroll: true });
    grip.setPointerCapture(e.pointerId);
    drag = dragFrom(e);
    chip.classList.add('dragging');
  });
  grip.addEventListener('pointermove', (e) => {
    if (drag && e.pointerId === drag.id) dragTo(drag, e);
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    chip.classList.remove('dragging');
    remember();
  };
  grip.addEventListener('pointerup', endDrag);
  grip.addEventListener('pointercancel', endDrag);
  grip.addEventListener('keydown', (e) => {
    const d = R.nudgeDelta(e.key, e.shiftKey);
    if (d && !e.ctrlKey && !e.altKey && !e.metaKey && ref) {
      e.preventDefault();
      e.stopPropagation(); // not the frame / layer / selection keys
      moveTo(ref.x + d[0], ref.y + d[1]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      grip.blur();
    }
  });
  for (const type of ['pointerenter', 'pointerleave', 'focus', 'blur']) {
    grip.addEventListener(type, () => { if (ref) queueMicrotask(updateOverlay); });
  }
  // The handle keeps the arrow keys only until the user works elsewhere.
  window.addEventListener('pointerdown', (e) => {
    if (document.activeElement === grip && !chip.contains(e.target)) grip.blur();
  }, true);
}

function renderChip() {
  if (!ref) return;
  els.name.textContent = ref.name;
  els.name.title = `${ref.path} · ${ref.w}×${ref.h}\nClick to compare with another sprite instead`;
  els.anim.textContent = '';
  const choices = R.animChoices(ref.doc);
  const anims = choices.filter((c) => c.group === 'anim');
  const stills = choices.filter((c) => c.group === 'still');
  if (anims.length) els.anim.append(h('optgroup', { label: 'Animation' }, anims.map((c) => h('option', { value: c.value }, c.label))));
  els.anim.append(h('optgroup', { label: 'Still frame' }, stills.map((c) => h('option', { value: c.value }, c.label))));
  chip.hidden = false;
  syncChip();
}

function syncChip() {
  if (!ref) return;
  els.anim.value = ref.anim;
  els.pos.textContent = `${ref.x}, ${ref.y}`;
  els.grip.setAttribute('aria-description', `Top-left corner at x ${ref.x}, y ${ref.y}`);
  els.mode.sync(ref.mode);
  els.opacity.value = String(ref.opacity);
  els.opacityOut.textContent = `${ref.opacity}%`;
  els.fitBox.checked = ref.fit;
  els.fit.classList.toggle('on', ref.fit);
}

// ---------- the picker ----------

function openPicker() {
  if (!ed.doc || dialogOpen()) return null;
  const doc = ed.doc;
  let ctrl = null;
  const { filter, list, thumbs, load } = fileFilter({
    cls: 'rf-list',
    none: 'There is no other sprite in this project yet.',
    fill: (shown) => {
      for (const g of groupByFolder(shown)) {
        list.append(h('div', { class: 'of-group caps' }, folderTitle(g.folder)));
        for (const f of g.files) list.append(row(f));
      }
    },
  });

  const pick = (f) => openPicked(ctrl, list, f.path, async () => {
    const refDoc = await loadSprite(f.path);
    if (ctrl.closed || ed.doc !== doc) return;
    // The same sprite again keeps its place; another one starts where it fits best.
    const keep = ref && ref.path === f.path ? { x: ref.x, y: ref.y, mode: ref.mode, opacity: ref.opacity, anim: ref.anim, fit: ref.fit } : null;
    loadSeq++; // a restore still loading must not replace this choice
    hide();
    show(f.path, refDoc, keep, true);
    ed.status(`Comparing with ${baseName(f.path)} (${refDoc.width}×${refDoc.height}) · only a guide, never saved or exported`);
    ctrl.close(f.path);
  });

  const row = (f) => {
    const current = ref?.path === f.path;
    return fileRow(f, pick, {
      thumb: thumbs.box(f, 'rf-thumb', 44, 28),
      cls: `rf-row${current ? ' current' : ''}`,
      badge: current ? { text: 'shown now', cls: 'rf-shown' } : f.kind === 'aseprite' ? 'Aseprite' : null,
    });
  };

  ctrl = openDialog({
    title: 'Compare with another sprite',
    cls: 'dlg-open dlg-reference',
    width: 600,
    body: [
      h('p', { class: 'rf-intro' },
        'Shows another sprite over or under this one at the same zoom, to judge sizes: the character inside a room, or the whole room around a character (dimmed outside the canvas). ',
        h('span', { class: 'muted' }, 'It is only a guide — never saved, exported or picked by the eyedropper.')),
      h('div', { class: 'of-top' }, filter),
      list,
      h('p', { class: 'of-note muted' }, 'Choose its animation and move it with the bar that appears over the canvas, or drag it where it sticks out of the canvas.'),
    ],
    focus: filter,
    buttons: [
      ref ? { label: 'Hide the reference', value: 'hide', left: true, onClick: () => { hide(true); return true; } } : null,
      { label: 'Cancel', value: null },
    ].filter(Boolean),
    onClose: () => thumbs.close(),
  });

  load(ctrl, (all) => R.pickerFiles(all, [doc.path, doc.importedFrom]));
  return ctrl;
}

// ---------- init ----------

export function init(editor) {
  ed = editor;
  ed.reference = null;
  buildChip();
  bindGrab();
  shortcuts.handle('view.reference', () => {
    openPicker();
    return true;
  });
  ed.on('doc', restore);
  ed.on('structure', () => {
    if (ref && moveTo(ref.x, ref.y, false)) remember(); // the canvas may have changed size
  });
  // A sprite saved for the first time (or under a new name) keeps its reference.
  ed.on('saved', remember);
  if (ed.doc) restore(ed.doc);
}
