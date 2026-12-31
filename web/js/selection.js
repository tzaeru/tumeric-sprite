// Selection model and every action on it: select all / none / invert, lifting pixels into a
// floating selection, dragging and nudging it, flips and rotation (quarter turns and by any
// angle), dropping it back, clearing.
//
// editor.selection is replaced on every change, never mutated (null = nothing selected):
//   {mask: Uint8Array(W*H) | null, version, bounds: {x, y, w, h} | null, floating: Floating | null}
//   Floating = {x, y, w, h, pixels: Uint32Array(w*h), mask: Uint8Array(w*h) | null,
//               specials, drawing, layer, side, keepMask, pasted, turn?}
//   specials: the special values of the lifted pixels (specials.js), counted from the floating
//   rect's corner; they move, turn and drop with them. A proposal has none.
//   turn = {x, y, w, h, pixels, mask, specials, angle, method}: set once Rotate by angle has turned the
//   pixels. It keeps them as they were before (x, y: their top-left corner from the floating
//   rect's), so another angle turns those and nothing wears out however often the angle changes.
//   Flips and quarter turns turn them too; any other edit of the floating pixels forgets them.
// While pixels float, mask is null and view.js draws the floating pixels above the current layer
// (above its drawing or its proposal: the side they were lifted from).
// Lifting clears them from the drawing; dropping puts the ones that are not empty back (each with its
// own opacity, in the place of what is there: nothing is blended) and leaves the
// selection around them (keepMask) or nothing (whole-drawing moves and transforms).
// The floating pixels drop when the current cel stops showing their drawing (layer, side or frame
// change), before saving, before any paint tool presses, and on Enter. On the proposal side every
// action here works on the proposal (editor.currentDrawing()).
//
// History: a plain selection change is one entry that does not make the doc dirty. Everything
// done to one floating selection (lift, drags, nudges, flips, the drop) is one "session" entry
// that is updated in place while it is still the newest entry (history.touch() gives it a new
// identity each time), so a whole move is a single undo step and undo/redo restore floating
// selections exactly. Nothing here records history while the history is applying undo/redo.
// Structural changes (history.change emits 'before-change') drop floating pixels first, so
// they never float over a cel that changes under them (or a layer that gets locked or hidden).

import * as shortcuts from './shortcuts.js';
import { strokeActive, getTool, guarded, layerProblem } from './tools/index.js';
import { bbox, clipRect, copyRect, pasteRect, writeRect, flipH, flipV, rotate90, line, unionRect } from './pixels.js';
import * as specials from './specials.js';
import { rotatePixels, normalizeAngle, DEFAULT_METHOD } from './rotate.js';
import { diffRect } from './history.js';
import { sideDrawing } from './doc.js';
import { ensureSideDrawing } from './proposal.js';
import { plural } from './util.js';

// ---------- pure mask helpers (exported for tests) ----------
export function rectMask(w, h, r) {
  const m = new Uint8Array(w * h);
  const c = clipRect(r, w, h);
  if (c) for (let y = c.y; y < c.y + c.h; y++) m.fill(1, y * w + c.x, y * w + c.x + c.w);
  return m;
}

const isEmptyMask = (m) => !m || m.indexOf(1) < 0;

function sameMask(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const sameBox = (a, b) => a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);

// Lasso: the polygon through pts (pixel coordinates, implicitly closed). Pixels whose centre is
// inside (even-odd rule) are selected, and so is the traced path itself.
export function polygonMask(w, h, pts) {
  const m = new Uint8Array(w * h);
  const n = pts.length;
  if (!n) return m;
  let ymin = Infinity;
  let ymax = -Infinity;
  for (const [, y] of pts) {
    if (y < ymin) ymin = y;
    if (y > ymax) ymax = y;
  }
  const xs = [];
  for (let y = Math.max(0, ymin); y <= Math.min(h - 1, ymax); y++) {
    xs.length = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if ((yi > y) !== (yj > y)) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = Math.max(0, Math.ceil(xs[k] - 1e-9));
      const b = Math.min(w - 1, Math.floor(xs[k + 1] + 1e-9));
      if (b >= a) m.fill(1, y * w + a, y * w + b + 1);
    }
  }
  const plot = (x, y) => { if (x >= 0 && y >= 0 && x < w && y < h) m[y * w + x] = 1; };
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % n];
    line(x0, y0, x1, y1, plot);
  }
  return m;
}

