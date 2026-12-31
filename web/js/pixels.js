// Pure raster helpers. No DOM, no editor state.
// Pixel buffers are Uint32Array(w * h), row-major, in ImageData byte order:
// (a << 24 | b << 16 | g << 8 | r) >>> 0, so 0 is fully transparent.
// Masks are Uint8Array(w * h) with 1 = selected. Rects are {x, y, w, h}.
// Shape helpers call plot(x, y) and never clip; callers clip (ctx.setPixel does).

export const rgba = (r, g, b, a = 255) => ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;

// ---------- transparency ----------
// Any pixel may have any alpha: 0 is empty (always the value 0), 255 solid. People read it as an
// opacity in percent, and only an empty pixel is 0 % and only a solid one 100 %.
export const solid = (p) => (p | 0xff000000) >>> 0; // the color of a pixel that is not empty
export const withAlpha = (p, a) => (p >>> 24 && a ? ((a << 24) | (p & 0xffffff)) >>> 0 : 0);
export const isHalf = (p) => p >>> 24 !== 0 && p >>> 24 !== 255;
export const percentOf = (a) => (a <= 0 ? 0 : a >= 255 ? 100 : Math.min(99, Math.max(1, Math.round(a / 2.55))));
export const alphaOf = (percent) => (percent <= 0 ? 0 : Math.min(255, Math.max(1, Math.round(percent * 2.55))));

// Whether any pixel of a w-wide buffer, in rect r (default: all of it), is neither empty nor solid.
export function hasHalf(buf, w = buf.length, r = { x: 0, y: 0, w: buf.length, h: 1 }) {
  for (let y = r.y; y < r.y + r.h; y++) for (let i = y * w + r.x, e = i + r.w; i < e; i++) if (isHalf(buf[i])) return true;
  return false;
}

// A pixel with the colors of lut (Map of solid color -> solid color) swapped; it keeps its alpha.
export function recolored(p, lut) {
  const q = lut.get(solid(p));
  return q === undefined || !(p >>> 24) ? p : ((p & 0xff000000) | (q & 0xffffff)) >>> 0;
}

// The light veil a tool preview shows where it would erase: never a color to paint.
export const VEIL = rgba(255, 255, 254, 110);

// ---------- rects ----------
export function rectFromPoints(x0, y0, x1, y1) {
  const x = Math.min(x0, x1);
  const y = Math.min(y0, y1);
  return { x, y, w: Math.abs(x1 - x0) + 1, h: Math.abs(y1 - y0) + 1 };
}

export function unionRect(a, b) {
  if (!a || a.w <= 0 || a.h <= 0) return b ? { ...b } : null;
  if (!b || b.w <= 0 || b.h <= 0) return { ...a };
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

// Overlap of two rects; null when they do not overlap.
export function intersectRect(a, b) {
  if (!a || !b) return null;
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

// The part of r on a w x h canvas; null when none.
export const clipRect = (r, w, h) => intersectRect(r, { x: 0, y: 0, w, h });

// Bounding rect of the points passed to add(x, y); rect() is null until the first point.
export class Bounds {
  constructor() {
    this.x0 = Infinity;
    this.y0 = Infinity;
    this.x1 = -Infinity;
    this.y1 = -Infinity;
  }

  add(x, y) {
    if (x < this.x0) this.x0 = x;
    if (x > this.x1) this.x1 = x;
    if (y < this.y0) this.y0 = y;
    if (y > this.y1) this.y1 = y;
  }

  rect() {
    return this.x1 < this.x0 ? null : { x: this.x0, y: this.y0, w: this.x1 - this.x0 + 1, h: this.y1 - this.y0 + 1 };
  }
}

// ---------- lines ----------
// Bresenham, both endpoints included.
export function line(x0, y0, x1, y1, plot) {
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    plot(x0, y0);
    if (x0 === x1 && y0 === y1) return;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x0 += sx; }
    if (e2 <= dx) { err += dx; y0 += sy; }
  }
}

