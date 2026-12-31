// Document model and pure helpers. No DOM.
// Doc.layers[0] is the bottom layer. A cel is a Drawing or null; the same Drawing object in
// several cels of a layer is a linked drawing. Drawings are full-canvas Uint32Arrays.
//
// Proposal layers (see proposal.js): a layer with layer.proposal = {visible, inGame} has a
// proposal layer, and each of its drawings may carry drawing.proposal, another Drawing holding
// machine-made pixels proposed for it. Hanging off the drawing, a proposal follows it through
// linked frames, frame copies and deletes and cels turned on or off; copying a drawing copies it.
// The view blends a proposal right above its own drawing; the game gets it only with inGame.
//
// Transparency: a pixel is a palette color with any alpha (0: empty). Painting replaces a pixel, alpha
// and all, so a drawing holds palette colors only; what lies under it shows when layers are blended.
// Special values (specials.js) hang off the drawing too, as drawing.specials.

import { newMode, project } from './project.js';
import { recolored } from './pixels.js';
import { NONE } from './specials.js';

export const DEFAULT_DURATION = 100;
export const TAG_DIRECTIONS = ['forward', 'reverse', 'pingpong'];
export const PROPOSAL_ID = -1; // the id of every proposal Drawing (ids only tell drawings apart in tests)

export class Drawing {
  constructor(id, pixels) {
    this.id = id;
    this.pixels = pixels;
    this.proposal = null; // Drawing of proposed (machine-made) pixels for this one, or null
    this.specials = NONE; // special values of its pixels: [[x, y, key, value]], replaced, never changed in place
  }
}

// {visible, inGame} of a proposal layer from props (null: no proposal layer).
export const proposalProps = (p) => (p ? { visible: p.visible ?? true, inGame: p.inGame ?? false } : null);

export class Layer {
  constructor(props = {}) {
    this.name = props.name ?? 'Layer';
    this.visible = props.visible ?? true;
    this.locked = props.locked ?? false;
    this.exported = props.exported ?? true;
    this.reference = props.reference ?? false;
    this.light = props.light ?? false; // the Light layer (a guide, at most one): where a mood keeps the colors
    this.glow = props.glow ?? false; // a Glow layer (a guide): a strip's export writes what shines by itself from these
    this.front = props.front ?? false; // room export: drawn in front of the characters
    this.opacity = props.opacity ?? 255;
    this.proposal = proposalProps(props.proposal); // the proposal layer: {visible, inGame} or null
    this.cels = props.cels ?? [];
    this.nextDrawingId = props.nextDrawingId ?? 0;
  }
}

export class Doc {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.palettePath = project.palette;
    this.frames = [];
    this.layers = [];
    this.tags = [];
    this.exportSettings = defaultExportSettings();
    this.variants = []; // color variants [{name, map}] (variants.js)
    this.path = null;
    this.importedFrom = null;
  }

  contains(x, y) {
    return x >= 0 && y >= 0 && x < this.width && y < this.height;
  }
}

export function defaultExportSettings(name = 'untitled') {
  return { mode: newMode(), name, dir: project.export_dir, scene: false, auto: true };
}

export function createDoc(width, height, opts = {}) {
  const doc = new Doc(width, height);
  const frames = opts.frames ?? 1;
  for (let i = 0; i < frames; i++) doc.frames.push({ duration: opts.duration ?? DEFAULT_DURATION });
  if (opts.palettePath) doc.palettePath = opts.palettePath;
  if (opts.exportSettings) doc.exportSettings = { ...doc.exportSettings, ...opts.exportSettings };
  doc.path = opts.path ?? null;
  const layers = opts.layers ?? 1;
  for (let i = 0; i < layers; i++) addLayer(doc, { name: `Layer ${i + 1}` });
  return doc;
}

// ---------- layers ----------
export function createLayer(doc, props = {}) {
  return new Layer({ ...props, cels: props.cels ?? new Array(doc.frames.length).fill(null) });
}

// Inserts a layer at index (default: on top) and returns it.
export function addLayer(doc, props = {}, index = doc.layers.length) {
  const layer = props instanceof Layer ? props : createLayer(doc, props);
  doc.layers.splice(index, 0, layer);
  return layer;
}

