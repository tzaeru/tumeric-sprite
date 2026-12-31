// Copy, cut, paste and delete.
//
// Copy takes the floating pixels, the selected pixels or the whole current drawing, keeping its
// position. The internal clipboard is mirrored to localStorage, so another editor tab can paste it,
// and written to the system clipboard as a PNG when the browser allows. Paste makes a floating
// selection at the original position (the middle of the view if that is off the canvas).
// Images from other apps (a screenshot, an image copied in a browser) arrive through the 'paste'
// event; their colors snap to the nearest palette color, keeping their transparency, unless the
// current layer is a guide layer. Pasting our own PNG back pastes the positioned original. The special
// values of copied pixels go along within the editor (specials.js).

import * as shortcuts from './shortcuts.js';
import * as sel from './selection.js';
import { strokeActive, guarded } from './tools/index.js';
import { bytesToBase64, base64ToBytes, deflate, inflate } from './codec.js';
import { decodeImage, pixelCanvas } from './canvas.js';
import { hasHalf } from './pixels.js';
import { fromJson, toJson } from './specials.js';
import { loadJSON, saveJSON } from './util.js';

const STORE_KEY = 'tq-sprite-clipboard';
const MAX_PIXELS = 4096 * 4096;

let ed = null;
let clip = null; // {x, y, w, h, pixels, mask, specials, reference, hash, time}
let pendingPaste = 0;

// ---------- pure helpers (exported for tests) ----------
// The pixels a clip shows: cells outside its mask are transparent.
function visiblePixels(c) {
  if (!c.mask) return c.pixels;
  const out = c.pixels.slice();
  for (let i = 0; i < out.length; i++) if (!c.mask[i]) out[i] = 0;
  return out;
}

// FNV-1a over size and pixels: recognises our own PNG when it comes back from the system clipboard.
function clipHash(w, h, pixels) {
  let x = 0x811c9dc5;
  const mix = (v) => { x = Math.imul(x ^ v, 0x01000193) >>> 0; };
  mix(w);
  mix(h);
  for (let i = 0; i < pixels.length; i++) mix(pixels[i]);
  return x;
}

// Pixels as they may go into a layer: guide (reference) layers keep any color; other layers get palette
// colors only (the nearest one, with the pixel's own alpha).
export function prepareForLayer(pixels, palette, reference) {
  return reference ? pixels.slice() : palette.snapBuffer(pixels.slice());
}

// Where a clip lands: its own position when it fits there, else centred on the view (centre, in
// art pixels) and kept on the canvas. Clips larger than the canvas keep (or get) their top-left
// corner at or above 0 so the canvas shows their beginning.
export function pastePosition(c, W, H, centre) {
  const inside = c.x != null && c.y != null && c.x >= 0 && c.y >= 0 && c.x + c.w <= W && c.y + c.h <= H;
  if (inside) return { x: c.x, y: c.y };
  const axis = (pos, size, max, mid) => {
    if (size > max) return pos != null ? Math.min(0, Math.max(max - size, pos)) : 0;
    return Math.max(0, Math.min(max - size, Math.round(mid - size / 2)));
  };
  return { x: axis(c.x, c.w, W, centre.x), y: axis(c.y, c.h, H, centre.y) };
}

const u8 = (a) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

async function encodeClip(c) {
  return {
    v: 1, time: c.time, x: c.x, y: c.y, w: c.w, h: c.h, hash: c.hash, reference: !!c.reference,
    pixels: bytesToBase64(await deflate(u8(c.pixels))),
    mask: c.mask ? bytesToBase64(await deflate(c.mask)) : null,
    ...(c.specials?.length ? { specials: toJson(c.specials) } : {}),
  };
}

async function decodeClip(o) {
  if (!o || o.v !== 1 || !(o.w > 0) || !(o.h > 0) || o.w * o.h > MAX_PIXELS) return null;
  const bytes = await inflate(base64ToBytes(o.pixels));
  if (bytes.length !== o.w * o.h * 4) return null;
  const pixels = new Uint32Array(o.w * o.h);
  u8(pixels).set(bytes);
  let mask = null;
  if (o.mask) {
    mask = await inflate(base64ToBytes(o.mask));
    if (mask.length !== o.w * o.h) return null;
  }
  return { x: o.x, y: o.y, w: o.w, h: o.h, pixels, mask, specials: fromJson(o.specials, o.w, o.h), reference: !!o.reference, hash: o.hash, time: o.time };
}

// ---------- storage and the system clipboard (best effort, never throws) ----------
async function store(c) {
  saveJSON(STORE_KEY, await encodeClip(c));
}

async function stored() {
  const o = loadJSON(STORE_KEY);
  return o ? decodeClip(o).catch(() => null) : null;
}

// The newest clip of this tab and the one other tabs left in localStorage.
async function latestClip() {
  const other = await stored();
  return other && (!clip || other.time > clip.time) ? other : clip;
}

function pngBlob(w, h, pixels) {
  const canvas = pixelCanvas(pixels, w, h);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'));
}

function writeSystem(c) {
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return;
    const item = new ClipboardItem({ 'image/png': pngBlob(c.w, c.h, visiblePixels(c)) });
    navigator.clipboard.write([item]).catch(() => {});
  } catch {
    // Not allowed here: the internal clipboard still works.
  }
}

