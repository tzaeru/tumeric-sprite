// Canvas view: zoom/pan, compositing, onion skin, the pixel grid and overlays, pointer -> pixel.
//
// One visible <canvas> fills a box (.view-box) that takes the canvas area minus anything placed
// below it there (the import note), so nothing covers the art; a second one under it
// (.view-under) holds only the overlay's part outside the canvas (renderUnder). The current
// frame is composited into two offscreen 1:1 canvases (layers below the current one; the current
// layer and above), only dirty rects are recomposited, and both are drawn at an integer scale
// with smoothing off. Screen order: [reference sprite outside the canvas, dimmed: the canvas
// underneath], checkerboard, [reference sprite behind], layers below, onion skins (next frames,
// then previous frames, farthest first), current layer + floating selection + tool preview +
// layers above, [reference sprite in front], pixel grid (zoom >= 8), [reference outline],
// canvas border, marching ants, brush outline, mirror axis. Each layer's shown proposal sits
// right above its drawing (proposal.js viewProposals); the floating selection and the tool
// preview go above the side being worked on (the drawing, under its proposal, or the proposal).
// Onion skins sit under the current layer so they never tint the pixels being drawn, show only
// cels that differ from the current frame, and their proposals as the view shows them. A color
// variant being shown (editor.variant, variants.js) swaps its colors in both composites, and a
// mood being shown (editor.mood, moods.js) draws them through it, lit where the Light layer is. While
// the view is at "fit" zoom it fits again when its box resizes. Coordinates: art pixels (x, y) <-> device pixels via this.ox/this.oy (device px where
// art pixel (0, 0) starts) and this.scale (device px per art pixel = round(zoom * dpr)).
//
// Tool preview: tools write opaque pixels into view.preview (Uint32Array, canvas-sized), call
// view.updatePreview(rect) (ctx.redraw does) and view.clearPreview() when done. The preview is
// shown right above the current layer.
//
// Selection interface (editor.selection, owned by selection.js; every field optional):
//   mask: Uint8Array(width * height) | null   1 = selected, canvas-sized
//   version: number                           bump whenever mask changes (outline is cached per version)
//   floating: {x, y, w, h, pixels: Uint32Array(w*h), mask?: Uint8Array(w*h)} | null
//       lifted pixels drawn above the current layer at (x, y); when present the marching ants
//       follow floating.mask (or its rect) instead of selection.mask
// Emit editor.emit('selection') after every change, including moving the floating pixels.
//
// Room overlay (ui/room-overlay.js): setStandIn() puts a picture (the player stand-in) between
// the layers, right above the topmost layer that is not in front of characters, so those cover
// it as in the game; setDecor(fn) has fn(ctx, view) draw over the art (shapes and labels). Like
// the overlay below, neither is part of the document, and sample() does not see the stand-in.
//
// Overlay (setOverlay): a picture shown at the art's zoom that is not part of the document (the
// scale reference of ui/reference.js): sample(), the tools, saving and exporting never see it.
// Inside the canvas it is drawn behind or in front of the layers; the part sticking out of the
// canvas is drawn dimmed over the canvas-area background (so the canvas edge stays clear) on the
// canvas underneath, which is redrawn only when the overlay, the zoom or the scroll changes, so
// painting costs the same with it. Fit may show all of it (overlay.fit). Changing it only
// redraws; nothing is recomposited.

import { compositeFrame, blendRect, blendBuffer, celShows } from './doc.js';
import { unionRect, clipRect, intersectRect, maskOutline } from './pixels.js';
import { recolorRect, shownLut } from './variants.js';
import { applyMood, shownMood } from './moods.js';
import { makeBuffer, checkerPattern } from './canvas.js';
import { clamp, WheelSteps } from './util.js';
import * as shortcuts from './shortcuts.js';
import { overlayBlit, outsideWindows } from './reference.js';
import { viewProposals } from './proposal.js';

// CSS px fit() keeps around the art (the timeline's auto-height uses it too).
export const FIT_PAD = 32;