// op: 'replace' | 'add' | 'subtract' | 'intersect'. Returns a new mask, or null when empty.
export function combineMasks(base, m, op = 'replace') {
  let out;
  if (op === 'replace' || (op === 'add' && !base)) out = m.slice();
  else if (!base) return null;
  else {
    out = base.slice();
    if (op === 'add') for (let i = 0; i < m.length; i++) { if (m[i]) out[i] = 1; }
    else if (op === 'subtract') for (let i = 0; i < m.length; i++) { if (m[i]) out[i] = 0; }
    else for (let i = 0; i < m.length; i++) { if (!m[i]) out[i] = 0; }
  }
  return isEmptyMask(out) ? null : out;
}

// Everything that is not selected (inverting nothing selects everything); null when empty.
function invertMask(m, size) {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = m && m[i] ? 0 : 1;
  return isEmptyMask(out) ? null : out;
}

// The canvas cells a floating selection covers (clipped to the canvas); null when none.
function floatingCanvasMask(fl, w, h) {
  const m = new Uint8Array(w * h);
  const c = clipRect(fl, w, h);
  if (!c) return null;
  for (let y = c.y; y < c.y + c.h; y++) {
    for (let x = c.x; x < c.x + c.w; x++) {
      if (!fl.mask || fl.mask[(y - fl.y) * fl.w + (x - fl.x)]) m[y * w + x] = 1;
    }
  }
  return isEmptyMask(m) ? null : m;
}

// Cuts the cells of mask out of a w x h buffer: {x, y, w, h, pixels, mask} cropped to r.
function cropMasked(pixels, w, h, mask, r) {
  const out = pixels ? copyRect(pixels, w, h, r) : new Uint32Array(r.w * r.h);
  const m = mask ? copyRect(mask, w, h, r) : null;
  if (m) for (let i = 0; i < out.length; i++) if (!m[i]) out[i] = 0;
  return { x: r.x, y: r.y, w: r.w, h: r.h, pixels: out, mask: m };
}

// What fl.turn remembers after a flip or quarter turn of the floating pixels: the pixels from
// before the turning get the same flip or quarter turn (a flip also turns the angle the other
// way), so the next angle still starts from them.
function turnAfter(fl, op) {
  const t = fl.turn;
  if (!t) return null;
  const values = specials.transformed(t.specials ?? specials.NONE, t.w, t.h, op === 'rotate' ? 'rotate-cw' : op);
  if (op === 'flip-h' || op === 'flip-v') {
    const f = op === 'flip-h' ? flipH : flipV;
    return {
      ...t,
      x: op === 'flip-h' ? fl.w - t.x - t.w : t.x,
      y: op === 'flip-v' ? fl.h - t.y - t.h : t.y,
      pixels: f(t.pixels, t.w, t.h), mask: t.mask ? f(t.mask, t.w, t.h) : null, specials: values,
      angle: normalizeAngle(-t.angle),
    };
  }
  return {
    ...t, x: fl.h - t.y - t.h, y: t.x, w: t.h, h: t.w,
    pixels: rotate90(t.pixels, t.w, t.h, true).pixels, mask: t.mask ? rotate90(t.mask, t.w, t.h, true).pixels : null, specials: values,
  };
}

// Flip or rotate floating pixels in place (the result keeps its centre). op: 'flip-h' |
// 'flip-v' | 'rotate'. Rotating back and forth never drifts.
export function transformFloating(fl, op) {
  const turn = turnAfter(fl, op);
  const values = specials.transformed(fl.specials ?? specials.NONE, fl.w, fl.h, op === 'rotate' ? 'rotate-cw' : op);
  if (op === 'flip-h' || op === 'flip-v') {
    const f = op === 'flip-h' ? flipH : flipV;
    return { ...fl, pixels: f(fl.pixels, fl.w, fl.h), mask: fl.mask ? f(fl.mask, fl.w, fl.h) : null, specials: values, turn };
  }
  const r = rotate90(fl.pixels, fl.w, fl.h, true);
  return {
    ...fl,
    x: fl.x + Math.trunc((fl.w - fl.h) / 2),
    y: fl.y + Math.trunc((fl.h - fl.w) / 2),
    w: r.w, h: r.h, pixels: r.pixels,
    mask: fl.mask ? rotate90(fl.mask, fl.w, fl.h, true).pixels : null,
    specials: values,
    turn,
  };
}

