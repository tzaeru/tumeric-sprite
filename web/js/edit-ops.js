// Edit menu operations: Replace color, Transparency and Outline. Pixel logic plus the operations themselves,
// each one undo step. No DOM: the dialogs are ui/dialog-replace.js and ui/dialog-outline.js.
// Transparency's dialog is ui/dialog-opacity.js.
//
// Replace color: every pixel of one color (whatever its opacity, which it keeps) becomes another color (or transparent) in this drawing
// (only inside the selection when there is one), in every drawing of this layer, or in every
// drawing of the sprite. A drawing shown in several frames (linked) changes once. "This drawing"
// is the side being worked on (the drawing or its proposal); the layer and the sprite include
// the proposals of their drawings.
// Guide layers are never changed and locked layers are skipped; both are named, and so are
// hidden layers, which change like any other (hiding is only a viewing aid).
//
// Outline: a 1 px ring in one color around the opaque pixels of the floating pixels, else of the
// selected pixels, else of the whole current drawing, painted only into transparent pixels.
// 4 sides is the crisp pixel-art outline (no corner pixels); 8 sides fills the corners too. The
// selection decides which pixels get an outline, not where it may go: it lies around them.
// Floating pixels get theirs inside the floating buffer (which grows by 1 px on each side), so
// the outline moves and drops with them, like a flip of floating pixels.

import { layerDrawings, layerProposals, drawingLetter, drawingUsage, formatFrameList, sideDrawing } from './doc.js';
import { solid, withAlpha, isHalf } from './pixels.js';
import { NONE, pasted } from './specials.js';
import { layerProblem } from './tools/index.js';
import * as sel from './selection.js';
import { plural } from './util.js';

export const REPLACE_SCOPES = ['drawing', 'layer', 'sprite'];
export const OUTLINE_SIDES = [4, 8];

const opaque = (p) => (p >>> 24) !== 0;

// ---------- replace color ----------

// Whether pixel p is of color `from` (a solid color, or 0: empty), at any opacity.
const isColor = (p, from) => p === from || (opaque(p) && opaque(from) && solid(p) === from);

// Pixels of color `from` in a buffer (only where mask is set, when given).
export function countColor(pixels, from, mask = null) {
  from >>>= 0;
  let n = 0;
  for (let i = 0; i < pixels.length; i++) if (isColor(pixels[i], from) && (!mask || mask[i])) n++;
  return n;
}

// Turns every `from` pixel (inside mask) into `to` with the opacity it has, in place. Returns how many changed.
function replaceInBuffer(pixels, from, to, mask = null) {
  from >>>= 0;
  to = opaque(to) ? to >>> 0 : 0; // transparent is always (0, 0, 0, 0)
  if (from === to) return 0;
  let n = 0;
  for (let i = 0; i < pixels.length; i++) {
    if (isColor(pixels[i], from) && (!mask || mask[i])) {
      pixels[i] = opaque(from) ? withAlpha(to, pixels[i] >>> 24) : to;
      n++;
    }
  }
  return n;
}

// What a replace in `scope` works on, seen from the current layer, frame and side:
// {drawings: [{layer, drawing}] (each drawing or proposal once), locked, hidden, reference:
// [Layer] (the layers in scope that are skipped, or changed while hidden), problem: '' or why
// nothing in the scope can change}.
function replaceTargets(doc, scope, layerIndex, frame, side = 'drawing') {
  const out = { drawings: [], locked: [], hidden: [], reference: [], problem: '' };
  const current = doc.layers[layerIndex] ?? null;
  if (scope !== 'sprite') {
    if (!current) out.problem = 'There is no layer';
    else if (current.reference) out.problem = `"${current.name}" is a guide layer — its colors are never replaced`;
    else if (current.locked) out.problem = `Layer "${current.name}" is locked — unlock it to replace colors`;
    else if (scope === 'drawing' && !sideDrawing(current, frame, side)) {
      out.problem = side === 'proposal' && current.cels[frame] ? 'The proposal is empty in this frame — nothing to replace' : 'The layer is empty in this frame — nothing to replace';
    }
    if (out.problem) return out;
  }
  const layers = scope === 'sprite' ? doc.layers : [current];
  for (const layer of layers) {
    if (layer.reference) { out.reference.push(layer); continue; }
    if (layer.locked) { out.locked.push(layer); continue; }
    const drawings = scope === 'drawing' ? [sideDrawing(layer, frame, side)] : [...layerDrawings(layer), ...layerProposals(layer)];
    if (!layer.visible && drawings.length) out.hidden.push(layer);
    for (const drawing of drawings) out.drawings.push({ layer, drawing });
  }
  return out;
}

