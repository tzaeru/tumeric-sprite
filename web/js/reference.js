// Scale reference ("Compare with…"): the pure part. Placement, nudging and dragging in canvas
// pixels, the blits the view does (inside the canvas and, dimmed, around it), grabbing it outside
// the canvas, which animation to play, and what is remembered per edited file. No DOM;
// ui/reference.js does the loading, the chip and the playback.
//
// A reference is {path, anim, x, y, mode, opacity, fit}: the project sprite shown, which
// animation ('tag:<name>', 'all' = every frame, 'still:<frame index>'), where its top-left pixel
// sits on the canvas (may be negative: it may stick out of the canvas), 'front' (over the layers)
// or 'behind' (under them), the opacity in percent (25-100), and whether Fit shows all of it
// (fit) or only the canvas. It is never part of the document.

import { clamp } from './util.js';

const MODES = ['front', 'behind'];
export const OPACITY_MIN = 25;
export const OPACITY_MAX = 100;
export const STORE_KEY = 'tq-sprite.reference';
const KEEP_FILES = 40; // edited files whose reference is remembered
const KEEP_VISIBLE = 4; // art px of the reference that always stay on the canvas

// Where a reference starts on a canvas (both {w, h}): bottom centres aligned, so a character
// stands on the floor of a room either way. A sprite smaller than the canvas (a character in a
// room) goes in front, and Fit keeps showing the canvas; one that covers the canvas (a room
// around a character) goes behind, and Fit shows all of it.
export function defaultPlacement(canvas, ref) {
  const x = Math.round((canvas.w - ref.w) / 2);
  const y = canvas.h - ref.h;
  if (ref.w >= canvas.w && ref.h >= canvas.h) return { x, y, mode: 'behind', fit: true };
  return { x, y, mode: 'front', fit: false };
}

// Whether a reference placed at {x, y, w, h} sticks out of the canvas {w, h}.
export function sticksOut(ref, canvas) {
  return ref.x < 0 || ref.y < 0 || ref.x + ref.w > canvas.w || ref.y + ref.h > canvas.h;
}

// Whether art pixel {x, y} (view.toPixel) grabs the reference {x, y, w, h}: outside the canvas
// {w, h} (inside it the drawing tools get the pointer) and inside the reference's rectangle.
export function grabsReference(p, ref, canvas) {
  const inCanvas = p.x >= 0 && p.y >= 0 && p.x < canvas.w && p.y < canvas.h;
  return !inCanvas && p.x >= ref.x && p.y >= ref.y && p.x < ref.x + ref.w && p.y < ref.y + ref.h;
}

// Keeps a few pixels of the reference on the canvas on each axis so it cannot get lost.
export function clampPlacement({ x, y }, canvas, ref, keep = KEEP_VISIBLE) {
  const kx = Math.min(keep, ref.w, canvas.w);
  const ky = Math.min(keep, ref.h, canvas.h);
  return {
    x: clamp(Math.round(x), kx - ref.w, canvas.w - kx),
    y: clamp(Math.round(y), ky - ref.h, canvas.h - ky),
  };
}

// Arrow key -> [dx, dy] in art pixels (Shift: 10), or null for other keys.
export function nudgeDelta(key, shift = false) {
  const d = shift ? 10 : 1;
  return { ArrowLeft: [-d, 0], ArrowRight: [d, 0], ArrowUp: [0, -d], ArrowDown: [0, d] }[key] ?? null;
}

// A pointer drag of (dx, dy) CSS px at `scale` device px per art pixel -> whole art pixels.
export function dragDelta(dx, dy, scale, dpr = 1) {
  const s = Math.max(1, scale);
  return [Math.round((dx * dpr) / s) || 0, Math.round((dy * dpr) / s) || 0];
}

// The part of the overlay {x, y, w, h} (art px) inside the art window {x0, y0, x1, y1} (art px),
// as a drawImage source rect (overlay px) and destination rect (device px, art pixel (0, 0) at
// (ox, oy), `scale` device px per art pixel); null when nothing of it shows. The view draws the
// overlay through the window of the canvas that is on screen, and dimmed through outsideWindows.
export function overlayBlit(ov, win, ox, oy, scale) {
  const x0 = Math.max(win.x0, ov.x);
  const y0 = Math.max(win.y0, ov.y);
  const x1 = Math.min(win.x1, ov.x + ov.w);
  const y1 = Math.min(win.y1, ov.y + ov.h);
  if (x1 <= x0 || y1 <= y0) return null;
  return {
    sx: x0 - ov.x, sy: y0 - ov.y, sw: x1 - x0, sh: y1 - y0,
    dx: ox + x0 * scale, dy: oy + y0 * scale, dw: (x1 - x0) * scale, dh: (y1 - y0) * scale,
  };
}