// Floating pixels turned to `angle` (degrees clockwise) around their centre. The angle counts
// from the pixels as they were before any turning (fl.turn), so 0 gives exactly those back.
// method: see rotate.js; cache: one object for every angle tried on the same pixels.
export function turnFloating(fl, angle, method = DEFAULT_METHOD, cache = null) {
  const t = fl.turn ?? { x: 0, y: 0, w: fl.w, h: fl.h, pixels: fl.pixels, mask: fl.mask, specials: fl.specials };
  const a = normalizeAngle(angle);
  const r = rotatePixels(t, a, method, cache);
  return {
    ...fl,
    x: fl.x + t.x + r.x, y: fl.y + t.y + r.y, w: r.w, h: r.h, pixels: r.pixels, mask: r.mask,
    specials: specials.turned(t.specials ?? specials.NONE, t.w, t.h, a, r),
    turn: a === 0 ? null : { x: -r.x, y: -r.y, w: t.w, h: t.h, pixels: t.pixels, mask: t.mask, specials: t.specials, angle: a, method },
  };
}

// Opaque floating pixels that would fall outside a w x h canvas.
function pixelsOutside(fl, w, h) {
  let n = 0;
  for (let y = 0; y < fl.h; y++) {
    const cy = fl.y + y;
    for (let x = 0; x < fl.w; x++) {
      const cx = fl.x + x;
      const i = y * fl.w + x;
      if (fl.pixels[i] && (!fl.mask || fl.mask[i]) && (cx < 0 || cy < 0 || cx >= w || cy >= h)) n++;
    }
  }
  return n;
}

// The rect around everything a drawing has, its special values included; null when it has nothing.
const contentRect = (d, w, h) => unionRect(bbox(d.pixels, w, h), specials.bounds(d.specials));

// ---------- state ----------
let ed = null;
let seq = 0;
let session = null; // see "History" above
let restoring = 0;

const size = () => ({ w: ed.doc.width, h: ed.doc.height });

function makeState(mask, floating) {
  if (!mask && !floating) return null;
  const { w, h } = size();
  return { mask: mask ?? null, floating: floating ?? null, version: ++seq, bounds: mask ? bbox(mask, w, h) : null };
}

function show(state) {
  ed.selection = state;
  ed.emit('selection');
}

// Undo/redo target: also goes back to the layer, side and frame a floating selection belongs to.
function restore(state) {
  restoring++;
  try {
    show(state);
    const fl = state?.floating;
    if (!fl) return;
    const li = ed.doc.layers.indexOf(fl.layer);
    if (li >= 0) ed.setLayer(li, fl.side);
    if (sideDrawing(fl.layer, ed.frame, fl.side) !== fl.drawing) {
      const f = fl.layer.cels.findIndex((c, i) => c && sideDrawing(fl.layer, i, fl.side) === fl.drawing);
      if (f >= 0) { ed.setFrame(f); ed.setFrameSel(f); }
    }
  } finally {
    restoring--;
  }
}

// "The layer is empty in this frame", or what the proposal side lacks.
const emptyHere = () => (ed.side === 'proposal'
  ? (ed.currentCel() ? 'The proposal is empty in this frame' : 'The layer is empty in this frame')
  : 'The layer is empty in this frame');

// A selection-only change: undoable, but the document stays as it is (not dirty).
function record(label, before, after) {
  if (before === after) return;
  ed.history.record(label, { undo: () => restore(before), redo: () => restore(after) }, { content: false });
}

const applying = () => !!(restoring || ed.history?.applying);

export const hasSelection = () => !!(ed?.selection && (ed.selection.mask || ed.selection.floating));
export const floating = () => ed?.selection?.floating ?? null;

// For select tools: show a mask while dragging (not recorded), then record the whole change.
export function showMask(mask) { show(makeState(mask, null)); }
export function restoreState(state) { show(state); }
export function recordChange(label, before) { record(label, before, ed.selection); }

// A plain selection change (drops floating pixels first). Returns true when something changed.
export function changeSelection(label, mask) {
  drop();
  const before = ed.selection;
  const after = makeState(mask, null);
  // Equal cells are another shape once a quarter turn has swapped the canvas's sides.
  if (sameMask(before?.mask ?? null, mask) && sameBox(before?.bounds, after?.bounds)) return false;
  show(after);
  record(label, before, after);
  return true;
}

// ---------- floating sessions ----------
function isLatest(entry) {
  const hist = ed.history;
  let top = null;
  for (let i = hist.groups.length - 1; i >= 0 && !top; i--) top = hist.groups[i].entries.at(-1) ?? null;
  if (!top) {
    if (hist.redoStack.length) return false;
    top = hist.undoStack.at(-1);
  }
  while (top && top !== entry && top.kind === 'group') top = top.entries.at(-1);
  return top === entry;
}