// What replacing `from` would change: the targets plus {pixels, drawingsHit, masked}. The
// selection mask counts in the 'drawing' scope only.
export function replacePlan(doc, { scope, layer, frame, side = 'drawing', from, to, mask = null }) {
  const t = replaceTargets(doc, scope, layer, frame, side);
  const m = scope === 'drawing' ? mask : null;
  let pixels = 0;
  let drawingsHit = 0;
  const same = (from >>> 0) === (opaque(to) ? to >>> 0 : 0);
  if (!t.problem && !same) {
    for (const { drawing } of t.drawings) {
      const n = countColor(drawing.pixels, from, m);
      if (n) { pixels += n; drawingsHit++; }
    }
  }
  return { ...t, pixels, drawingsHit, masked: !!m, same };
}

// Replaces `from` with `to` in scope as one undo step (the selection mask limits the 'drawing'
// scope). Returns the plan with {pixels, drawingsHit} = what changed.
export function replaceColor(ed, { scope, from, to, label = 'Replace color' }) {
  sel.drop(); // floating pixels belong in their drawing first
  const plan = replacePlan(ed.doc, {
    scope, layer: ed.layer, frame: ed.frame, side: ed.side, from, to, mask: ed.selection?.mask ?? null,
  });
  if (plan.problem || !plan.pixels) return plan;
  const m = plan.masked ? ed.selection.mask : null;
  const current = ed.currentDrawing();
  // The drawing on screen goes last: undo shows the drawing changed last, so it stays put.
  const list = plan.drawings.map((t) => t.drawing).filter((d) => d !== current && countColor(d.pixels, from, m));
  if (plan.drawings.some((t) => t.drawing === current) && countColor(current.pixels, from, m)) list.push(current);
  let pixels = 0;
  ed.history.group(label, () => {
    for (const d of list) {
      ed.history.beginPixels(d);
      pixels += replaceInBuffer(d.pixels, from, to, m);
      const e = ed.history.endPixels(label);
      if (e) ed.emit('pixels', { drawing: d, rect: { x: e.x, y: e.y, w: e.w, h: e.h } });
    }
  });
  return { ...plan, pixels, drawingsHit: list.length };
}

// ---------- transparency ----------

// What a transparency edit makes of a pixel's alpha: {alpha: 1..255} sets every pixel that is not
// empty to it, {alpha: null} takes half-transparent pixels away: solid from half opaque up, else empty.
const newAlpha = (a, { alpha = null }) => alpha ?? (a >= 128 ? 255 : 0);

// Makes that edit (inside mask), in place. Returns how many pixels changed.
export function setAlphas(pixels, how, mask = null) {
  let n = 0;
  for (let i = 0; i < pixels.length; i++) {
    const p = pixels[i];
    if (!opaque(p) || (mask && !mask[i])) continue;
    const q = withAlpha(p, newAlpha(p >>> 24, how));
    if (q === p) continue;
    pixels[i] = q;
    n++;
  }
  return n;
}

// What Transparency… works on now, as outlinePlan() tells it: {target, layer, drawing, what,
// pixels (those that are not empty), half (the half-transparent ones), problem}.
export function opacityPlan(ed) {
  const t = editTarget(ed, 'change its transparency');
  if (t.problem) return { ...t, pixels: 0, half: 0 };
  let pixels = 0;
  let half = 0;
  t.buffer.forEach((p, i) => {
    if (!opaque(p) || (t.mask && !t.mask[i])) return;
    pixels++;
    if (isHalf(p)) half++;
  });
  return { ...t, pixels, half, problem: pixels ? '' : `${t.nothing} — nothing to change` };
}

