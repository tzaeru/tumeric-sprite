// Rotation by any angle, for pixel art. Pure: no DOM, no editor state.
//
// Turning pixels by an angle that is not a quarter turn has no exact answer, so there are two
// methods, and neither ever invents a color: every pixel of the result is a pixel of the source.
//
//   smooth  The source is enlarged 8x with Scale2x three times over (a pixel-art scaler: it keeps
//           flat areas flat and turns stair steps into clean diagonals) and the turned picture is
//           read from that, one sample per pixel (RotSprite's idea). Edges and lines come out
//           even at any angle; a detail of a pixel or two can grow, shrink or go.
//   shear   Three shears (Paeth), each moving whole rows or columns by whole pixels, after the
//           nearest quarter turn. Every pixel moves and none is made or lost, so each color
//           keeps its exact count: single-pixel details and dither survive. Edges come out
//           rougher, the more the nearer the angle is to 45°.
//
// A quarter turn (0, 90, 180, 270) is exact with both.
//
// rotatePixels(src, angle, method) -> {x, y, w, h, pixels, mask}
//   src     {w, h, pixels: Uint32Array(w*h), mask: Uint8Array(w*h) | null}; cells outside the
//           mask are not part of the picture
//   angle   degrees, clockwise as seen on screen
//   result  cropped to its cells; x, y are where its top-left corner lies from the source's (the
//           turn is around the source's centre); mask is null when every cell is set
//
// A caller that tries several angles on one source (the dialog) passes the same `cache` object
// each time: the enlarged picture is kept in it.

import { rotate90, bbox, copyRect } from './pixels.js';

export const METHODS = ['smooth', 'shear'];
export const DEFAULT_METHOD = 'smooth';

// Scale2x enlargements for 'smooth': 3 (8x) while the enlarged picture stays under ENLARGED_MAX
// pixels, fewer for a source bigger than that (a whole room): still smoother than none.
const ENLARGED_MAX = 1 << 24;

// -180 < angle <= 180, to a thousandth of a degree.
export function normalizeAngle(angle) {
  let a = Math.round((Number(angle) || 0) * 1000) / 1000 % 360;
  if (a > 180) a -= 360;
  else if (a <= -180) a += 360;
  return a === 0 ? 0 : a; // never -0
}

// Scale2x (EPX): each pixel becomes 2x2; a corner takes the color of its two neighbours when
// they are equal and the pixel sits on a diagonal edge. Outside the picture is transparent.
export function scale2x(src, w, h) {
  const W = w * 2;
  const out = new Uint32Array(W * h * 2);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = src[row + x];
      const up = y > 0 ? src[row - w + x] : 0;
      const down = y < h - 1 ? src[row + w + x] : 0;
      const left = x > 0 ? src[row + x - 1] : 0;
      const right = x < w - 1 ? src[row + x + 1] : 0;
      const o = y * 2 * W + x * 2;
      if (up !== down && left !== right) {
        out[o] = left === up ? left : p;
        out[o + 1] = up === right ? right : p;
        out[o + W] = left === down ? left : p;
        out[o + W + 1] = down === right ? right : p;
      } else {
        out[o] = p; out[o + 1] = p; out[o + W] = p; out[o + W + 1] = p;
      }
    }
  }
  return out;
}

// The picture of src: its pixels with the cells outside the mask transparent.
function picture(src) {
  if (!src.mask) return src.pixels;
  const out = src.pixels.slice();
  for (let i = 0; i < out.length; i++) if (!src.mask[i]) out[i] = 0;
  return out;
}

// {k, pixels}: the picture enlarged k times (kept in cache).
function enlarged(src, cache) {
  if (cache?.enlarged && cache.source === src.pixels && cache.mask === src.mask) return cache.enlarged;
  let pixels = picture(src);
  let k = 1;
  while (k < 8 && src.w * src.h * k * k * 4 <= ENLARGED_MAX) {
    pixels = scale2x(pixels, src.w * k, src.h * k);
    k *= 2;
  }
  const e = { k, pixels };
  if (cache) Object.assign(cache, { enlarged: e, source: src.pixels, mask: src.mask });
  return e;
}

// Crops {w, h, pixels, mask} at (x, y) to its cells; null when it has none.
function cropped(x, y, w, h, pixels, mask) {
  for (let i = 0; i < mask.length; i++) if (pixels[i]) mask[i] = 1;
  const b = bbox(mask, w, h);
  if (!b) return null;
  const m = copyRect(mask, w, h, b);
  return { x: x + b.x, y: y + b.y, w: b.w, h: b.h, pixels: copyRect(pixels, w, h, b), mask: m.indexOf(0) < 0 ? null : m };
}

