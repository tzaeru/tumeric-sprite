// Proposal layers: machine-made pixels kept strictly apart from the hand-drawn ones. No DOM.
//
// Every layer that is not a guide may have one proposal layer (layer.proposal = {visible,
// inGame}). It is not a layer of its own: its pixels hang off the layer's drawings
// (drawing.proposal, a Drawing), so they follow each drawing through linked frames, frame copies
// and deletes and cels turned on or off, and duplicating, deleting or moving the layer carries
// them. The view blends a proposal right above its own drawing when the layer is visible, the
// proposal layer is visible and the editor's "show proposals" toggle is on (viewProposals). The
// game gets it, flattened over its drawing, only when inGame is on and the layer is exported.
//
// The editor works on one side of the current layer at a time (editor.side): 'drawing' or
// 'proposal'. On the proposal side editor.currentDrawing() is the proposal of the cel's drawing,
// and the tools' ctx.drawing() makes it on demand (ensureSideDrawing), so every tool, the
// selection, the clipboard and undo work there unchanged. The layer's padlock covers both sides.
//
// The operations below are one undo step each and return {problem} (a sentence, nothing changed)
// or what they did. writeProposal is the hook "Propose fill…" calls.

import { newProposalDrawing, layerDrawings, over, hasPixels } from './doc.js';
import { newBlankDrawing, isGuide } from './frames.js';
import { clipRect, unionRect } from './pixels.js';

export const DEFAULT_PROPOSAL = Object.freeze({ visible: true, inGame: false });

// Whether a layer may have a proposal layer: guide layers never do.
export const canHaveProposal = (layer) => !!layer && !isGuide(layer);

// ---------- what is shown ----------

// The editor's "show proposals" toggle (view state, never saved).
export const proposalsShown = (ed) => ed?.showProposals !== false;

// The view: proposals of shown proposal layers, while the toggle is on (the layer's own
// visibility is the layer filter's business).
export const viewProposals = (ed) => (l) => proposalsShown(ed) && !!l.proposal?.visible;

// The preview panel shows what the game shows of the visible layers: a proposal that is in the
// game and shown in the view.
export const previewProposals = (ed) => (l) => !!l.proposal?.inGame && viewProposals(ed)(l);

// Whether the proposal of a layer can be seen in the view (for painting on it).
export const proposalVisible = (ed, layer) => !!layer?.visible && viewProposals(ed)(layer);

// ---------- model changes (call inside history.change) ----------

// Gives a layer a proposal layer. False when it has one or cannot have one.
export function addProposalLayer(layer, props = {}) {
  if (!canHaveProposal(layer) || layer.proposal) return false;
  layer.proposal = { ...DEFAULT_PROPOSAL, ...props };
  return true;
}

// Removes a layer's proposal layer and the proposals of its drawings. False when it has none.
export function removeProposalLayer(layer) {
  if (!layer?.proposal) return false;
  layer.proposal = null;
  for (const d of layerDrawings(layer)) d.proposal = null;
  return true;
}

// The drawing an edit on `side` of a layer's frame goes into, made when missing: a blank drawing
// in an empty cel and, on the proposal side, the proposal layer and the drawing's proposal.
export function ensureSideDrawing(doc, layer, frame, side = 'drawing') {
  const d = layer.cels[frame] ?? newBlankDrawing(doc, layer, frame);
  if (side !== 'proposal') return d;
  if (!layer.proposal) layer.proposal = { ...DEFAULT_PROPOSAL };
  d.proposal ??= newProposalDrawing(doc);
  return d.proposal;
}

// ---------- pixel helpers (no history) ----------

// Blends the proposal of `drawing` over its pixels where mask (canvas-sized, optional) is set; the
// proposal stays as it is. A color mixed by a half-transparent pixel becomes the nearest one of
// palette (null: it stays mixed). -> {rect, count}: the proposal pixels that went in (rect null: none).
export function blendProposal(doc, drawing, mask = null, palette = null) {
  const src = drawing.proposal?.pixels;
  const dst = drawing.pixels;
  const W = doc.width;
  let rect = null;
  let count = 0;
  if (!src) return { rect, count };
  for (let i = 0; i < src.length; i++) {
    const s = src[i];
    const a = s >>> 24;
    if (!a || (mask && !mask[i])) continue;
    const mixed = a === 255 ? s : over(s, dst[i], a);
    dst[i] = a === 255 || !palette ? mixed : palette.snap(mixed);
    count++;
    const x = i % W;
    rect = unionRect(rect, { x, y: (i - x) / W, w: 1, h: 1 });
  }
  return { rect, count };
}

// Clears pixels of a drawing where mask (optional) is set. -> the changed rect or null.
export function clearPixels(doc, d, mask = null) {
  const W = doc.width;
  let rect = null;
  const px = d.pixels;
  for (let i = 0; i < px.length; i++) {
    if (!px[i] || (mask && !mask[i])) continue;
    px[i] = 0;
    const x = i % W;
    rect = unionRect(rect, { x, y: (i - x) / W, w: 1, h: 1 });
  }
  return rect;
}

// ---------- operations (one undo step each) ----------

function target(ed, layerIndex, frame) {
  const doc = ed?.doc;
  const layer = doc?.layers[layerIndex] ?? null;
  if (!layer) return { problem: 'There is no such layer' };
  if (!Number.isInteger(frame) || frame < 0 || frame >= doc.frames.length) return { problem: 'There is no such frame' };
  if (layer.locked) return { problem: `Layer "${layer.name}" is locked — unlock it first (the padlock covers its proposal too)` };
  if (ed.history.pending || ed.history.inGroup) return { problem: 'Finish the stroke first' };
  return { doc, layer };
}