// Applies it as one undo step (to floating pixels: part of their move). Returns the plan with
// {changed}: the pixels that did.
export function applyOpacity(ed, how, label = 'Transparency') {
  const plan = opacityPlan(ed);
  if (plan.problem) return { ...plan, changed: 0 };
  if (plan.target === 'floating') {
    const fl = ed.selection.floating;
    const pixels = fl.pixels.slice();
    const changed = setAlphas(pixels, how, fl.mask);
    if (changed) sel.editFloating(label, { ...fl, pixels });
    return { ...plan, changed };
  }
  const d = plan.drawing;
  ed.history.beginPixels(d);
  const changed = setAlphas(d.pixels, how, plan.mask);
  const e = ed.history.endPixels(label);
  if (e) ed.emit('pixels', { drawing: d, rect: { x: e.x, y: e.y, w: e.w, h: e.h } });
  return { ...plan, changed };
}

// ---------- outline ----------

// The outline cells around the opaque pixels of a w x h buffer: transparent cells that touch an
// opaque pixel on one of their 4 sides (or 8 with the corners). mask limits which opaque pixels
// count, never where the outline goes. Cells past the edges do not exist. -> {cells, count}.
export function outlineCells(pixels, w, h, { mask = null, sides = 4 } = {}) {
  const cells = new Uint8Array(w * h);
  const shape = (x, y) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    const i = y * w + x;
    return opaque(pixels[i]) && (!mask || !!mask[i]);
  };
  let count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (opaque(pixels[i])) continue;
      let hit = shape(x - 1, y) || shape(x + 1, y) || shape(x, y - 1) || shape(x, y + 1);
      if (!hit && sides === 8) hit = shape(x - 1, y - 1) || shape(x + 1, y - 1) || shape(x - 1, y + 1) || shape(x + 1, y + 1);
      if (hit) { cells[i] = 1; count++; }
    }
  }
  return { cells, count };
}

// Paints the outline into pixels (in place). Returns the number of pixels painted.
function paintOutline(pixels, w, h, color, opts = {}) {
  const { cells, count } = outlineCells(pixels, w, h, opts);
  for (let i = 0; i < cells.length; i++) if (cells[i]) pixels[i] = color >>> 0;
  return count;
}

// Floating pixels with an outline: the buffer grows by 1 px on each side so the outline fits,
// and the mask takes in the outline cells. -> {floating, count} (a new object).
function outlineFloating(fl, color, sides = 4) {
  const w = fl.w + 2;
  const h = fl.h + 2;
  const pixels = new Uint32Array(w * h);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < fl.h; y++) {
    for (let x = 0; x < fl.w; x++) {
      const si = y * fl.w + x;
      if (fl.mask && !fl.mask[si]) continue;
      const di = (y + 1) * w + x + 1;
      mask[di] = 1;
      pixels[di] = fl.pixels[si];
    }
  }
  const count = paintOutline(pixels, w, h, color, { sides });
  for (let i = 0; i < mask.length; i++) if (pixels[i]) mask[i] = 1;
  const specials = pasted(NONE, fl.specials, 1, 1, w, h);
  return { floating: { ...fl, x: fl.x - 1, y: fl.y - 1, w, h, pixels, mask, specials }, count };
}

// What an edit of "this" works on: the floating pixels, else the selected pixels of the current
// drawing, else all of it. {target: 'floating' | 'selection' | 'drawing', layer, drawing, buffer
// and mask (its pixels), what (for messages), nothing ("The drawing is empty"), problem}.
function editTarget(ed, verb) {
  const out = { target: null, layer: null, drawing: null, buffer: null, mask: null, what: '', nothing: '', problem: '' };
  if (!ed.doc) return { ...out, problem: 'No sprite is open' };
  const fl = ed.selection?.floating ?? null;
  const layer = fl ? fl.layer : ed.currentLayer();
  out.layer = layer;
  out.problem = layerProblem(layer, verb, fl ? fl.side ?? 'drawing' : ed.side, ed);
  if (out.problem) return out;
  if (fl) return { ...out, target: 'floating', drawing: fl.drawing, buffer: fl.pixels, mask: fl.mask, what: 'the floating pixels', nothing: 'The floating pixels are all transparent' };
  const d = ed.currentDrawing();
  if (!d) return { ...out, problem: `The ${ed.side === 'proposal' && ed.currentCel() ? 'proposal' : 'layer'} is empty in this frame` };
  const mask = ed.selection?.mask ?? null;
  return {
    ...out, drawing: d, buffer: d.pixels, mask, target: mask ? 'selection' : 'drawing',
    what: mask ? 'the selected pixels' : describeDrawing(layer, d, ed.frame),
    nothing: mask ? 'The selection has no pixels in this drawing' : 'The drawing is empty',
  };
}

