// Color variants: the same drawing with some palette colors swapped (a red and a blue door).
// doc.variants = [{name, map: {'57': 167, ...}}]: palette index -> palette index, as in the file;
// a color the map leaves out stays as it is. The export writes each variant's own files,
// <name>@<variant> (spritelib/godot.py); the editor only previews them: editor.variant is the
// variant the canvas and the preview show (null: the drawing itself), drawn through variantLut.
// Drawing always edits the drawing's own pixels.

export const VARIANT_NAME_RE = /^[a-z0-9_-]+$/;
export const VARIANT_SEP = '@';
export const MAX_VARIANTS = 64;

// The palette indices of i's ramp, or null (a color outside the ramps, a palette without ramps).
export function rampOf(palette, i) {
  const k = palette.rampStart(i);
  return k < 0 ? null : Array.from({ length: palette.ramps.size }, (_, j) => k + j);
}

// A copy of map with palette color `from` going to `to` (from === to: it keeps its color). With
// ramp, every step of from's ramp goes to the step of to's ramp as far along (clicking a darker
// step shifts them all darker, the ends staying at the ends); without ramps, just the one color.
export function withSwap(map, palette, from, to, ramp = false) {
  const out = { ...map };
  const a = ramp ? rampOf(palette, from) : null;
  const b = ramp ? rampOf(palette, to) : null;
  const pairs = a && b
    ? a.map((x, k) => [x, b[Math.min(b.length - 1, Math.max(0, k + (to - b[0]) - (from - a[0])))]])
    : [[from, to]];
  for (const [x, y] of pairs) {
    if (x === y) delete out[x];
    else out[x] = y;
  }
  return out;
}

// What a palette color shows as in a variant: its index (itself when the map leaves it out).
export const mappedIndex = (variant, i) => (variant?.map && i in variant.map ? variant.map[i] : i);

// {pixel value: pixel value} for a variant over the palette, or null when it swaps nothing.
export function variantLut(palette, variant) {
  if (!palette || !variant) return null;
  const lut = new Map();
  for (const [a, b] of Object.entries(variant.map ?? {})) {
    const from = palette.colors[Number(a)];
    const to = palette.colors[b];
    if (from !== undefined && to !== undefined && from !== to) lut.set(from, to);
  }
  return lut.size ? lut : null;
}

// Swaps the colors of lut in the rect r of a w-wide pixel buffer, in place.
export function recolorRect(buf, w, r, lut) {
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let i = y * w + r.x, e = i + r.w; i < e; i++) {
      const p = buf[i];
      if (p) {
        const q = lut.get(p);
        if (q !== undefined) buf[i] = q;
      }
    }
  }
}

// The lut of the variant the editor shows, or null (none, or one an undo took away).
export function shownLut(editor) {
  const v = editor.variant;
  return v && editor.doc?.variants?.includes(v) ? variantLut(editor.palette, v) : null;
}

// Why a variant name cannot be used, or '' (others: the names of the other variants).
export function variantNameProblem(name, others) {
  if (!name) return 'Give it a name';
  if (!VARIANT_NAME_RE.test(name)) return 'Only a-z, 0-9, - and _';
  if (others.includes(name)) return `There is already a variant called “${name}”`;
  return '';
}

// A name no variant has yet: variant-1, variant-2…
export function newVariantName(names) {
  for (let n = 1; ; n++) if (!names.includes(`variant-${n}`)) return `variant-${n}`;
}

// Copies for history and drafts (the map is the only nested part).
export const copyVariant = (v) => ({ name: v.name, map: { ...v.map } });