const ZOOM_STEPS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64];
const ONION_BEFORE_TINT = [226, 74, 74];
const ONION_AFTER_TINT = [64, 170, 210];
const GRID_COLOR = 'rgba(12, 12, 16, 0.16)';
const BORDER_COLOR = '#151517';
const MIRROR_COLOR = 'rgba(108, 160, 220, 0.9)';
const OVERLAY_OUTSIDE_ALPHA = 0.5; // the overlay outside the canvas, over the canvas-area grey
const OVERLAY_OUTLINE = 'rgba(224, 164, 88, 0.95)'; // its bounds while it can be grabbed

export class View {
  constructor(editor, area) {
    this.editor = editor;
    this.container = document.createElement('div');
    this.container.className = 'view-box';
    area.prepend(this.container);
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'view-canvas';
    this.container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.under = document.createElement('canvas'); // the overlay outside the canvas (renderUnder)
    this.under.className = 'view-under';
    this.under.setAttribute('aria-hidden', 'true');
    Object.assign(this.under.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', pointerEvents: 'none' });
    this.container.insertBefore(this.under, this.canvas);
    this.underCtx = this.under.getContext('2d');
    this.underState = null; // what the under canvas shows (renderUnder)
    this.dpr = window.devicePixelRatio || 1;
    this.zoom = 1;
    this.scale = 1;
    this.ox = 0;
    this.oy = 0;
    this.width = 0; // doc size the buffers were made for
    this.height = 0;
    this.comp = null;
    this.onion = new Map(); // offset -> buffer
    this.preview = new Uint32Array(0);
    this.previewRect = null;
    this.dirty = null;
    this.floatRect = null;
    this.brushCursor = null; // {x, y, brush, mirror}
    this.mirrorActive = false; // set by the tool dispatcher: draw the mirror axis
    this.overlay = null; // see setOverlay
    this.standIn = null; // see setStandIn
    this.decor = null; // see setDecor
    this.toolCursor = ''; // setCursor: the tool's cursor
    this.cursorOverride = null; // setCursorOverride: wins over the tool's cursor
    this.antsPhase = 0;
    this.antsTimer = 0;
    this.outlineCache = { key: null, segs: [] };
    this.frameReq = 0;
    this.shownFrame = -1;
    this.fitPending = true;
    this.fitted = false; // at the zoom fit() chose, not zoomed or panned since
    this.checker = null;
    editor.view = this;

    new ResizeObserver(() => this.resize()).observe(this.container);
    this.canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.wheel = new WheelSteps();

    // A new document drops the overlays (their owners show them again) before fitting.
    editor.on('doc', () => { this.overlay = null; this.standIn = null; this.decor = null; this.allocate(); this.fitPending = true; this.resize(); this.invalidate(); });
    editor.on('structure', () => {
      if (editor.doc.width !== this.width || editor.doc.height !== this.height) {
        this.allocate();
        this.fit();
      }
      this.invalidate();
    });
    editor.on('frame', () => { if (editor.frame !== this.shownFrame) this.invalidate(); });
    editor.on('layer', () => this.invalidate());
    editor.on('pixels', (e) => this.onPixels(e));
    editor.on('selection', () => this.onSelection());
    editor.on('tool', () => this.requestRender());
    editor.on('onion', () => this.invalidate());
    editor.on('proposals', () => this.invalidate());
    editor.on('variant', () => this.invalidate());
    editor.on('mood', () => this.invalidate());
    editor.on('playing', () => this.invalidate());
  }

  // ---------- buffers ----------
  allocate() {
    const doc = this.editor.doc;
    if (!doc) return;
    this.width = doc.width;
    this.height = doc.height;
    this.below = makeBuffer(doc.width, doc.height); // layers under the current one
    this.comp = makeBuffer(doc.width, doc.height); // current layer (+ floating, preview) and above
    this.scratch = null;
    this.onion.clear();
    this.preview = new Uint32Array(doc.width * doc.height);
    this.previewRect = null;
    this.floatRect = null;
    this.dirty = null; // in the old size's coordinates: the new buffers need everything anyway
    this.outlineCache.key = null;
  }

  // Marks an area of the canvas (art pixels) for recompositing; null = everything.
  invalidate(rect = null) {
    if (!this.comp) return;
    const full = { x: 0, y: 0, w: this.width, h: this.height };
    const r = rect ? clipRect(rect, this.width, this.height) : full;
    if (r) this.dirty = unionRect(this.dirty, r);
    this.requestRender();
  }

  onPixels({ drawing, rect }) {
    const doc = this.editor.doc;
    if (!doc || !this.comp) return;
    const frames = [this.editor.frame, ...this.onionFrames().map((o) => o.frame)];
    if (doc.layers.some((l) => frames.some((f) => celShows(l, f, drawing)))) this.invalidate(rect);
  }

  onSelection() {
    const fl = this.editor.selection?.floating;
    const r = fl ? { x: fl.x, y: fl.y, w: fl.w, h: fl.h } : null;
    const changed = unionRect(this.floatRect, r);
    this.floatRect = r;
    if (changed) this.invalidate(changed);
    const animate = !!(this.editor.selection?.mask || fl);
    if (animate && !this.antsTimer) {
      this.antsTimer = setInterval(() => { this.antsPhase = (this.antsPhase + 1) % 8; this.requestRender(); }, 120);
    } else if (!animate && this.antsTimer) {
      clearInterval(this.antsTimer);
      this.antsTimer = 0;
    }
    this.requestRender();
  }

  updatePreview(rect) {
    const r = clipRect(rect, this.width, this.height);
    if (!r) return;
    this.previewRect = unionRect(this.previewRect, r);
    this.invalidate(r);
  }

  clearPreview() {
    const r = this.previewRect;
    if (!r) return;
    for (let y = r.y; y < r.y + r.h; y++) this.preview.fill(0, y * this.width + r.x, y * this.width + r.x + r.w);
    this.previewRect = null;
    this.invalidate(r);
  }

  // o: {canvas (a 1:1 picture), x, y, w, h (where it sits, art px; may stick out of the canvas),
  // opacity (0..1), behind (under the layers, else over them), fit (Fit shows all of it too),
  // outline (draw its bounds: it is being grabbed)} or null. Never refits by itself.
  setOverlay(o) {
    this.overlay = o;
    this.requestRender();
  }

  // The art rect Fit shows: the canvas, and the overlay with it when it asks for that.
  fitBounds() {
    const canvas = { x: 0, y: 0, w: this.width, h: this.height };
    const o = this.overlay;
    return o?.fit ? unionRect(canvas, { x: o.x, y: o.y, w: o.w, h: o.h }) : canvas;
  }

  // Composite pixel (what the canvas shows, incl. floating pixels and preview, no onion) at x, y.
  sample(x, y) {
    if (!this.comp || !this.editor.doc.contains(x, y)) return 0;
    if (!this.scratch) this.scratch = new Uint32Array(this.width * this.height);
    const r = { x, y, w: 1, h: 1 };
    compositeFrame(this.editor.doc, this.editor.frame, { out: this.scratch, rect: r, proposals: viewProposals(this.editor), after: this.insertAbove(r) });
    return this.scratch[y * this.width + x];
  }

  // compositeFrame hook that puts the floating selection and the tool preview above the side of
  // the current layer being worked on: its drawing (under its proposal) or its proposal.
  insertAbove(r) {
    const ed = this.editor;
    const W = this.width;
    const fl = ed.selection?.floating;
    const pr = intersectRect(r, this.previewRect);
    const at = fl?.side ?? ed.side ?? 'drawing';
    return (i, out, rect, side = 'proposal') => {
      if (i !== ed.layer || side !== at) return;
      if (fl) blendBuffer(out, W, r, fl.pixels, fl.x, fl.y, fl.w, fl.h, fl.mask ?? null);
      if (pr) blendRect(out, this.preview, W, pr);
    };
  }

  // The stand-in {pixels (Uint32Array w*h), x, y, w, h} (canvas pixels, may stick out) or null.
  setStandIn(s) {
    const a = this.standIn;
    const rect = (o) => (o ? { x: o.x, y: o.y, w: o.w, h: o.h } : null);
    this.standIn = s;
    const r = unionRect(rect(a), rect(s));
    if (r) this.invalidate(r);
  }

  // A function (ctx, view) that draws over the art each render, or null.
  setDecor(fn) {
    this.decor = fn;
    this.requestRender();
  }

  // compositeFrame hooks that blend the stand-in right above the topmost layer that is not in
  // front of characters (under every layer when all are), into whichever stack holds that layer:
  // {below: {before | after} for the stack under the current layer, after for the other}.
  standInHooks(r) {
    const s = this.standIn;
    if (!s) return { below: {} };
    const k = this.editor.doc.layers.findLastIndex((l) => !l.front);
    const blend = (out) => blendBuffer(out, this.width, r, s.pixels, s.x, s.y, s.w, s.h);
    const after = (i, out, rect, side) => { if (i === k && side === 'proposal') blend(out); };
    if (k < 0) return { below: { before: blend } };
    return k < this.editor.layer ? { below: { after } } : { below: {}, after };
  }

  onionFrames() {
    const ed = this.editor;
    const out = [];
    if (!ed.onion.on || ed.playing || !ed.doc) return out;
    const n = ed.doc.frames.length;
    for (let k = 1; k <= ed.onion.before; k++) if (ed.frame - k >= 0) out.push({ offset: -k, frame: ed.frame - k, alpha: 0.3 / k });
    for (let k = 1; k <= ed.onion.after; k++) if (ed.frame + k < n) out.push({ offset: k, frame: ed.frame + k, alpha: 0.3 / k });
    return out;
  }

  recomposite() {
    const r = this.dirty && clipRect(this.dirty, this.width, this.height);
    this.dirty = null;
    if (!r || !this.comp) return;
    const ed = this.editor;
    const doc = ed.doc;
    const W = this.width;
    this.shownFrame = ed.frame;
    const proposals = viewProposals(ed);
    // Two stacks so previous-frame onion skins can sit right under the current layer.
    const st = this.standInHooks(r);
    const above = this.insertAbove(r);
    compositeFrame(doc, ed.frame, { out: this.below.data, rect: r, filter: (l, i) => i < ed.layer && l.visible, proposals, ...st.below });
    compositeFrame(doc, ed.frame, {
      out: this.comp.data, rect: r, filter: (l, i) => i >= ed.layer && l.visible, proposals,
      after: (i, out, rect, side) => { above(i, out, rect, side); st.after?.(i, out, rect, side); },
    });
    const lut = shownLut(ed); // a color variant shown: its colors, drawn over the drawing's
    if (lut) {
      recolorRect(this.below.data, W, r, lut);
      recolorRect(this.comp.data, W, r, lut);
    }
    const mood = shownMood(ed); // a mood shown: the game's colors for it, kept where the room is lit
    if (mood) {
      applyMood(this.below.data, W, r, mood.lut, mood.light, mood.progress);
      applyMood(this.comp.data, W, r, mood.lut, mood.light, mood.progress);
    }
    this.below.ctx.putImageData(this.below.image, 0, 0, r.x, r.y, r.w, r.h);
    this.comp.ctx.putImageData(this.comp.image, 0, 0, r.x, r.y, r.w, r.h);

    const wanted = this.onionFrames();
    for (const key of [...this.onion.keys()]) if (!wanted.some((o) => o.offset === key)) this.onion.delete(key);
    for (const o of wanted) {
      let buf = this.onion.get(o.offset);
      let rr = r;
      if (!buf || buf.frame !== o.frame) {
        buf = buf ?? makeBuffer(W, this.height);
        buf.frame = o.frame;
        this.onion.set(o.offset, buf);
        rr = { x: 0, y: 0, w: W, h: this.height };
      }
      // Only cels that differ from the current frame: linked drawings (static backgrounds) would
      // just tint the whole picture. Proposals show as the view shows them.
      compositeFrame(doc, o.frame, {
        out: buf.data, rect: rr, proposals,
        filter: (l) => l.visible && !l.reference && l.cels[o.frame] !== l.cels[ed.frame],
      });
      tint(buf.data, W, rr, o.offset < 0 ? ONION_BEFORE_TINT : ONION_AFTER_TINT);
      buf.ctx.putImageData(buf.image, 0, 0, rr.x, rr.y, rr.w, rr.h);
    }
  }

  // ---------- geometry ----------
  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.container.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.container.clientHeight * dpr));
    if (dpr !== this.dpr) {
      this.dpr = dpr;
      this.checker = null;
      this.scale = this.devicePx(this.zoom);
    }
    if (w !== this.canvas.width || h !== this.canvas.height) {
      this.ox += Math.round((w - this.canvas.width) / 2);
      this.oy += Math.round((h - this.canvas.height) / 2);
      this.canvas.width = w;
      this.canvas.height = h;
      this.under.width = w;
      this.under.height = h;
      this.underState = null;
      if (this.fitted) this.fitPending = true;
    }
    if (this.fitPending && this.comp && this.container.clientWidth > 0) {
      this.fitPending = false;
      this.fit();
    }
    this.requestRender();
  }

  devicePx(n) {
    return Math.max(1, Math.round(n * this.dpr));
  }

  toDevice(clientX, clientY) {
    const r = this.canvas.getBoundingClientRect();
    return [(clientX - r.left) * this.dpr, (clientY - r.top) * this.dpr];
  }

  // Art pixel under a client point (floored); may be outside the canvas.
  toPixel(clientX, clientY) {
    const [dx, dy] = this.toDevice(clientX, clientY);
    return { x: Math.floor((dx - this.ox) / this.scale), y: Math.floor((dy - this.oy) / this.scale) };
  }

  // Client coordinates of an art position (top-left corner of the pixel).
  toClient(x, y) {
    const r = this.canvas.getBoundingClientRect();
    return { x: r.left + (this.ox + x * this.scale) / this.dpr, y: r.top + (this.oy + y * this.scale) / this.dpr };
  }

  // Zooms around a client point (the pointer). Without one (buttons, keys) around the middle of
  // the screen, or the nearest point of the art when the middle is off it (a character at the
  // bottom of a room fitted around it), and then the art is kept in view while it fits.
  setZoom(zoom, clientX, clientY) {
    zoom = clamp(Math.round(zoom), 1, 64);
    const [px, py] = clientX == null
      ? [clamp(this.canvas.width / 2, this.ox, this.ox + this.width * this.scale),
        clamp(this.canvas.height / 2, this.oy, this.oy + this.height * this.scale)]
      : this.toDevice(clientX, clientY);
    const fx = (px - this.ox) / this.scale;
    const fy = (py - this.oy) / this.scale;
    this.zoom = zoom;
    this.scale = this.devicePx(zoom);
    this.ox = Math.round(px - fx * this.scale);
    this.oy = Math.round(py - fy * this.scale);
    if (clientX == null) {
      const aw = this.width * this.scale;
      const ah = this.height * this.scale;
      if (aw <= this.canvas.width) this.ox = clamp(this.ox, 0, this.canvas.width - aw);
      if (ah <= this.canvas.height) this.oy = clamp(this.oy, 0, this.canvas.height - ah);
    }
    this.fitted = false;
    this.clampPan();
    this.changed();
  }

  // factor > 1 zooms in one step, < 1 out one step (integer zoom levels from ZOOM_STEPS).
  zoomAt(factor, clientX, clientY) {
    const z = this.zoom;
    const next = factor > 1 ? ZOOM_STEPS.find((s) => s > z) ?? 64 : [...ZOOM_STEPS].reverse().find((s) => s < z) ?? 1;
    this.setZoom(next, clientX, clientY);
  }

  zoomIn() { this.zoomAt(2); }
  zoomOut() { this.zoomAt(0.5); }

  // The largest whole zoom that shows fitBounds() (the canvas, or the canvas and the overlay),
  // centred on it.
  fit() {
    if (!this.width) return;
    const b = this.fitBounds();
    const pad = FIT_PAD * this.dpr;
    const aw = Math.max(1, this.canvas.width - pad * 2);
    const ah = Math.max(1, this.canvas.height - pad * 2);
    const z = Math.floor(Math.min(aw / b.w, ah / b.h) / this.dpr);
    this.zoom = clamp(z, 1, 64);
    this.scale = this.devicePx(this.zoom);
    this.ox = Math.round((this.canvas.width - b.w * this.scale) / 2) - b.x * this.scale;
    this.oy = Math.round((this.canvas.height - b.h * this.scale) / 2) - b.y * this.scale;
    this.clampPan();
    this.fitted = true;
    this.changed();
  }

  panBy(dxCss, dyCss) {
    this.ox += Math.round(dxCss * this.dpr);
    this.oy += Math.round(dyCss * this.dpr);
    if (dxCss || dyCss) this.fitted = false;
    this.clampPan();
    this.changed();
  }

  // Keep at least a strip of the art on screen so it cannot get lost.
  clampPan() {
    const keep = 48 * this.dpr;
    const aw = this.width * this.scale;
    const ah = this.height * this.scale;
    this.ox = Math.min(this.canvas.width - Math.min(keep, aw), Math.max(Math.min(keep, aw) - aw, this.ox));
    this.oy = Math.min(this.canvas.height - Math.min(keep, ah), Math.max(Math.min(keep, ah) - ah, this.oy));
  }

  changed() {
    this.editor.emit('view');
    this.requestRender();
  }

  // Wheel (or a touchpad pinch) zooms at the pointer; Ctrl+wheel steps the primary color through
  // the palette, Ctrl+Shift+wheel the secondary (the palette panel's 'color.cycle').
  onWheel(e) {
    e.preventDefault();
    const kind = this.wheel.kind(e);
    const dir = this.wheel.step(e, kind);
    if (!dir) return;
    if (kind === 'zoom') this.zoomAt(dir < 0 ? 2 : 0.5, e.clientX, e.clientY);
    else shortcuts.run('color.cycle', { dir, secondary: kind === 'secondary' });
  }

  setCursor(css) {
    this.toolCursor = css;
    this.applyCursor();
  }

  // A cursor that wins over the tool's (the reference's grab hand), or null. While it is set the
  // brush outline is hidden: the pointer does not paint there.
  setCursorOverride(css) {
    if (this.cursorOverride === css) return;
    this.cursorOverride = css;
    this.applyCursor();
    this.requestRender();
  }

  applyCursor() {
    const css = this.cursorOverride ?? this.toolCursor;
    if (this.canvas.style.cursor !== css) this.canvas.style.cursor = css;
  }

  // Brush outline under the pointer: {x, y, brush (pixels.brush()), mirror: bool} or null.
  setBrushCursor(c) {
    const a = this.brushCursor;
    if (a === c || (a && c && a.x === c.x && a.y === c.y && a.brush === c.brush && a.mirror === c.mirror)) return;
    this.brushCursor = c;
    this.requestRender();
  }

  requestRender() {
    if (this.frameReq) return;
    this.frameReq = requestAnimationFrame(() => {
      this.frameReq = 0;
      this.render();
    });
  }

  // ---------- drawing ----------
  render() {
    const ed = this.editor;
    const ctx = this.ctx;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    if (!ed.doc || !this.comp) {
      this.renderUnder();
      return;
    }
    this.recomposite();
    ctx.imageSmoothingEnabled = false;
    const s = this.scale;
    const W = this.width;
    const H = this.height;
    const ax = this.ox;
    const ay = this.oy;
    const ov = this.overlay;
    this.renderUnder();

    // Visible part of the art in art pixels, and where it lands on screen.
    const sx0 = Math.max(0, Math.floor(-ax / s));
    const sy0 = Math.max(0, Math.floor(-ay / s));
    const sx1 = Math.min(W, Math.ceil((cw - ax) / s));
    const sy1 = Math.min(H, Math.ceil((ch - ay) / s));
    if (sx1 > sx0 && sy1 > sy0) {
      const vis = { sx0, sy0, sx1, sy1, dx: ax + sx0 * s, dy: ay + sy0 * s, dw: (sx1 - sx0) * s, dh: (sy1 - sy0) * s };
      const { dx, dy, dw, dh } = vis;
      const win = { x0: sx0, y0: sy0, x1: sx1, y1: sy1 };
      const blit = (canvas, alpha = 1) => {
        ctx.globalAlpha = alpha;
        ctx.drawImage(canvas, sx0, sy0, sx1 - sx0, sy1 - sy0, dx, dy, dw, dh);
      };
      this.checker ??= checkerPattern(ctx, Math.max(4, Math.round(8 * this.dpr)));
      ctx.fillStyle = this.checker;
      ctx.fillRect(dx, dy, dw, dh);
      if (ov?.behind) this.blitOverlay(ctx, ov, win, ov.opacity);
      // Onion skins go under the current layer (still visible over an opaque background), so
      // they never tint what is being drawn: next frames first, then previous frames, the
      // farthest of each first.
      const onion = this.onionFrames();
      blit(this.below.canvas);
      const order = [...onion].sort((a, b) => (b.offset > 0) - (a.offset > 0) || Math.abs(b.offset) - Math.abs(a.offset));
      for (const o of order) if (this.onion.get(o.offset)) blit(this.onion.get(o.offset).canvas, o.alpha);
      blit(this.comp.canvas);
      if (ov && !ov.behind) this.blitOverlay(ctx, ov, win, ov.opacity);
      ctx.globalAlpha = 1;

      if (ed.grid.pixel && this.zoom >= 8) this.drawPixelGrid(vis);
    }
    if (ov?.outline) this.drawOverlayOutline(ov); // under the border: the canvas edge stays clear
    if (this.decor) {
      ctx.save();
      this.decor(ctx, this);
      ctx.restore();
    }
    this.drawBorder();
    this.drawAnts();
    this.drawBrush();
    this.drawMirror();
  }

  // The overlay's part through art window win, at alpha, into ctx.
  blitOverlay(ctx, ov, win, alpha) {
    const r = overlayBlit(ov, win, this.ox, this.oy, this.scale);
    if (!r) return;
    ctx.globalAlpha = alpha;
    ctx.drawImage(ov.canvas, r.sx, r.sy, r.sw, r.sh, r.dx, r.dy, r.dw, r.dh);
    ctx.globalAlpha = 1;
  }

  // The under canvas: the part of the overlay outside the canvas (what is on screen of it),
  // dimmed. Redrawn only when what it shows changed, never for painting.
  renderUnder() {
    const ov = this.comp ? this.overlay : null;
    const out = ov && (ov.x < 0 || ov.y < 0 || ov.x + ov.w > this.width || ov.y + ov.h > this.height);
    const st = out ? [ov.canvas, ov.x, ov.y, ov.w, ov.h, ov.opacity, this.ox, this.oy, this.scale, this.width, this.height] : null;
    const was = this.underState;
    if (st === was || (st && was && st.every((v, i) => v === was[i]))) return;
    this.underState = st;
    const ctx = this.underCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.under.width, this.under.height);
    if (!st) return;
    ctx.imageSmoothingEnabled = false;
    const s = this.scale;
    const win = {
      x0: Math.floor(-this.ox / s), y0: Math.floor(-this.oy / s),
      x1: Math.ceil((this.under.width - this.ox) / s), y1: Math.ceil((this.under.height - this.oy) / s),
    };
    for (const w of outsideWindows(win, { w: this.width, h: this.height })) this.blitOverlay(ctx, ov, w, ov.opacity * OVERLAY_OUTSIDE_ALPHA);
  }

  drawOverlayOutline(ov) {
    const segs = rectOutline(ov.w, ov.h);
    const d = 4 * this.devicePx(1);
    this.strokeSegments(segs, ov.x, ov.y, 'rgba(0, 0, 0, 0.6)');
    this.strokeSegments(segs, ov.x, ov.y, OVERLAY_OUTLINE, [d, d]);
  }

  // A 1 px line between art pixels across the visible area (vis, see render), skipping the border.
  drawPixelGrid({ sx0, sy0, sx1, sy1, dx, dy, dw, dh }) {
    const ctx = this.ctx;
    const s = this.scale;
    ctx.fillStyle = GRID_COLOR;
    for (let x = Math.max(1, sx0); x <= Math.min(sx1, this.width - 1); x++) ctx.fillRect(this.ox + x * s, dy, 1, dh);
    for (let y = Math.max(1, sy0); y <= Math.min(sy1, this.height - 1); y++) ctx.fillRect(dx, this.oy + y * s, dw, 1);
  }

  drawBorder() {
    const ctx = this.ctx;
    const b = this.devicePx(1);
    const w = this.width * this.scale;
    const h = this.height * this.scale;
    ctx.fillStyle = BORDER_COLOR;
    ctx.fillRect(this.ox - b, this.oy - b, w + 2 * b, b);
    ctx.fillRect(this.ox - b, this.oy + h, w + 2 * b, b);
    ctx.fillRect(this.ox - b, this.oy, b, h);
    ctx.fillRect(this.ox + w, this.oy, b, h);
  }

  // Segments in art-pixel-edge coordinates, offset to (bx, by), drawn as crisp 1px lines.
  strokeSegments(segs, bx, by, style, dash = [], phase = 0, width = 1) {
    const ctx = this.ctx;
    const s = this.scale;
    ctx.beginPath();
    for (const [x0, y0, x1, y1] of segs) {
      const px0 = this.ox + (bx + x0) * s;
      const py0 = this.oy + (by + y0) * s;
      const px1 = this.ox + (bx + x1) * s;
      const py1 = this.oy + (by + y1) * s;
      if (y0 === y1) { ctx.moveTo(px0, py0 + 0.5); ctx.lineTo(px1, py1 + 0.5); }
      else { ctx.moveTo(px0 + 0.5, py0); ctx.lineTo(px1 + 0.5, py1); }
    }
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.lineDashOffset = phase;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  drawAnts() {
    const sel = this.editor.selection;
    if (!sel) return;
    const fl = sel.floating;
    let segs;
    let bx = 0;
    let by = 0;
    if (fl) {
      const key = fl.mask ?? `${fl.w}x${fl.h}`;
      if (this.outlineCache.key !== key) {
        this.outlineCache = { key, segs: fl.mask ? maskOutline(fl.mask, fl.w, fl.h) : rectOutline(fl.w, fl.h) };
      }
      segs = this.outlineCache.segs;
      bx = fl.x;
      by = fl.y;
    } else if (sel.mask) {
      const key = `mask:${sel.version ?? 0}`;
      if (this.outlineCache.key !== key || this.outlineCache.mask !== sel.mask) {
        this.outlineCache = { key, mask: sel.mask, segs: maskOutline(sel.mask, this.width, this.height) };
      }
      segs = this.outlineCache.segs;
    } else return;
    const d = 4 * this.devicePx(1);
    this.strokeSegments(segs, bx, by, '#ffffff');
    this.strokeSegments(segs, bx, by, '#000000', [d, d], -this.antsPhase * d / 4);
  }

  drawBrush() {
    const c = this.brushCursor;
    if (!c || this.cursorOverride) return;
    const b = c.brush;
    if (!b.outline) b.outline = maskOutline(b.mask, b.size, b.size);
    const draw = (left) => {
      this.strokeSegments(b.outline, left, c.y - b.offset, 'rgba(0, 0, 0, 0.55)', [], 0, 3);
      this.strokeSegments(b.outline, left, c.y - b.offset, 'rgba(255, 255, 255, 0.95)');
    };
    draw(c.x - b.offset);
    if (c.mirror) draw(this.width - c.x + b.offset - b.size);
  }

  drawMirror() {
    if (!this.mirrorActive) return;
    const x = Math.round(this.ox + (this.width / 2) * this.scale);
    const ctx = this.ctx;
    ctx.fillStyle = MIRROR_COLOR;
    const dash = 6 * this.dpr;
    const lw = this.devicePx(1);
    const top = Math.max(0, this.oy);
    const bottom = Math.min(this.canvas.height, this.oy + this.height * this.scale);
    for (let y = top; y < bottom; y += dash * 2) ctx.fillRect(x - (lw >> 1), y, lw, Math.min(dash, bottom - y));
  }
}

const rectOutline = (w, h) => [[0, 0, w, 0], [0, h, w, h], [0, 0, 0, h], [w, 0, w, h]];

// Onion skin look: every opaque pixel pulled towards the tint color.
function tint(data, W, r, [tr, tg, tb]) {
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let i = y * W + r.x, e = i + r.w; i < e; i++) {
      const p = data[i];
      if (!p) continue;
      const cr = ((p & 255) * 2 + tr * 3) / 5;
      const cg = (((p >>> 8) & 255) * 2 + tg * 3) / 5;
      const cb = (((p >>> 16) & 255) * 2 + tb * 3) / 5;
      data[i] = ((255 << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;
    }
  }
}