function applySession(s, dir) {
  if (s.pix) {
    writeRect(s.drawing.pixels, ed.doc.width, s.pix.rect, s.pix[dir]);
    ed.emit('pixels', { drawing: s.drawing, rect: s.pix.rect });
  }
  if (s.values) setSpecials(s.drawing, s.values[dir]);
  restore(dir === 'before' ? s.before : s.after);
}

// A drawing's special values as part of a session, which is what undo goes by.
function setSpecials(d, list) {
  if (d.specials === list) return;
  d.specials = list;
  ed.emit('specials', { drawing: d });
}

function closeSession() {
  if (!session) return;
  session.closed = true;
  session.base = session.baseValues = null;
  session = null;
}

// Same selection state for history purposes: nothing floats and the masks are equal.
const sameState = (a, b) => a === b || (!a?.floating && !b?.floating && sameMask(a?.mask ?? null, b?.mask ?? null));

function beginSession(label, drawing) {
  closeSession();
  const s = { label, drawing, base: drawing ? drawing.pixels.slice() : null, pix: null, baseValues: drawing?.specials ?? null, values: null, before: ed.selection, after: ed.selection, closed: false };
  s.entry = ed.history.record(label, { undo: () => applySession(s, 'before'), redo: () => applySession(s, 'after') });
  // A session that ends where it started (a drag back to its origin) is dropped from its group.
  s.entry.isNoop = () => !s.pix && !s.values && sameState(s.before, s.after);
  session = s;
  return s;
}

function sessionFor(label, drawing) {
  if (session && !session.closed && session.drawing === drawing && isLatest(session.entry)) return session;
  return beginSession(label, drawing);
}

// Brings the session entry up to date with the current selection (and drawing pixels).
function amend(s, pixels = false) {
  s.after = ed.selection;
  if (pixels && s.drawing && s.base) {
    const { w, h } = size();
    const r = diffRect(s.base, s.drawing.pixels, w, h);
    s.pix = r && { rect: r, before: copyRect(s.base, w, h, r), after: copyRect(s.drawing.pixels, w, h, r) };
    s.values = specials.equal(s.baseValues, s.drawing.specials) ? null : { before: s.baseValues, after: s.drawing.specials };
  }
  ed.history.touch(); // the entry now stands for another state (dirty tracking, recovery)
}

function canEdit(verb) {
  const why = layerProblem(ed.currentLayer(), verb, ed.side, ed);
  if (why) ed.status(why, 'warn');
  return !why;
}

// Lifts the selected pixels of the current cel (or the whole drawing: whole = 'content' crops to
// its pixels, 'canvas' takes the full canvas) into a floating selection; on the proposal side
// from the proposal. copy leaves the original pixels in place. Returns the session, or null
// (with a status message).
function lift(label, { whole = null, copy = false, verb = 'move pixels' } = {}) {
  if (!canEdit(verb)) return null;
  const layer = ed.currentLayer();
  const { w, h } = size();
  const d = ed.currentDrawing();
  const mask = whole ? null : ed.selection?.mask ?? null;
  let r;
  if (mask) r = ed.selection.bounds;
  else {
    const content = d && contentRect(d, w, h);
    if (!content) {
      ed.status(d ? `The ${ed.side === 'proposal' ? 'proposal' : 'drawing'} is empty — nothing to change` : `${emptyHere()} — nothing to change`);
      return null;
    }
    r = whole === 'canvas' ? { x: 0, y: 0, w, h } : content;
  }
  const fl = cropMasked(d?.pixels, w, h, mask, r);
  const s = beginSession(label, d);
  const { taken, left } = specials.split(d?.specials ?? specials.NONE, r, fl.mask);
  if (d && !copy) {
    for (let y = 0; y < r.h; y++) {
      for (let x = 0; x < r.w; x++) {
        if (!fl.mask || fl.mask[y * r.w + x]) d.pixels[(r.y + y) * w + r.x + x] = 0;
      }
    }
    ed.emit('pixels', { drawing: d, rect: r });
    if (taken.length) setSpecials(d, left);
  }
  show(makeState(null, { ...fl, specials: taken, drawing: d, layer, side: ed.side, keepMask: !!mask, pasted: false }));
  amend(s, true);
  return s;
}

