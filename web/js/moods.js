// A game's moods (night, dusk, a memory), for a project that keeps them (project.moods):
// <moods.dir>/<name>.json = {"map": {"#rrggbb": "#rrggbb"}}, which the game uses to draw a room's
// colors as others, by exact color. A room's light mask (its Light layer, exported as light.png)
// keeps the colors where it is lit. The editor previews a mood with this rule, the one the game's
// shader is expected to follow, so what the canvas shows is what Godot draws:
//
//   step = (BAYER4[y % 4][x % 4] + 0.5) / 16          x, y in room (canvas) pixels
//   lit  = step < light alpha (0..1)                    lit pixels keep their colors
//   else the color is mapped when step <= progress     progress: 0 -> 1 while a mood dithers in
//
// Moods are files of the game, not of the sprite: ui/moods.js reads and writes them through the
// server. editor.mood = {name, map, lut, progress} is the one the canvas shows (view state).

import { toHex } from './palette.js';

export const BAYER4 = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
export const MOOD_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HEX_RE = /^#[0-9a-f]{6}$/;

// The dither threshold of a pixel, as the shader's BAYER[cell.y * 4 + cell.x].
export const ditherStep = (x, y) => (BAYER4[y & 3][x & 3] + 0.5) / 16;

// Whether a pixel with light alpha a (0-255) keeps its colors.
export const isLit = (x, y, a) => ditherStep(x, y) < a / 255;

// '#rrggbb' of a pixel value (r | g << 8 | b << 16 | a << 24), and back (opaque).
export const hexOf = toHex;
export function pixelOf(hex) {
  const n = parseInt(hex.slice(1), 16);
  return (((n >> 16) & 255) | (((n >> 8) & 255) << 8) | ((n & 255) << 16) | 0xff000000) >>> 0;
}

// {rgb: rgb} (24-bit, the pixel value without alpha) for a mood's map, or null when it maps nothing.
export function moodLut(map) {
  const lut = new Map();
  for (const [a, b] of Object.entries(map ?? {})) {
    if (!HEX_RE.test(a) || !HEX_RE.test(b) || a === b) continue;
    lut.set(pixelOf(a) & 0xffffff, pixelOf(b) & 0xffffff);
  }
  return lut.size ? lut : null;
}

// Draws the rect r of a w-wide pixel buffer through a mood, in place. light: the Light layer's
// pixels (canvas-sized, w wide) or null; progress: how far the mood has dithered in.
export function applyMood(buf, w, r, lut, light = null, progress = 1) {
  for (let y = r.y; y < r.y + r.h; y++) {
    const row = BAYER4[y & 3];
    for (let x = r.x, i = y * w + r.x; x < r.x + r.w; x++, i++) {
      const p = buf[i];
      if (!p) continue;
      const step = (row[x & 3] + 0.5) / 16;
      if (step > progress || (light && step < (light[i] >>> 24) / 255)) continue;
      const q = lut.get(p & 0xffffff);
      if (q !== undefined) buf[i] = ((p & 0xff000000) | q) >>> 0;
    }
  }
}

// What the canvas shows through, for frame f: {lut, light, progress}, or null (no mood shown).
export function shownMood(editor, f = editor.frame) {
  const m = editor.mood;
  const doc = editor.doc;
  if (!m?.lut || !doc) return null;
  const layer = doc.layers.find((l) => l.light);
  return { lut: m.lut, light: layer?.cels[f]?.pixels ?? null, progress: m.progress ?? 1 };
}

// A mood's map seen through a palette: {map: {index: index}} for the colors that are palette colors
// on both sides (the color-map editor's form, a variant's), and {extra: {hex: hex}} for the rest,
// kept as they are.
export function indexMapOf(hexMap, palette) {
  const map = {};
  const extra = {};
  for (const [a, b] of Object.entries(hexMap ?? {})) {
    const i = palette.indexOf(pixelOf(a));
    const j = palette.indexOf(pixelOf(b));
    if (i >= 0 && j >= 0) map[i] = j;
    else extra[a] = b;
  }
  return { map, extra };
}

// The file's map again: the palette part in palette order, then the rest; colors that stay are left out.
export function hexMapOf(map, extra, palette) {
  const out = {};
  for (const i of Object.keys(map).map(Number).sort((a, b) => a - b)) {
    const a = hexOf(palette.colors[i]);
    const b = hexOf(palette.colors[map[i]]);
    if (a !== b) out[a] = b;
  }
  for (const [a, b] of Object.entries(extra ?? {})) if (!(a in out) && a !== b) out[a] = b;
  return out;
}

// Why a mood name cannot be used, or '' (others: the other moods' names).
export function moodNameProblem(name, others = []) {
  if (!name) return 'Give it a name';
  if (!MOOD_NAME_RE.test(name)) return 'Only a-z, 0-9, - and _ (starting with a letter or digit)';
  if (others.includes(name)) return `There is already a mood called “${name}”`;
  return '';
}

// A name no mood has yet: night, dusk, then mood-1, mood-2…
export function newMoodName(names) {
  for (const n of ['night', 'dusk']) if (!names.includes(n)) return n;
  for (let n = 1; ; n++) if (!names.includes(`mood-${n}`)) return `mood-${n}`;
}