// Floating pixels drop into their drawing before pixels change under them (as history.change does).
const settle = (ed, label) => { if (!ed.history.applying) ed.emit('before-change', label); };

// "Merge into drawing": blends the proposal of the drawing frame `frame` shows into that
// drawing's pixels and clears it there; with a mask (the selection) only those pixels move. The
// hand-drawn and machine-made pixels are mixed for good (In game keeps them apart instead).
// -> {problem} or {count, drawing, rect}.
export function mergeProposal(ed, layerIndex, frame, { mask = null, label = 'Merge proposal into drawing' } = {}) {
  const t = target(ed, layerIndex, frame);
  if (t.problem) return t;
  const { doc, layer } = t;
  const d = layer.cels[frame];
  if (!layer.proposal || !hasPixels(d?.proposal)) return { problem: `"${layer.name}" has no proposal pixels in frame ${frame + 1}` };
  settle(ed, label);
  let res = { count: 0, rect: null };
  ed.history.group(label, () => {
    ed.history.beginPixels(d);
    res = blendProposal(doc, d, mask, ed.palette);
    ed.history.endPixels(label);
    ed.history.beginPixels(d.proposal);
    clearPixels(doc, d.proposal, mask);
    ed.history.endPixels(label);
  });
  if (!res.count) return { problem: mask ? 'The selection holds no proposal pixels' : `"${layer.name}" has no proposal pixels in frame ${frame + 1}` };
  ed.emit('pixels', { drawing: d, rect: res.rect });
  ed.emit('pixels', { drawing: d.proposal, rect: res.rect });
  return { count: res.count, drawing: d, rect: res.rect };
}

// "Clear proposal in this drawing": every proposal pixel of the drawing frame `frame` shows.
// -> {problem} or {drawing, rect}.
export function clearProposal(ed, layerIndex, frame, { mask = null, label = 'Clear proposal' } = {}) {
  const t = target(ed, layerIndex, frame);
  if (t.problem) return t;
  const { doc, layer } = t;
  const p = layer.proposal ? layer.cels[frame]?.proposal : null;
  if (!hasPixels(p)) return { problem: `"${layer.name}" has no proposal pixels in frame ${frame + 1}` };
  settle(ed, label);
  let rect = null;
  ed.history.group(label, () => {
    ed.history.beginPixels(p);
    rect = clearPixels(doc, p, mask);
    ed.history.endPixels(label);
  });
  if (!rect) return { problem: 'The selection holds no proposal pixels' };
  ed.emit('pixels', { drawing: p, rect });
  return { drawing: p, rect };
}

// The hook for "Propose fill…": writes pixels (Uint32Array of rect.w * rect.h, row by row) into
// the proposal of the drawing that layer `layerIndex` shows in frame `frame`, at rect {x, y, w, h}
// (canvas pixels; what falls outside the canvas is dropped). mask (Uint8Array, same size) limits
// it to the cells that are set; every other cell is written as it is, transparent ones too. Makes
// the drawing (in an empty frame), the proposal layer and the drawing's proposal when missing.
// One undo step, labelled `label`; with reveal, a hidden proposal layer is shown (its eye) in the
// same step. -> {problem} (a locked or guide layer, a frame or layer that does not exist, a rect
// off the canvas: nothing changed) or {drawing: the proposal Drawing, rect: what changed, or null
// when the pixels were there already, revealed: whether the eye was turned on}. Throws on a
// malformed rect or buffer.
export function writeProposal(ed, layerIndex, frame, rect, pixels, { mask = null, label = 'Propose fill', reveal = false } = {}) {
  const t = target(ed, layerIndex, frame);
  if (t.problem) return t;
  const { doc, layer } = t;
  if (!canHaveProposal(layer)) return { problem: `"${layer.name}" is a guide layer — guide layers have no proposals` };
  const { x, y, w, h } = rect ?? {};
  if (![x, y, w, h].every(Number.isInteger) || w < 0 || h < 0) throw new Error('writeProposal: rect must be integers {x, y, w, h}');
  if (pixels?.length !== w * h) throw new Error(`writeProposal: expected ${w * h} pixels, got ${pixels?.length}`);
  if (mask && mask.length !== w * h) throw new Error(`writeProposal: expected a mask of ${w * h} cells, got ${mask.length}`);
  const W = doc.width;
  const area = clipRect({ x, y, w, h }, W, doc.height);
  if (!area) return { problem: 'The area lies outside the canvas' };
  settle(ed, label);
  let p = layer.proposal ? layer.cels[frame]?.proposal ?? null : null;
  let changed = null;
  const revealed = reveal && !!layer.proposal && !layer.proposal.visible;
  ed.history.group(label, () => {
    if (!p) ed.history.change(label, () => { p = ensureSideDrawing(doc, layer, frame, 'proposal'); });
    if (revealed) ed.history.change(label, () => { layer.proposal = { ...layer.proposal, visible: true }; });
    ed.history.beginPixels(p);
    for (let yy = area.y; yy < area.y + area.h; yy++) {
      for (let xx = area.x; xx < area.x + area.w; xx++) {
        const k = (yy - y) * w + (xx - x);
        if (mask && !mask[k]) continue;
        const c = pixels[k] >>> 24 ? pixels[k] >>> 0 : 0; // transparent is always 0
        const i = yy * W + xx;
        if (p.pixels[i] === c) continue;
        p.pixels[i] = c;
        changed = unionRect(changed, { x: xx, y: yy, w: 1, h: 1 });
      }
    }
    ed.history.endPixels(label);
  });
  if (changed) ed.emit('pixels', { drawing: p, rect: changed });
  return { drawing: p, rect: changed, revealed };
}