// Drops the floating pixels into their drawing. Returns false when nothing was floating.
export function drop() {
  const fl = floating();
  if (!fl) return false;
  const s = sessionFor('Drop selection', fl.drawing);
  const { w, h } = size();
  if (fl.drawing) {
    const r = pasteRect(fl.drawing.pixels, w, h, fl.pixels, fl.w, fl.h, fl.x, fl.y, { mask: fl.mask });
    if (r) ed.emit('pixels', { drawing: fl.drawing, rect: r });
    setSpecials(fl.drawing, specials.pasted(fl.drawing.specials, fl.specials, fl.x, fl.y, w, h));
  }
  show(makeState(fl.keepMask ? floatingCanvasMask(fl, w, h) : null, null));
  amend(s, true);
  closeSession();
  return true;
}

// Esc: undo the paste / lift and everything done to it since (redo brings it back).
export function cancelFloating() {
  const fl = floating();
  if (!fl) return false;
  if (session && !session.closed && isLatest(session.entry) && !ed.history.inGroup && ed.history.undo()) {
    ed.status(fl.pasted ? 'Paste cancelled' : 'Move cancelled — the pixels are back where they were');
  } else {
    drop();
    ed.status('Dropped the floating pixels');
  }
  return true;
}

function setFloating(s, fl) {
  show(makeState(null, fl));
  amend(s);
}

// The floating selection's session, lifting the selection first when nothing floats yet.
function floatingSession(label, verb) {
  const fl = floating();
  if (fl) return sessionFor(label, fl.drawing);
  if (!ed.selection?.mask) return null;
  return lift(label, { verb });
}

// Floating pixels that are the whole canvas (Select all, then move).
function wholeCanvas(fl) {
  const { w, h } = size();
  return fl.w === w && fl.h === h && (!fl.mask || fl.mask.indexOf(0) < 0);
}

export function nudge(dx, dy) {
  const s = floatingSession('Move', 'move pixels');
  const fl = floating();
  if (!s || !fl) return;
  const next = { ...fl, x: fl.x + dx, y: fl.y + dy };
  setFloating(s, next);
  if (wholeCanvas(next)) {
    const { w, h } = size();
    const lost = pixelsOutside(next, w, h);
    ed.status(`Moving the whole drawing (everything is selected): offset ${next.x}, ${next.y}${lost ? ` — ${plural(lost, 'pixel')} off the canvas are cut off when it drops` : ''} · Enter drops, Esc puts it back`, lost ? 'warn' : 'info');
  } else {
    ed.status(`Moved to ${next.x}, ${next.y} — Enter drops the pixels`);
  }
}

// ---------- pointer drags (Move tool, and select tools inside floating pixels) ----------
// Returns a drag handle or null. Nothing selected: the whole drawing moves and drops on release.
// Pixels that do not float yet are lifted on the first step of the drag, so a click alone
// changes nothing and records nothing.
export function beginDrag(p, { copy = false } = {}) {
  const sel = ed.selection;
  const start = { x: p.x, y: p.y };
  if (sel?.floating) return { s: sessionFor('Move', sel.floating.drawing), start, origin: floating(), fresh: false, whole: false };
  const whole = !sel?.mask;
  if (!canEdit('move pixels')) return null;
  if (whole) {
    const d = ed.currentDrawing();
    if (!d || !contentRect(d, ed.doc.width, ed.doc.height)) {
      ed.status(d ? `The ${ed.side === 'proposal' ? 'proposal' : 'drawing'} is empty — nothing to move` : `${emptyHere()} — nothing to move`);
      return null;
    }
  }
  return { s: null, start, origin: null, fresh: true, whole, copy };
}

export function dragTo(drag, p) {
  let dx = p.x - drag.start.x;
  let dy = p.y - drag.start.y;
  if (p.shift) { if (Math.abs(dx) >= Math.abs(dy)) dy = 0; else dx = 0; }
  if (!drag.s) {
    if ((!dx && !dy) || drag.failed) return;
    drag.s = lift('Move', { whole: drag.whole ? 'content' : null, copy: drag.copy });
    drag.failed = !drag.s;
    if (!drag.s) return;
    drag.origin = floating();
  }
  const fl = floating();
  const o = drag.origin;
  if (!fl || (fl.x === o.x + dx && fl.y === o.y + dy)) return;
  setFloating(drag.s, { ...o, x: o.x + dx, y: o.y + dy });
  ed.status(`Offset ${dx}, ${dy}${p.shift ? ' (Shift: one axis)' : ''}`);
}

