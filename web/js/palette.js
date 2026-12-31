// A palette: Uint32 colors (ImageData byte order), names, ramp helpers.
// Ramps: a palette may start with `count` ramps of `size` colors each, light to dark (the bundled
// tumeric-256.gpl: 50 ramps of 5, Bright, Light, Pivot, Shade, Deep, at 5k..5k+4; its last six
// colors belong to no ramp). The layout is not in the .gpl file: the server names it with the
// palette (the project's setting, for the project palette only), and palette.ramps is {size,
// count}, or null for a palette without ramps. rampStart() is the one rule everything that works
// with ramps reads: the panel's layout, Shade, the gradient's Ramp, Whole ramp in color maps.
// step() moves within a ramp (the Shade tool), cycle() through the whole palette (Ctrl+wheel).

import { rgba, solid, withAlpha, isHalf, percentOf } from './pixels.js';

// Words a ramp's color names may end with (the bundled palette's steps); see rampName.
export const RAMP_STEPS = ['Bright', 'Light', 'Pivot', 'Shade', 'Deep'];

// {size, count} when the first size * count of n colors can be ramps, else null.
function rampLayout(ramps, n) {
  const { size, count } = ramps ?? {};
  const ok = Number.isInteger(size) && Number.isInteger(count) && size >= 2 && count >= 1 && size * count <= n;
  return ok ? { size, count } : null;
}

const unpackRGBA = (c) => ({ r: c & 255, g: (c >>> 8) & 255, b: (c >>> 16) & 255, a: c >>> 24 });
const hex2 = (n) => n.toString(16).padStart(2, '0');
export const toHex = (c) => '#' + hex2(c & 255) + hex2((c >>> 8) & 255) + hex2((c >>> 16) & 255);
export const luminance = (c) => 0.2126 * (c & 255) + 0.7152 * ((c >>> 8) & 255) + 0.0722 * ((c >>> 16) & 255);

export class Palette {
  // json = the /api/palette response: {path, name, colors: [{r, g, b, name}], ramps: {size, count} | null}
  constructor(json) {
    this.path = json.path ?? '';
    this.name = json.name ?? '';
    this.colors = Uint32Array.from(json.colors, (c) => rgba(c.r, c.g, c.b));
    this.ramps = rampLayout(json.ramps, this.colors.length);
    this.names = json.colors.map((c) => c.name ?? '');
    this.index = new Map();
    this.colors.forEach((c, i) => { if (!this.index.has(c)) this.index.set(c, i); });
    this.nearestCache = new Map();
  }

  get size() { return this.colors.length; }

  // Index of a pixel's color, whatever its opacity; -1 for empty pixels and off-palette colors.
  indexOf(color) {
    return color >>> 24 ? this.index.get(solid(color)) ?? -1 : -1;
  }

  nameOf(color) {
    if ((color >>> 24) === 0) return 'Transparent';
    const i = this.indexOf(color);
    const name = i >= 0 ? this.names[i] : `Off-palette ${toHex(color)}`;
    return isHalf(color) ? `${name} (${percentOf(color >>> 24)}%)` : name;
  }

  // Closest palette color by squared RGB distance.
  nearest(r, g, b) {
    const key = (r << 16) | (g << 8) | b;
    let c = this.nearestCache.get(key);
    if (c !== undefined) return c;
    let best = 0;
    let bestD = Infinity;
    for (const p of this.colors) {
      const dr = (p & 255) - r;
      const dg = ((p >>> 8) & 255) - g;
      const db = ((p >>> 16) & 255) - b;
      const d = dr * dr + dg * dg + db * db;
      if (d < bestD) { bestD = d; best = p; if (!d) break; }
    }
    this.nearestCache.set(key, best);
    return best;
  }

  // Snap any RGBA pixel to the palette: the nearest color, with the pixel's own alpha.
  snap(p) {
    if (!(p >>> 24)) return 0;
    return this.indexOf(p) >= 0 ? p : withAlpha(this.nearest(p & 255, (p >>> 8) & 255, (p >>> 16) & 255), p >>> 24);
  }

  snapBuffer(buf) {
    for (let i = 0; i < buf.length; i++) if (buf[i]) buf[i] = this.snap(buf[i]);
    return buf;
  }

  // The index of the first color of the ramp that palette index i is in; -1 for a color outside
  // the ramps (the loose colors after them, any color of a palette without ramps).
  rampStart(i) {
    const r = this.ramps;
    return r && i >= 0 && i < r.size * r.count ? i - (i % r.size) : -1;
  }

  // One step towards the light end (dir -1) or the dark end (dir 1) of the color's ramp. Colors
  // outside a ramp, at the end of their ramp, or transparent come back unchanged. (The alpha stays.)
  step(color, dir) {
    const i = this.indexOf(color);
    const k = this.rampStart(i);
    const j = i + dir;
    return k < 0 || j < k || j >= k + this.ramps.size ? color : withAlpha(this.colors[j], color >>> 24);
  }

  // The previous (dir -1) or next (dir 1) entry in palette order, over all of it and wrapping
  // around (the last one is followed by the first). An off-palette color starts at its nearest
  // palette color, transparent at the first one.
  cycle(color, dir) {
    const n = this.colors.length;
    if (!n) return color;
    const i = this.indexOf(color);
    if (i >= 0) return this.colors[(((i + dir) % n) + n) % n];
    return (color >>> 24) ? this.nearest(color & 255, (color >>> 8) & 255, (color >>> 16) & 255) : this.colors[0];
  }

  // "Palette black-ish" default for the primary color: the darkest ramp color (without ramps:
  // the darkest color).
  defaultPrimary() {
    let best = this.colors[0] ?? rgba(0, 0, 0);
    let bestL = Infinity;
    const n = this.ramps ? this.ramps.size * this.ramps.count : this.colors.length;
    for (let i = 0; i < n; i++) {
      const { r, g, b } = unpackRGBA(this.colors[i]);
      const l = r * 0.299 + g * 0.587 + b * 0.114;
      if (l < bestL) { bestL = l; best = this.colors[i]; }
    }
    return best;
  }
}