// base, or "base 2", "base 3"... : unique ignoring case (layer names become file names when
// each layer is exported on its own, and file systems may ignore case).
export function uniqueLayerName(doc, base = 'Layer') {
  const names = new Set(doc.layers.map((l) => l.name.toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) if (!names.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`;
}

// ---------- drawings ----------
export function newDrawing(doc, layer, pixels = null) {
  return new Drawing(layer.nextDrawingId++, pixels ?? new Uint32Array(doc.width * doc.height));
}

export const newProposalDrawing = (doc, pixels = null) => new Drawing(PROPOSAL_ID, pixels ?? new Uint32Array(doc.width * doc.height));

// A copy of a drawing, with a copy of its proposal and its special values.
export function copyDrawing(doc, layer, drawing) {
  const d = newDrawing(doc, layer, drawing.pixels.slice());
  d.specials = drawing.specials;
  if (drawing.proposal) d.proposal = newProposalDrawing(doc, drawing.proposal.pixels.slice());
  return d;
}

// Unique drawings of a layer in order of first appearance in its cels (not their proposals).
export function layerDrawings(layer) {
  const seen = new Set();
  const out = [];
  for (const d of layer.cels) if (d && !seen.has(d)) { seen.add(d); out.push(d); }
  return out;
}

// Whether a drawing (or null) has any pixel that is not fully transparent.
export function hasPixels(d) {
  const px = d?.pixels;
  if (!px) return false;
  for (let i = 0; i < px.length; i++) if (px[i] >>> 24) return true;
  return false;
}

// Whether any drawing of a layer has proposal pixels.
export const layerHasProposalPixels = (layer) => !!layer?.proposal && layerDrawings(layer).some((d) => hasPixels(d.proposal));

// The proposal drawings of a layer's drawings, in the same order.
export const layerProposals = (layer) => (layer.proposal ? layerDrawings(layer).map((d) => d.proposal).filter(Boolean) : []);

// What frame `frame` of a layer shows on one side: its drawing, or that drawing's proposal.
export function sideDrawing(layer, frame, side = 'drawing') {
  const d = layer?.cels[frame] ?? null;
  return side === 'proposal' ? (layer?.proposal ? d?.proposal ?? null : null) : d;
}

// Whether frame `frame` of a layer shows drawing d, as its drawing or as its proposal.
export const celShows = (layer, frame, d) => {
  const c = layer.cels[frame];
  return !!c && (c === d || c.proposal === d);
};

// Where drawing d is shown: {layer index, frame, side ('drawing' | 'proposal'), owner (the
// drawing a proposal belongs to)} for its first frame, preferring layer `prefer`; null when no
// cel shows it.
export function findDrawing(doc, d, prefer = -1) {
  if (!d) return null;
  const order = doc.layers.map((l, i) => i);
  if (prefer >= 0 && prefer < order.length) order.unshift(...order.splice(prefer, 1));
  for (const l of order) {
    const cels = doc.layers[l].cels;
    for (let f = 0; f < cels.length; f++) {
      const c = cels[f];
      if (c === d) return { l, f, side: 'drawing', owner: c };
      if (c && c.proposal === d && doc.layers[l].proposal) return { l, f, side: 'proposal', owner: c };
    }
  }
  return null;
}

// 0 -> A, 25 -> Z, 26 -> AA, 27 -> AB ...
export function letterFor(index) {
  let s = '';
  let n = index + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// Every drawing of the doc, each once, each drawing's proposal right after it (whole-sprite
// operations rewrite those too).
export function allDrawings(doc) {
  return doc.layers.flatMap((l) => layerDrawings(l).flatMap((d) => (l.proposal && d.proposal ? [d, d.proposal] : [d])));
}

// Map Drawing -> letter, derived from first appearance; letters are never stored.
export function drawingLetters(layer) {
  const map = new Map();
  layerDrawings(layer).forEach((d, i) => map.set(d, letterFor(i)));
  return map;
}

export function drawingLetter(layer, drawing) {
  return drawingLetters(layer).get(drawing) ?? '';
}

// Frame indices that show this drawing.
export function drawingUsage(layer, drawing) {
  const out = [];
  if (!drawing) return out;
  layer.cels.forEach((d, i) => { if (d === drawing) out.push(i); });
  return out;
}

// [0,1,2,4] -> "1-3, 5" (1-based, as frame numbers are shown to the user).
export function formatFrameList(indices) {
  const parts = [];
  for (let i = 0; i < indices.length; i++) {
    let j = i;
    while (j + 1 < indices.length && indices[j + 1] === indices[j] + 1) j++;
    parts.push(j > i ? `${indices[i] + 1}-${indices[j] + 1}` : `${indices[i] + 1}`);
    i = j;
  }
  return parts.join(', ');
}

// Where else a drawing shows up, for the status line: "Drawing B · shown in frames 2-4". On the
// proposal side: "Proposal of drawing B · shown in frames 2-4".
export function describeCel(layer, frame, side = 'drawing') {
  const d = layer?.cels[frame];
  if (!d) return 'Nothing in this frame';
  const usage = drawingUsage(layer, d);
  const where = usage.length > 1 ? `frames ${formatFrameList(usage)}` : `frame ${frame + 1} only`;
  const what = side === 'proposal' ? `Proposal of drawing ${drawingLetter(layer, d)}` : `Drawing ${drawingLetter(layer, d)}`;
  return `${what} · shown in ${where}`;
}

// ---------- frames ----------
// Inserts a frame at index. source = frame whose cels to reuse: 'hold' links the same drawings,
// 'copy' gives every non-empty cel a fresh copy, otherwise the new frame is empty.
export function insertFrame(doc, index, opts = {}) {
  const { duration = DEFAULT_DURATION, source = null, mode = 'empty' } = opts;
  doc.frames.splice(index, 0, { duration });
  for (const layer of doc.layers) {
    let cel = null;
    if (source != null && mode !== 'empty') {
      const src = layer.cels[source] ?? null; // old indexing: this layer is not spliced yet
      cel = src && mode === 'copy' ? copyDrawing(doc, layer, src) : src;
    }
    layer.cels.splice(index, 0, cel);
  }
  shiftTags(doc, index, 1);
}

export function deleteFrames(doc, from, to) {
  const n = to - from + 1;
  doc.frames.splice(from, n);
  for (const layer of doc.layers) layer.cels.splice(from, n);
  shiftTags(doc, from, -n, to);
}

// Keeps tag ranges pointing at the same frames after inserting delta frames at index, or
// deleting frames index..last (delta < 0). Tags left without frames are removed.
function shiftTags(doc, index, delta, last = index) {
  doc.tags = doc.tags.filter((t) => {
    if (delta > 0) {
      if (t.from >= index) t.from += delta;
      if (t.to >= index) t.to += delta;
      return true;
    }
    const n = -delta;
    const from = t.from < index ? t.from : t.from > last ? t.from - n : index;
    const to = t.to > last ? t.to - n : t.to < index ? t.to : index - 1;
    if (to < from) return false;
    t.from = from;
    t.to = to;
    return true;
  });
}

// ---------- compositing ----------
// Source-over of pixel s with alpha sa (0..255) onto d, non-premultiplied.
export function over(s, d, sa) {
  const da = d >>> 24;
  if (sa === 255 || da === 0) return ((sa << 24) | (s & 0xffffff)) >>> 0;
  const t = (da * (255 - sa)) / 255;
  const oa = sa + t;
  const r = ((s & 255) * sa + (d & 255) * t) / oa;
  const g = (((s >>> 8) & 255) * sa + ((d >>> 8) & 255) * t) / oa;
  const b = (((s >>> 16) & 255) * sa + ((d >>> 16) & 255) * t) / oa;
  return ((Math.round(oa) << 24) | (Math.round(b) << 16) | (Math.round(g) << 8) | Math.round(r)) >>> 0;
}

// Blends a full-canvas source buffer over dst inside rect r. Opaque pixels replace. lut: colors to
// swap first (variants.js variantLut).
export function blendRect(dst, src, W, r, opacity = 255, lut = null) {
  for (let y = r.y, ye = r.y + r.h; y < ye; y++) {
    for (let i = y * W + r.x, e = i + r.w; i < e; i++) {
      let p = src[i];
      if (p === 0) continue;
      if (lut) p = recolored(p, lut);
      let a = p >>> 24;
      if (opacity !== 255) a = Math.round((a * opacity) / 255);
      if (a === 255) dst[i] = p;
      else if (a) dst[i] = over(p, dst[i], a);
    }
  }
}

// Blends an sw x sh buffer placed at (sx, sy) over a full-canvas dst, limited to rect r.
// mask (sw*sh) optionally limits which source cells count; lut as in blendRect.
export function blendBuffer(dst, W, r, src, sx, sy, sw, sh, mask = null, lut = null) {
  const x0 = Math.max(r.x, sx);
  const y0 = Math.max(r.y, sy);
  const x1 = Math.min(r.x + r.w, sx + sw);
  const y1 = Math.min(r.y + r.h, sy + sh);
  for (let y = y0; y < y1; y++) {
    let si = (y - sy) * sw + (x0 - sx);
    for (let i = y * W + x0, e = y * W + x1; i < e; i++, si++) {
      if (mask && !mask[si]) continue;
      let p = src[si];
      if (lut && p) p = recolored(p, lut);
      const a = p >>> 24;
      if (a === 255) dst[i] = p;
      else if (a) dst[i] = over(p, dst[i], a);
    }
  }
}

const LAYER_FILTERS = {
  // What the canvas shows: visible layers, guide (reference) layers at their opacity.
  view: (l) => l.visible,
  // Game export semantics: every layer marked for export that is not a guide, visible or not.
  export: (l) => !l.reference && l.exported,
  all: () => true,
};

// Which layers' proposals are blended over their drawings (only where the drawing itself is).
export const PROPOSAL_FILTERS = {
  // Shown proposal layers (the view also needs the editor's "show proposals" toggle: proposal.js).
  view: (l) => !!l.proposal?.visible,
  // In the game: flattened over the drawing in the exported image.
  export: (l) => !!l.proposal?.inGame,
  all: (l) => !!l.proposal,
};

// Composites one frame (painter's algorithm, bottom layer first) into a Uint32Array.
// opts: out (reuse a buffer), rect (only recomposite this area), mode ('view' | 'export' |
// 'all') or filter(layer, index), proposals(layer, index) (whose proposals go right above their
// drawings; default PROPOSAL_FILTERS[mode]), after(index, out, rect, side) called after each
// layer's drawing (side 'drawing') and again after its proposal (side 'proposal'), whether or not
// they were blended (the view inserts the floating selection and tool preview there),
// before(out, rect) before the first layer (the room overlay's stand-in under every layer),
// pixels(index, side, buffer) -> the buffer to blend for that side of that layer (the view: with
// half-transparent floating pixels in their place), and lut, the colors of a color variant to swap in
// every layer (a faded guide layer keeps its own).
export function compositeFrame(doc, frame, opts = {}) {
  const W = doc.width;
  const H = doc.height;
  const out = opts.out ?? new Uint32Array(W * H);
  const r = opts.rect ?? { x: 0, y: 0, w: W, h: H };
  const mode = opts.mode ?? 'view';
  const filter = opts.filter ?? LAYER_FILTERS[mode];
  const proposals = opts.proposals ?? PROPOSAL_FILTERS[mode] ?? PROPOSAL_FILTERS.view;
  for (let y = r.y; y < r.y + r.h; y++) out.fill(0, y * W + r.x, y * W + r.x + r.w);
  if (opts.before) opts.before(out, r);
  doc.layers.forEach((layer, i) => {
    const d = layer.cels[frame];
    const shown = !!d && filter(layer, i);
    const opacity = mode === 'view' && layer.reference ? layer.opacity : 255;
    const lut = opacity === 255 ? opts.lut ?? null : null;
    const buffer = (side, px) => (opts.pixels ? opts.pixels(i, side, px) : px);
    if (shown) blendRect(out, buffer('drawing', d.pixels), W, r, opacity, lut);
    if (opts.after) opts.after(i, out, r, 'drawing');
    if (shown && d.proposal && layer.proposal && proposals(layer, i)) blendRect(out, buffer('proposal', d.proposal.pixels), W, r, opacity, lut);
    if (opts.after) opts.after(i, out, r, 'proposal');
  });
  return out;
}