export function endDrag(drag) {
  if (!drag.s) {
    if (!drag.whole && !drag.failed) ed.status('Drag to move the selected pixels (or nudge them with the arrow keys)');
    return;
  }
  if (drag.whole) drop();
  else if (drag.fresh) ed.status('Floating pixels — drag or use the arrow keys to move, Enter drops them, Esc puts them back');
}

// Esc during a drag. A fresh lift is rolled back by the dispatcher (it was recorded in the stroke).
export function cancelDrag(drag) {
  if (!drag.s) return;
  if (drag.fresh) closeSession();
  else setFloating(drag.s, drag.origin);
}

export function insideFloating(x, y) {
  const fl = floating();
  if (!fl || x < fl.x || y < fl.y || x >= fl.x + fl.w || y >= fl.y + fl.h) return false;
  return !fl.mask || !!fl.mask[(y - fl.y) * fl.w + (x - fl.x)];
}

// ---------- transforms ----------
const TRANSFORMS = {
  'flip-h': { label: 'Flip horizontal', verb: 'flip' },
  'flip-v': { label: 'Flip vertical', verb: 'flip' },
  rotate: { label: 'Rotate 90°', verb: 'rotate' },
};

// Floating pixels, else the selection (lifted, stays floating), else the whole current drawing
// around the canvas centre (dropped right away; pixels pushed off the canvas are lost).
export function transform(op) {
  const { label, verb } = TRANSFORMS[op];
  if (!ed.doc || strokeActive()) return;
  const s = floatingSession(label, verb);
  if (s) {
    setFloating(s, transformFloating(floating(), op));
    ed.status(`${label} — Enter drops the pixels`);
    return;
  }
  if (!lift(label, { whole: 'canvas', verb })) return;
  const fl = transformFloating(floating(), op);
  const { w, h } = size();
  const lost = pixelsOutside(fl, w, h);
  setFloating(session, fl);
  drop();
  if (lost) ed.status(`${label}: ${plural(lost, 'pixel')} fell outside the canvas (Ctrl+Z undoes)`, 'warn');
  else ed.status(`${label}: whole drawing`);
}

// Replaces the floating pixels with fl (an edit to them, such as Edit › Outline) as part of
// their session, like a flip. The edited pixels are what a later Rotate by angle turns.
// Returns false when nothing floats.
export function editFloating(label, fl) {
  const cur = floating();
  if (!cur) return false;
  setFloating(sessionFor(label, cur.drawing), { ...fl, turn: null });
  return true;
}

// ---------- rotate by angle ----------
// What Rotate by angle would turn now: {target: 'floating' | 'selection' | 'drawing', layer,
// drawing, w, h, pixels, mask (the pixels, before any turning they already had), angle, method
// (of that turning; 0 and null without one), problem}. problem is set when nothing can be turned.
export function turnSource() {
  const out = { target: null, layer: null, drawing: null, w: 0, h: 0, pixels: null, mask: null, angle: 0, method: null, problem: '' };
  if (!ed.doc) return { ...out, problem: 'No sprite is open' };
  const fl = floating();
  const layer = fl ? fl.layer : ed.currentLayer();
  out.layer = layer;
  out.problem = layerProblem(layer, 'rotate', fl ? fl.side ?? 'drawing' : ed.side, ed);
  if (out.problem) return out;
  const { w, h } = size();
  let src;
  if (fl) {
    src = fl.turn ?? fl;
    Object.assign(out, { target: 'floating', drawing: fl.drawing, angle: fl.turn?.angle ?? 0, method: fl.turn?.method ?? null });
  } else {
    const d = ed.currentDrawing();
    const mask = ed.selection?.mask ?? null;
    Object.assign(out, { target: mask ? 'selection' : 'drawing', drawing: d });
    const r = mask ? ed.selection.bounds : d && bbox(d.pixels, w, h);
    if (!d || !r) return { ...out, problem: d ? `The ${ed.side === 'proposal' ? 'proposal' : 'drawing'} is empty — nothing to rotate` : `${emptyHere()} — nothing to rotate` };
    src = mask ? cropMasked(d.pixels, w, h, mask, r) : { ...r, pixels: copyRect(d.pixels, w, h, r), mask: null };
  }
  if (!src.pixels.some((p, i) => p && (!src.mask || src.mask[i]))) {
    return { ...out, problem: fl ? 'The floating pixels are all transparent — nothing to rotate' : 'The selection has no pixels in this drawing — nothing to rotate' };
  }
  return { ...out, w: src.w, h: src.h, pixels: src.pixels, mask: src.mask };
}