// The parts of the art window {x0, y0, x1, y1} (what is on screen, art px) outside the canvas
// {w, h}: the bands above and below it and the strips left and right of it (at most four, never
// overlapping each other or the canvas).
export function outsideWindows(win, canvas) {
  const out = [];
  const add = (x0, y0, x1, y1) => { if (x1 > x0 && y1 > y0) out.push({ x0, y0, x1, y1 }); };
  add(win.x0, win.y0, win.x1, Math.min(0, win.y1));
  add(win.x0, Math.max(canvas.h, win.y0), win.x1, win.y1);
  const y0 = Math.max(0, win.y0);
  const y1 = Math.min(canvas.h, win.y1);
  add(win.x0, y0, Math.min(0, win.x1), y1);
  add(Math.max(canvas.w, win.x0), y0, win.x1, y1);
  return out;
}

// ---------- animation ----------

// Choices for the animation menu: every tag, all frames (when there are several) and each
// frame as a still: [{value, label, group: 'anim' | 'still'}].
export function animChoices(doc) {
  const out = doc.tags.map((t) => ({ value: `tag:${t.name}`, label: t.name, group: 'anim' }));
  if (doc.frames.length > 1) out.push({ value: 'all', label: 'All frames', group: 'anim' });
  doc.frames.forEach((f, i) => out.push({ value: `still:${i}`, label: `Frame ${i + 1}`, group: 'still' }));
  return out;
}

// The first animation, else all frames, else the only frame.
export function defaultAnim(doc) {
  if (doc.tags.length) return `tag:${doc.tags[0].name}`;
  return doc.frames.length > 1 ? 'all' : 'still:0';
}

// What an anim value means for doc: {value, tag (or null = all frames), still (frame or null)}.
// A value the doc no longer has (renamed tag, fewer frames) falls back to defaultAnim.
export function resolveAnim(doc, value) {
  const v = String(value ?? '');
  if (v.startsWith('tag:')) {
    const tag = doc.tags.find((t) => t.name === v.slice(4));
    if (tag) return { value: v, tag, still: null };
  } else if (v === 'all' && doc.frames.length > 1) {
    return { value: v, tag: null, still: null };
  } else if (/^still:\d+$/.test(v)) {
    const f = Number(v.slice(6));
    if (f < doc.frames.length) return { value: v, tag: null, still: f };
  }
  const d = defaultAnim(doc);
  return d === v ? { value: 'still:0', tag: null, still: 0 } : resolveAnim(doc, d);
}

// ---------- the picker ----------

// The files the picker lists (from /api/files): never the sprite being edited (paths in
// `exclude`), and an .aseprite only when no .tqsprite was made from it (that one is the
// newer version and is listed instead).
export function pickerFiles(files, exclude = []) {
  const skip = new Set(exclude.filter(Boolean));
  const paths = new Set(files.map((f) => f.path));
  return files.filter((f) => !skip.has(f.path) && !(f.kind === 'aseprite' && f.native && paths.has(f.native)));
}

// ---------- remembered per edited file ----------
// localStorage[STORE_KEY] = {<edited file path>: entry}, oldest first.

const PATH_RE = /\.(tqsprite|aseprite|ase|png)$/i;

// A stored entry made safe to use, or null when it cannot be.
export function sanitizeEntry(e) {
  if (!e || typeof e !== 'object' || typeof e.path !== 'string' || !PATH_RE.test(e.path)) return null;
  const int = (v) => (Number.isFinite(v) ? Math.round(v) : 0);
  return {
    path: e.path,
    anim: typeof e.anim === 'string' ? e.anim : null,
    x: int(e.x),
    y: int(e.y),
    mode: MODES.includes(e.mode) ? e.mode : 'front',
    opacity: clamp(Number.isFinite(e.opacity) ? Math.round(e.opacity) : OPACITY_MAX, OPACITY_MIN, OPACITY_MAX),
    fit: typeof e.fit === 'boolean' ? e.fit : null, // null: the default for its placement
  };
}

const asStore = (store) => (store && typeof store === 'object' && !Array.isArray(store) ? store : {});

export function entryFor(store, docPath) {
  if (!docPath) return null;
  const s = asStore(store);
  return Object.prototype.hasOwnProperty.call(s, docPath) ? sanitizeEntry(s[docPath]) : null;
}

// A new store with docPath's entry set (and moved to the newest end), keeping `keep` files.
export function rememberEntry(store, docPath, entry, keep = KEEP_FILES) {
  const clean = sanitizeEntry(entry);
  if (!docPath || !clean) return { ...asStore(store) };
  const out = { ...asStore(store) };
  delete out[docPath];
  out[docPath] = clean;
  const keys = Object.keys(out);
  for (const k of keys.slice(0, Math.max(0, keys.length - keep))) delete out[k];
  return out;
}

export function forgetEntry(store, docPath) {
  const out = { ...asStore(store) };
  delete out[docPath];
  return out;
}