export function linePoints(x0, y0, x1, y1) {
  const pts = [];
  line(x0, y0, x1, y1, (x, y) => pts.push([x, y]));
  return pts;
}

// Snap the end point so the line is horizontal, vertical, 45 degrees or a clean 2:1 / 1:2 slope.
const SNAP_DIRS = [[1, 0], [2, 1], [1, 1], [1, 2], [0, 1]];
export function snapLine(x0, y0, x1, y1) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  if (!dx && !dy) return { x: x1, y: y1 };
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  let best = null;
  for (const [a, b] of SNAP_DIRS) {
    const len = Math.hypot(a, b);
    const cos = (ax * a + ay * b) / (Math.hypot(ax, ay) * len);
    if (!best || cos > best.cos) best = { a, b, cos };
  }
  // 2:1 lines read cleanly only when they step in whole pairs, so round to whole steps of (a, b).
  const t = Math.round((ax * best.a + ay * best.b) / (best.a * best.a + best.b * best.b));
  return { x: x0 + Math.sign(dx || 1) * best.a * t, y: y0 + Math.sign(dy || 1) * best.b * t };
}

// Snap the end point to the nearest multiple of 15 degrees, as far along that direction as the
// pointer is. 0/45/90 are exact; 15/30/60/75 are as close as whole pixels get. Worked out in the
// first octant and mirrored back, so both halves of a 45 degree line round alike.
// angle: degrees counter-clockwise from +x as seen on screen (up is 90), 0..345.
export function snapAngle(x0, y0, x1, y1) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  if (!dx && !dy) return { x: x1, y: y1, angle: 0 };
  const swap = Math.abs(dy) > Math.abs(dx);
  const u = swap ? Math.abs(dy) : Math.abs(dx);
  const v = swap ? Math.abs(dx) : Math.abs(dy);
  const deg = Math.round(Math.atan2(v, u) * 180 / Math.PI / 15) * 15; // 0, 15, 30 or 45
  const c = Math.cos(deg * Math.PI / 180);
  const s = deg === 45 ? c : Math.sin(deg * Math.PI / 180);
  const t = u * c + v * s;
  const a = Math.round(t * c);
  const b = Math.round(t * s);
  let angle = swap ? 90 - deg : deg;
  if (dx < 0) angle = 180 - angle;
  if (dy > 0) angle = 360 - angle;
  return {
    x: x0 + Math.sign(dx) * (swap ? b : a),
    y: y0 + Math.sign(dy) * (swap ? a : b),
    angle: angle % 360,
  };
}

// ---------- brushes ----------
const brushCache = new Map();

// A brush is a size x size mask whose cell (ox, oy) sits on the painted pixel.
// Round brushes: 2 = 2x2, 3 = plus, 4+ = discs with clipped corners (reads like hand-placed pixels).
export function brush(size = 1, shape = 'square') {
  size = Math.max(1, Math.min(64, size | 0));
  const key = size + shape;
  let b = brushCache.get(key);
  if (b) return b;
  const mask = new Uint8Array(size * size);
  const r = size / 2;
  const limit = r * r - r / 2;
  const points = [];
  const o = Math.floor(size / 2);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const cx = i + 0.5 - r;
      const cy = j + 0.5 - r;
      if (shape === 'round' && size > 2 && cx * cx + cy * cy > limit) continue;
      mask[j * size + i] = 1;
      points.push(i - o, j - o);
    }
  }
  b = { size, shape, offset: o, mask, points: Int16Array.from(points) };
  brushCache.set(key, b);
  return b;
}

export function stamp(x, y, b, plot) {
  const pts = b.points;
  for (let k = 0; k < pts.length; k += 2) plot(x + pts[k], y + pts[k + 1]);
}

// ---------- shapes (inclusive corner points) ----------
export function rectangle(x0, y0, x1, y1, filled, plot) {
  const r = rectFromPoints(x0, y0, x1, y1);
  const xe = r.x + r.w - 1;
  const ye = r.y + r.h - 1;
  for (let y = r.y; y <= ye; y++) {
    if (filled || y === r.y || y === ye) {
      for (let x = r.x; x <= xe; x++) plot(x, y);
    } else {
      plot(r.x, y);
      if (xe !== r.x) plot(xe, y);
    }
  }
}