// Turns the floating pixels, else the selected ones (lifted), else the whole current drawing
// (lifted as it is, without a selection around it) to `angle`, as part of their session. They
// stay floating: they can be moved, and turned to another angle without loss. Returns
// {floating, lost: opaque pixels now off the canvas}, or null when nothing could be turned (the
// status bar says why).
export function turn(angle, method = DEFAULT_METHOD) {
  if (!ed.doc || strokeActive()) return null;
  const label = 'Rotate';
  const cur = floating();
  const s = cur ? sessionFor(label, cur.drawing) : lift(label, { whole: ed.selection?.mask ? null : 'content', verb: 'rotate' });
  if (!s) return null;
  const fl = turnFloating(floating(), angle, method);
  setFloating(s, fl);
  const { w, h } = size();
  return { floating: fl, lost: pixelsOutside(fl, w, h) };
}

// ---------- clipboard support ----------
// What Copy takes: floating pixels, the selected pixels of the current drawing, or the drawing's
// content. {x, y, w, h, pixels, mask, specials, reference} or null.
export function copySource() {
  const sel = ed.selection;
  const layer = ed.currentLayer();
  const reference = !!layer?.reference;
  const { w, h } = size();
  if (sel?.floating) {
    const fl = sel.floating;
    return { x: fl.x, y: fl.y, w: fl.w, h: fl.h, pixels: fl.pixels.slice(), mask: fl.mask ? fl.mask.slice() : null, specials: fl.specials ?? specials.NONE, reference: !!fl.layer?.reference };
  }
  const d = ed.currentDrawing();
  const values = (r, mask) => specials.split(d?.specials ?? specials.NONE, r, mask).taken;
  if (sel?.mask) {
    const cut = cropMasked(d?.pixels, w, h, sel.mask, sel.bounds);
    return { ...cut, specials: values(cut, cut.mask), reference };
  }
  const r = d && contentRect(d, w, h);
  return r ? { ...r, pixels: copyRect(d.pixels, w, h, r), mask: null, specials: values(r), reference } : null;
}

// Delete: floating pixels are discarded; selected pixels are cleared, their special values too; with nothing selected the
// whole drawing is cleared only when whole is true (Cut). Returns false when nothing applies.
export function clearSelected(label = 'Delete', { whole = false } = {}) {
  const sel = ed.selection;
  const { w, h } = size();
  if (sel?.floating) {
    closeSession();
    const after = makeState(floatingCanvasMask(sel.floating, w, h), null);
    show(after);
    // The pixels are gone for good (they were lifted out of the drawing): a document change.
    ed.history.record(label, { undo: () => restore(sel), redo: () => restore(after) });
    return true;
  }
  if (!sel?.mask && !whole) return false;
  if (!canEdit('change it')) return true;
  const d = ed.currentDrawing();
  if (!d) return true;
  ed.history.group(label, () => {
    ed.history.beginPixels(d);
    const m = sel?.mask;
    for (let i = 0; i < d.pixels.length; i++) if (!m || m[i]) d.pixels[i] = 0;
    ed.history.endPixels(label);
    ed.history.setSpecials(d, specials.split(d.specials, { x: 0, y: 0, w, h }, m).left, label);
  });
  ed.emit('pixels', { drawing: d, rect: sel?.bounds ?? { x: 0, y: 0, w, h } });
  return true;
}

// Pastes prepared pixels as a floating selection at (clip.x, clip.y) on the current layer (on
// the proposal side into its proposal). An empty cel gets a new drawing, and the proposal side a
// new proposal (part of the same undo step).
export function pasteFloating(clip, label = 'Paste') {
  if (!ed.doc || strokeActive()) return false;
  drop();
  if (!canEdit('paste')) return false;
  const layer = ed.currentLayer();
  const side = ed.side;
  ed.history.group(label, () => {
    let d = ed.currentDrawing();
    if (!d) ed.history.change(side === 'proposal' ? 'New proposal' : 'New drawing', () => { d = ensureSideDrawing(ed.doc, layer, ed.frame, side); });
    const s = beginSession(label, d);
    setFloating(s, {
      x: clip.x, y: clip.y, w: clip.w, h: clip.h, pixels: clip.pixels, mask: clip.mask ?? null,
      specials: side === 'proposal' ? specials.NONE : clip.specials ?? specials.NONE, drawing: d, layer, side, keepMask: true, pasted: true,
    });
  });
  const tool = getTool(ed.tool);
  if (tool?.group !== 'select' && shortcuts.has('tool.move')) shortcuts.run('tool.move');
  return true;
}