// ---------- actions ----------
function copy(verb = 'Copied') {
  const src = sel.copySource();
  if (!src) {
    ed.status(`Nothing to copy — the ${ed.side === 'proposal' ? 'proposal' : 'layer'} is empty in this frame`);
    return null;
  }
  const pixels = visiblePixels(src);
  clip = { ...src, pixels, hash: clipHash(src.w, src.h, pixels), time: Date.now() };
  const what = ed.selection ? '' : ' (the whole drawing — nothing was selected)';
  ed.status(`${verb} ${clip.w}×${clip.h}${what}`);
  store(clip);
  writeSystem(clip);
  return clip;
}

function viewCentre() {
  const r = ed.view.canvas.getBoundingClientRect();
  return ed.view.toPixel(r.left + r.width / 2, r.top + r.height / 2);
}

function pasteClip(c, label = 'Paste') {
  const layer = ed.currentLayer();
  if (!ed.doc || !layer) return;
  const W = ed.doc.width;
  const H = ed.doc.height;
  const pixels = prepareForLayer(c.pixels, ed.palette, layer.reference);
  const pos = pastePosition(c, W, H, viewCentre());
  if (!sel.pasteFloating({ ...c, ...pos, pixels }, label)) return;
  if (c.w > W || c.h > H) {
    ed.status(`The pasted image is ${c.w}×${c.h}, larger than the canvas (${W}×${H}): what lies outside the canvas is cut off when it drops`, 'warn');
  } else {
    const snapped = !layer.reference && c.reference ? ' · colors snapped to the palette' : '';
    const faint = label === 'Paste image' && hasHalf(pixels) ? ' · it has half-transparent pixels (Edit › Transparency… can make them solid)' : '';
    ed.status(`Pasted ${c.w}×${c.h}${snapped}${faint} — drag to place it, Enter drops it, Esc cancels`);
  }
}

async function pasteInternal() {
  const c = await latestClip();
  if (!c) {
    ed.status('The clipboard is empty — copy something first (Ctrl+C)');
    return null;
  }
  pasteClip(c);
  return 'clipboard';
}

async function pasteImage(blob) {
  let img;
  try {
    img = await decodeImage(blob, MAX_PIXELS);
  } catch (e) {
    ed.status(`Could not paste the image: ${e.message}`, 'error');
    return null;
  }
  const { width: w, height: h, pixels } = img;
  const ours = await latestClip();
  if (ours && ours.w === w && ours.h === h && ours.hash === clipHash(w, h, pixels)) {
    pasteClip(ours);
    return 'own';
  }
  // An image from another app: no position, any colors (prepareForLayer snaps them).
  pasteClip({ x: null, y: null, w, h, pixels, mask: null, reference: true }, 'Paste image');
  return 'image';
}

function imageFile(dt) {
  for (const it of dt?.items ?? []) {
    if (it.kind === 'file' && it.type.startsWith('image/')) return it.getAsFile();
  }
  return [...(dt?.files ?? [])].find((f) => f.type.startsWith('image/')) ?? null;
}

// Pastes what a paste event carries: an image (ours comes back positioned), else the internal
// clipboard. Resolves to 'image' | 'own' | 'clipboard', or null when nothing was pasted.
export function pasteFrom(dataTransfer) {
  const file = imageFile(dataTransfer);
  return file ? pasteImage(file) : pasteInternal();
}

function onPasteEvent(e) {
  if (!ed.doc || shortcuts.isTyping(e.target) || shortcuts.modalOpen() || strokeActive()) return;
  clearTimeout(pendingPaste);
  pendingPaste = 0;
  e.preventDefault();
  pasteFrom(e.clipboardData);
}

export function init(editor) {
  ed = editor;
  const on = shortcuts.handle;
  on('edit.copy', guarded(() => copy()));
  on('edit.cut', guarded(() => {
    if (copy('Cut')) sel.clearSelected('Cut', { whole: true });
  }));
  on('edit.paste', (info) => {
    if (!ed.doc || strokeActive()) return true;
    if (info.event) {
      // Ctrl+V: let the browser fire its 'paste' event, which carries images from other apps.
      // If it does not come, the internal clipboard is pasted right after.
      clearTimeout(pendingPaste);
      pendingPaste = setTimeout(() => { pendingPaste = 0; pasteInternal(); }, 0);
      return false;
    }
    pasteInternal();
    return true;
  });
  on('edit.clear', () => {
    if (!ed.doc || strokeActive()) return false;
    const floating = !!sel.floating();
    if (!sel.clearSelected('Delete')) return false;
    ed.status(floating ? 'Deleted the floating pixels' : 'Cleared the selected pixels');
    return true;
  });
  document.addEventListener('paste', onPasteEvent);
  // Linux browsers paste on a middle click (Firefox fires 'paste' outside text fields too), so
  // every pan with the middle button would end in a paste. Text fields keep middle-click paste.
  window.addEventListener('auxclick', (e) => {
    if (e.button === 1 && !shortcuts.isTyping(e.target)) e.preventDefault();
  }, true);
}