// A quarter turn, n times clockwise (1..3), placed like the editor's Rotate 90° (Ctrl+R).
function quarterTurns(src, n) {
  let { w, h } = src;
  let pixels = picture(src);
  let mask = src.mask;
  let x = 0;
  let y = 0;
  for (let i = 0; i < n; i++) {
    const r = rotate90(pixels, w, h, true);
    mask = mask ? rotate90(mask, w, h, true).pixels : null;
    x += Math.trunc((w - h) / 2);
    y += Math.trunc((h - w) / 2);
    pixels = r.pixels;
    w = r.w;
    h = r.h;
  }
  return { x, y, w, h, pixels, mask };
}

// One sample per pixel of the turned picture, read from the picture enlarged k times.
function sampled(src, angle, big) {
  const { w, h } = src;
  const rad = angle * Math.PI / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const hw = (Math.abs(w * cos) + Math.abs(h * sin)) / 2;
  const hh = (Math.abs(w * sin) + Math.abs(h * cos)) / 2;
  const x0 = Math.floor(w / 2 - hw);
  const y0 = Math.floor(h / 2 - hh);
  const W = Math.ceil(w / 2 + hw) - x0;
  const H = Math.ceil(h / 2 + hh) - y0;
  const pixels = new Uint32Array(W * H);
  const mask = new Uint8Array(W * H);
  const { k } = big;
  const bw = w * k;
  for (let Y = 0; Y < H; Y++) {
    const dy = Y + y0 + 0.5 - h / 2;
    for (let X = 0; X < W; X++) {
      const dx = X + x0 + 0.5 - w / 2;
      const sx = dx * cos + dy * sin + w / 2;
      const sy = dy * cos - dx * sin + h / 2;
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
      const cell = Math.floor(sy) * w + Math.floor(sx);
      if (!src.mask || src.mask[cell]) mask[Y * W + X] = 1;
      pixels[Y * W + X] = big.pixels[Math.floor(sy * k) * bw + Math.floor(sx * k)];
    }
  }
  return cropped(x0, y0, W, H, pixels, mask);
}

// Moves each row (or column, when columns is set) of a picture by a whole number of pixels:
// row y by round(factor * its distance from the centre line c.y). The centre c = {x, y}, in the
// buffer's coordinates, moves with the buffer. -> {w, h, pixels, mask, c, dx, dy}
function shear(p, factor, columns) {
  const lines = columns ? p.w : p.h;
  const across = columns ? p.h : p.w;
  const centre = columns ? p.c.x : p.c.y;
  const shifts = new Int32Array(lines);
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < lines; i++) {
    const v = factor * (i + 0.5 - centre);
    shifts[i] = Math.sign(v) * Math.round(Math.abs(v)); // halves away from 0, so a mirrored turn is a mirror image
    lo = Math.min(lo, shifts[i]);
    hi = Math.max(hi, shifts[i]);
  }
  const grown = across + hi - lo;
  const w = columns ? p.w : grown;
  const h = columns ? grown : p.h;
  const pixels = new Uint32Array(w * h);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < p.h; y++) {
    for (let x = 0; x < p.w; x++) {
      const i = y * p.w + x;
      if (!p.mask[i]) continue;
      const o = columns ? (y + shifts[x] - lo) * w + x : y * w + x + shifts[y] - lo;
      pixels[o] = p.pixels[i];
      mask[o] = 1;
    }
  }
  return {
    w, h, pixels, mask,
    c: columns ? { x: p.c.x, y: p.c.y - lo } : { x: p.c.x - lo, y: p.c.y },
    dx: p.dx + (columns ? 0 : lo), dy: p.dy + (columns ? lo : 0),
  };
}

// Paeth's three shears for -45..45 degrees; every pixel moves, none is made or lost.
function sheared(src, angle) {
  const rad = angle * Math.PI / 180;
  const a = -Math.tan(rad / 2);
  const b = Math.sin(rad);
  let p = {
    w: src.w, h: src.h, pixels: picture(src), mask: src.mask ?? new Uint8Array(src.w * src.h).fill(1),
    c: { x: src.w / 2, y: src.h / 2 }, dx: 0, dy: 0,
  };
  p = shear(p, a, false);
  p = shear(p, b, true);
  p = shear(p, a, false);
  return cropped(p.dx, p.dy, p.w, p.h, p.pixels, p.mask);
}

export function rotatePixels(src, angle, method = DEFAULT_METHOD, cache = null) {
  const a = normalizeAngle(angle);
  const same = { x: 0, y: 0, w: src.w, h: src.h, pixels: picture(src), mask: src.mask };
  if (a === 0) return same;
  if (a % 90 === 0) return quarterTurns(src, ((a / 90) + 4) % 4);
  if (method === 'shear') {
    // The nearest quarter turn first, then what is left of the angle (at most 45° either way).
    const n = Math.sign(a) * Math.floor(Math.abs(a) / 90 + 0.5 - 1e-9);
    const q = n ? quarterTurns(src, (n + 4) % 4) : same;
    const r = sheared(q, a - n * 90);
    return r ? { ...r, x: q.x + r.x, y: q.y + r.y } : same;
  }
  return sampled(src, a, enlarged(src, cache)) ?? same;
}