// ---------- actions ----------
function selectAll() {
  const { w, h } = size();
  changeSelection('Select all', rectMask(w, h, { x: 0, y: 0, w, h }));
  ed.status('Selected the whole canvas');
}

function deselect() {
  const had = hasSelection();
  drop();
  if (changeSelection('Deselect', null) || had) ed.status('Deselected');
  else ed.status('Nothing is selected');
}

function invert() {
  drop();
  const { w, h } = size();
  const mask = invertMask(ed.selection?.mask ?? null, w * h);
  changeSelection('Invert selection', mask);
  ed.status(mask ? 'Selection inverted' : 'Inverted: nothing is selected now');
}

// Drops floating pixels without being asked (the cel changed, a structural change is coming)
// and says so, so Enter is not pressed to drop them again.
function dropImplicitly(why) {
  if (!floating() || applying()) return false;
  drop();
  ed.status(`Dropped the floating pixels into their drawing (${why})`);
  return true;
}

// Floating pixels must leave when their cel (and side) is no longer the one on screen.
function checkCel() {
  const fl = floating();
  if (!fl || applying()) return;
  if (ed.currentLayer() !== fl.layer || ed.side !== (fl.side ?? 'drawing') || ed.currentDrawing() !== fl.drawing) {
    dropImplicitly('you moved to another frame or layer');
  }
}

function onStructure() {
  if (!ed.selection || applying()) return;
  const fl = floating();
  if (fl && !ed.doc.layers.includes(fl.layer)) drop();
  else checkCel();
  const m = ed.selection?.mask;
  if (m && m.length !== ed.doc.width * ed.doc.height) show(null); // canvas resized: the mask no longer fits
}

// For recovery copies: drawing d's pixels as dropping the floating pixels would leave them (a
// copy), or d.pixels itself when nothing floats over d. Changes nothing.
export function pixelsWithFloating(d) {
  const fl = floating();
  if (!fl || fl.drawing !== d) return d.pixels;
  const { w, h } = size();
  const out = d.pixels.slice();
  pasteRect(out, w, h, fl.pixels, fl.w, fl.h, fl.x, fl.y, { mask: fl.mask });
  return out;
}

// Likewise its special values.
export function specialsWithFloating(d) {
  const fl = floating();
  return fl && fl.drawing === d ? specials.pasted(d.specials, fl.specials, fl.x, fl.y, size().w, size().h) : d.specials;
}

export function init(editor) {
  ed = editor;
  const on = shortcuts.handle;
  on('select.all', guarded(selectAll));
  on('select.none', guarded(deselect));
  on('select.invert', guarded(invert));
  on('select.commit', () => {
    if (strokeActive() || !floating()) return false;
    drop();
    ed.status('Dropped the floating pixels');
    return true;
  });
  on('select.nudge', (info) => {
    if (!ed.doc || strokeActive() || !hasSelection()) return false;
    const step = info.combo?.startsWith('Shift+') ? 10 : 1;
    const key = (info.combo ?? '').replace('Shift+', '');
    const [dx, dy] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key] ?? [0, 0];
    if (dx || dy) nudge(dx * step, dy * step);
    return true;
  });
  on('cancel', () => {
    if (!ed.doc || strokeActive()) return false;
    if (floating()) return cancelFloating();
    if (ed.selection?.mask) { deselect(); return true; }
    return false;
  });
  on('edit.flip-h', guarded(() => transform('flip-h')));
  on('edit.flip-v', guarded(() => transform('flip-v')));
  on('edit.rotate', guarded(() => transform('rotate')));
  // Ctrl+R and Ctrl+Shift+R rotate here, never "reload the page" (not even while typing in a
  // field or with a dialog open).
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'r') e.preventDefault();
  });

  ed.on('doc', () => { session = null; });
  ed.on('frame', checkCel);
  ed.on('layer', checkCel);
  ed.on('structure', onStructure);
  ed.on('before-save', drop);
  ed.on('before-change', () => { if (!applying()) drop(); });
  // Painting tools drop floating pixels when chosen (the dispatcher also drops before a stroke).
  ed.on('tool', () => {
    if (floating() && !getTool(ed.tool)?.keepsFloating) drop();
  });
}