// What Outline would do now: {target: 'floating' | 'selection' | 'drawing', layer, drawing,
// what (for messages: "drawing B", "the selected pixels"...), count, problem}. problem is set
// when nothing can be outlined; count 0 without a problem never happens.
export function outlinePlan(ed, { color = ed.paintColor(), sides = 4 } = {}) {
  const plan = { target: null, layer: null, drawing: null, what: '', count: 0, problem: '' };
  const doc = ed.doc;
  if (!doc) return { ...plan, problem: 'No sprite is open' };
  const fl = ed.selection?.floating ?? null;
  const layer = fl ? fl.layer : ed.currentLayer();
  plan.layer = layer;
  plan.problem = layerProblem(layer, 'add an outline', fl ? fl.side ?? 'drawing' : ed.side, ed);
  if (plan.problem) return plan;
  if (!opaque(color)) return { ...plan, problem: 'The primary color is transparent — pick the outline color first' };
  if (fl) {
    plan.target = 'floating';
    plan.drawing = fl.drawing;
    plan.what = 'the floating pixels';
    const { count } = outlineFloating(fl, color, sides);
    if (!count) plan.problem = fl.pixels.some((p, i) => opaque(p) && (!fl.mask || fl.mask[i])) ? 'No room for an outline' : 'The floating pixels are all transparent — nothing to outline';
    return { ...plan, count };
  }
  const d = ed.currentDrawing();
  const mask = ed.selection?.mask ?? null;
  plan.drawing = d;
  plan.target = mask ? 'selection' : 'drawing';
  plan.what = mask ? 'the selected pixels' : describeDrawing(layer, d, ed.frame);
  if (!d) return { ...plan, problem: `The ${ed.side === 'proposal' && ed.currentCel() ? 'proposal' : 'layer'} is empty in this frame — nothing to outline` };
  const { count } = outlineCells(d.pixels, doc.width, doc.height, { mask, sides });
  if (!count) {
    const any = d.pixels.some((p, i) => opaque(p) && (!mask || mask[i]));
    if (!any) plan.problem = mask ? 'The selection has no pixels in this drawing — nothing to outline' : 'The drawing is empty — nothing to outline';
    else plan.problem = 'No room for an outline: the pixels around are not transparent';
  }
  return { ...plan, count };
}

// "drawing B" or "drawing B (frames 2-4)" when it is held over several frames; for a proposal
// "the proposal of drawing B".
export function describeDrawing(layer, d, frame) {
  if (!d) return `nothing (frame ${frame + 1} is empty)`;
  const owner = layerDrawings(layer).find((x) => x.proposal === d && x !== d);
  const shown = owner ?? d;
  const usage = drawingUsage(layer, shown);
  const letter = drawingLetter(layer, shown);
  const what = `${owner ? 'the proposal of ' : ''}drawing ${letter}`;
  return usage.length > 1 ? `${what} (frames ${formatFrameList(usage)})` : what;
}

// Adds the outline as one undo step (for floating pixels: part of their move, like a flip).
// Returns the plan; plan.problem set = nothing changed.
export function applyOutline(ed, { color = ed.paintColor(), sides = 4 } = {}) {
  const plan = outlinePlan(ed, { color, sides });
  if (plan.problem) return plan;
  const label = 'Outline';
  if (plan.target === 'floating') {
    const { floating } = outlineFloating(ed.selection.floating, color, sides);
    sel.editFloating(label, floating);
    return plan;
  }
  const doc = ed.doc;
  const d = plan.drawing;
  ed.history.beginPixels(d);
  paintOutline(d.pixels, doc.width, doc.height, color, { mask: ed.selection?.mask ?? null, sides });
  const e = ed.history.endPixels(label);
  if (e) ed.emit('pixels', { drawing: d, rect: { x: e.x, y: e.y, w: e.w, h: e.h } });
  return plan;
}

// "Outlined drawing B: 52 pixels (4 sides)".
export const outlineDone = (plan, sides) => `Outlined ${plan.what}: ${plural(plan.count, 'pixel')} (${sides} sides)`;