// Ellipse inscribed in the rectangle (Zingl's algorithm), so even sizes work too.
export function ellipse(x0, y0, x1, y1, filled, plot) {
  const spans = new Map();
  const add = (x, y) => {
    const s = spans.get(y);
    if (!s) spans.set(y, [x, x]);
    else { if (x < s[0]) s[0] = x; if (x > s[1]) s[1] = x; }
  };
  const seen = new Set();
  const put = filled ? add : (x, y) => {
    const k = y * 1048576 + x;
    if (!seen.has(k)) { seen.add(k); plot(x, y); }
  };
  let a = Math.abs(x1 - x0);
  const b = Math.abs(y1 - y0);
  let b1 = b & 1;
  let dx = 4 * (1 - a) * b * b;
  let dy = 4 * (b1 + 1) * a * a;
  let err = dx + dy + b1 * a * a;
  if (x0 > x1) { x0 = x1; x1 += a; }
  if (y0 > y1) y0 = y1;
  y0 += (b + 1) >> 1;
  y1 = y0 - b1;
  a = 8 * a * a;
  b1 = 8 * b * b;
  do {
    put(x1, y0); put(x0, y0); put(x0, y1); put(x1, y1);
    const e2 = 2 * err;
    if (e2 <= dy) { y0++; y1--; err += dy += a; }
    if (e2 >= dx || 2 * err > dy) { x0++; x1--; err += dx += b1; }
  } while (x0 <= x1);
  while (y0 - y1 <= b) {
    put(x0 - 1, y0); put(x1 + 1, y0++);
    put(x0 - 1, y1); put(x1 + 1, y1--);
  }
  if (filled) {
    for (const [y, [xa, xb]] of spans) for (let x = xa; x <= xb; x++) plot(x, y);
  }
}

// ---------- fill ----------
// Region of pixels equal to src[y*w+x]: 4-way connected when contiguous, else every match.
// Pixels outside mask (when given) are neither filled nor crossed. Returns Uint8Array(w*h).
export function floodFill(src, w, h, x, y, opts = {}) {
  const { contiguous = true, mask = null } = opts;
  const out = new Uint8Array(w * h);
  if (x < 0 || y < 0 || x >= w || y >= h) return out;
  const start = y * w + x;
  if (mask && !mask[start]) return out;
  const target = src[start];
  if (!contiguous) {
    for (let i = 0; i < src.length; i++) if (src[i] === target && (!mask || mask[i])) out[i] = 1;
    return out;
  }
  const ok = (i) => !out[i] && src[i] === target && (!mask || mask[i]);
  const stack = [x, y];
  while (stack.length) {
    const sy = stack.pop();
    let sx = stack.pop();
    let i = sy * w + sx;
    if (!ok(i)) continue;
    while (sx > 0 && ok(i - 1)) { sx--; i--; }
    let up = false;
    let down = false;
    for (; sx < w && ok(i); sx++, i++) {
      out[i] = 1;
      if (sy > 0) {
        const u = ok(i - w);
        if (u && !up) stack.push(sx, sy - 1);
        up = u;
      }
      if (sy < h - 1) {
        const d = ok(i + w);
        if (d && !down) stack.push(sx, sy + 1);
        down = d;
      }
    }
  }
  return out;
}

// ---------- bounding boxes ----------
// Bbox of pixels with alpha > 0 (or of non-zero mask cells); null when empty.
export function bbox(buf, w, h, isSet = buf instanceof Uint32Array ? (v) => v >>> 24 !== 0 : (v) => v !== 0) {
  let y0 = -1;
  let y1 = -1;
  for (let y = 0; y < h && y0 < 0; y++) {
    for (let i = y * w, e = i + w; i < e; i++) if (isSet(buf[i])) { y0 = y; break; }
  }
  if (y0 < 0) return null;
  for (let y = h - 1; y >= y0 && y1 < 0; y--) {
    for (let i = y * w, e = i + w; i < e; i++) if (isSet(buf[i])) { y1 = y; break; }
  }
  let x0 = w;
  let x1 = -1;
  for (let y = y0; y <= y1; y++) {
    const row = y * w;
    for (let x = 0; x < x0; x++) if (isSet(buf[row + x])) { x0 = x; break; }
    for (let x = w - 1; x > x1; x--) if (isSet(buf[row + x])) { x1 = x; break; }
  }
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// ---------- copy / paste ----------
// The r.w x r.h part of a w x h buffer at r. Cells outside the buffer come out 0, so r may
// reach past it (moving a canvas into a bigger or shifted one).
export function copyRect(src, w, h, r) {
  const out = new src.constructor(r.w * r.h);
  const c = clipRect(r, w, h);
  if (!c) return out;
  for (let y = c.y; y < c.y + c.h; y++) {
    const s = y * w + c.x;
    out.set(src.subarray(s, s + c.w), (y - r.y) * r.w + (c.x - r.x));
  }
  return out;
}

// Writes an r.w x r.h buffer into a w-wide buffer at r (r must lie inside it).
export function writeRect(dst, w, r, src) {
  for (let y = 0; y < r.h; y++) dst.set(src.subarray(y * r.w, (y + 1) * r.w), (r.y + y) * w + r.x);
}

// Paste an sw x sh buffer at (dx, dy), clipped. Transparent source pixels are skipped unless
// opts.transparent is true; opts.mask (sw*sh) limits which source cells are written.
export function pasteRect(dst, w, h, src, sw, sh, dx, dy, opts = {}) {
  const { mask = null, transparent = false } = opts;
  const c = clipRect({ x: dx, y: dy, w: sw, h: sh }, w, h);
  if (!c) return null;
  for (let y = c.y; y < c.y + c.h; y++) {
    let si = (y - dy) * sw + (c.x - dx);
    let di = y * w + c.x;
    for (let x = 0; x < c.w; x++, si++, di++) {
      if (mask && !mask[si]) continue;
      const p = src[si];
      if (p || transparent) dst[di] = p;
    }
  }
  return c;
}

// ---------- flips / rotation (return new buffers; work for pixels and masks) ----------
export function flipH(buf, w, h) {
  const out = new buf.constructor(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) out[row + x] = buf[row + w - 1 - x];
  }
  return out;
}

export function flipV(buf, w, h) {
  const out = new buf.constructor(w * h);
  for (let y = 0; y < h; y++) out.set(buf.subarray((h - 1 - y) * w, (h - y) * w), y * w);
  return out;
}

// Rotate 90 degrees (clockwise by default). Returns {pixels, w, h} with w and h swapped.
export function rotate90(buf, w, h, clockwise = true) {
  const out = new buf.constructor(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const nx = clockwise ? h - 1 - y : y;
      const ny = clockwise ? x : w - 1 - x;
      out[ny * h + nx] = buf[y * w + x];
    }
  }
  return { pixels: out, w: h, h: w };
}

// ---------- outlines ----------
// Edges between set and unset mask cells as merged segments [x0, y0, x1, y1] in pixel-edge
// coordinates (a cell (x, y) spans x..x+1, y..y+1). Used for marching ants and brush cursors.
export function maskOutline(mask, w, h) {
  const segs = [];
  const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] !== 0;
  for (let y = 0; y <= h; y++) {
    let start = -1;
    for (let x = 0; x <= w; x++) {
      const edge = x < w && at(x, y - 1) !== at(x, y);
      if (edge && start < 0) start = x;
      else if (!edge && start >= 0) { segs.push([start, y, x, y]); start = -1; }
    }
  }
  for (let x = 0; x <= w; x++) {
    let start = -1;
    for (let y = 0; y <= h; y++) {
      const edge = y < h && at(x - 1, y) !== at(x, y);
      if (edge && start < 0) start = y;
      else if (!edge && start >= 0) { segs.push([x, start, x, y]); start = -1; }
    }
  }
  return segs;
}
