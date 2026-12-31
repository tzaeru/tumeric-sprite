// Gradient: drag from where the primary color starts to where the secondary ends (the right
// button swaps them). It paints the selection, or else the area a Fill click at the start would
// fill (Contiguous and "Edges from all visible layers" as in Fill). Every pixel gets one of the
// gradient's colors (at the opacity set for painting), never a blend: an ordered dither decides
// which, fixed to canvas coordinates so gradients side by side line up. Where one of the two is
// transparent, Fade steps through the other's opacity (soft shadows, glows). Ramp steps through the palette swatches
// between the two colors when both are in one ramp. Linear runs along the drag; Radial has its
// centre at the start and the drag as radius. Shift snaps the drag like the Line tool.

import { registerTool, registerOption } from './index.js';
import { fillRegion } from './fill.js';
import { bbox, snapLine, withAlpha, VEIL } from '../pixels.js';
import { plural } from '../util.js';

// ---------- the gradient (gradientColor and rampRun exported for tests) ----------
const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const BAYER2 = [0, 2, 3, 1];

// Where between the colors a fraction f takes the next one, per canvas pixel (0..1).
const THRESHOLD = {
  bayer4: (x, y) => (BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16,
  bayer2: (x, y) => (BAYER2[(y & 1) * 2 + (x & 1)] + 0.5) / 4,
};

// 0 at the start of the drag, 1 at its end and beyond; null for a drag of no length.
function gradientPosition(g, x, y) {
  const dx = g.to.x - g.from.x;
  const dy = g.to.y - g.from.y;
  const len2 = dx * dx + dy * dy;
  if (!len2) return null;
  const px = x - g.from.x;
  const py = y - g.from.y;
  const t = g.shape === 'radial' ? Math.sqrt((px * px + py * py) / len2) : (px * dx + py * dy) / len2;
  return Math.min(1, Math.max(0, t));
}

// The color at canvas pixel (x, y). g = {shape: 'linear' | 'radial', dither: 'bayer4' | 'bayer2'
// | 'checker' | 'none', from, to: {x, y}, colors: [start, ..., end] (two or more)}.
// checker: equal solid bands with a 50% checkerboard band between each pair; none: equal solid
// bands (two colors: a hard edge halfway); bayer: ordered dither between neighbouring colors.
export function gradientColor(g, x, y) {
  const c = g.colors;
  const n = c.length;
  const t = gradientPosition(g, x, y) ?? 0;
  if (g.dither === 'none') return c[Math.min(n - 1, Math.floor(t * n))];
  if (g.dither === 'checker') {
    const band = Math.min(2 * n - 2, Math.floor(t * (2 * n - 1)));
    const k = band >> 1;
    return band & 1 && (x + y) & 1 ? c[k + 1] : c[k];
  }
  const s = t * (n - 1);
  const k = Math.min(n - 2, Math.floor(s));
  return s - k > THRESHOLD[g.dither](x, y) ? c[k + 1] : c[k];
}

// The swatches from a to b along their ramp (both ends included), or null when the two are not
// in one ramp of the palette (or are the same color).
export function rampRun(palette, a, b) {
  const i = palette.indexOf(a);
  const j = palette.indexOf(b);
  const ramp = palette.rampStart(i);
  if (i === j || ramp < 0 || ramp !== palette.rampStart(j)) return null;
  const d = Math.sign(j - i);
  return Array.from({ length: Math.abs(j - i) + 1 }, (_, k) => palette.colors[i + d * k]);
}

// How a color fades out: itself at 100%, 87.5% ... 12.5% of its opacity, then nothing.
export const FADE_STEPS = 8;
export const fadeRun = (color) => Array.from({ length: FADE_STEPS + 1 }, (_, k) => withAlpha(color, Math.round((color >>> 24) * (1 - k / FADE_STEPS))));

// ---------- options ----------
registerOption('gradShape', {
  type: 'choice', label: 'Shape', default: 'linear',
  title: 'Linear: along the drag · Radial: around the start, the drag is the radius',
  choices: [{ value: 'linear', label: 'Linear' }, { value: 'radial', label: 'Radial' }],
});

const DITHERS = [
  { value: 'bayer4', label: 'Bayer 4×4' },
  { value: 'bayer2', label: 'Bayer 2×2' },
  { value: 'checker', label: 'Checker steps' },
  { value: 'none', label: 'None' },
];
registerOption('gradDither', {
  type: 'choice', label: 'Dither', default: 'bayer4', choices: DITHERS,
  title: 'Bayer 4×4: smooth · Bayer 2×2: coarser · Checker steps: solid bands with a checkerboard between · None: a hard edge',
});

registerOption('gradRamp', {
  type: 'bool', label: 'Ramp', default: false,
  title: 'With both colors in one ramp of the palette: also paint the colors between them',
  enabled: (opts, editor) => !!editor.palette?.ramps,
  disabledTitle: 'This palette has no ramps, so a gradient has only its two colors',
});

registerOption('gradFade', {
  type: 'bool', label: 'Fade', default: false,
  title: 'With one of the two colors transparent: fade the other out in steps of opacity (Dither None: even bands)',
});

// ---------- tool ----------
const s = { active: false, from: null, colors: null, region: null, rect: null, ramp: null, wantsRamp: false };

// The gradient a drag to p describes, or null while it has no length.
function gradientTo(ctx, p) {
  const to = p.shift ? snapLine(s.from.x, s.from.y, p.x, p.y) : { x: p.x, y: p.y };
  if (to.x === s.from.x && to.y === s.from.y) return null;
  return { shape: ctx.opts.gradShape, dither: ctx.opts.gradDither, from: s.from, to, colors: s.colors };
}

function describe(g) {
  const dx = g.to.x - g.from.x;
  const dy = g.to.y - g.from.y;
  const what = g.shape === 'radial' ? `Radial gradient, radius ${Math.round(Math.hypot(dx, dy))}` : `Gradient ${dx}, ${dy}`;
  const dither = DITHERS.find((d) => d.value === g.dither)?.label ?? g.dither;
  const colors = g.colors.length === FADE_STEPS + 1 && !g.colors.every((c) => c) ? 'fading out' : plural(g.colors.length, 'color');
  return `${what} · ${dither} · ${colors}`;
}

const START_HINT = 'Drag from where the first color starts to where the second ends';

// Each pixel of the area, with its gradient color.
function eachPixel(ctx, g, fn) {
  const W = ctx.doc.width;
  const r = s.rect;
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) if (s.region[y * W + x]) fn(x, y, gradientColor(g, x, y));
  }
}

function preview(ctx, p) {
  ctx.clearPreview();
  const g = gradientTo(ctx, p);
  if (!g) {
    ctx.status(START_HINT);
    return;
  }
  const buf = ctx.preview;
  const W = ctx.doc.width;
  eachPixel(ctx, g, (x, y, c) => { buf[y * W + x] = c || VEIL; });
  ctx.redraw(s.rect);
  ctx.status(describe(g));
}

registerTool({
  id: 'gradient',
  label: 'Gradient',
  tip: 'Dithered gradient from the primary to the secondary color',
  hint: 'Drag from the primary color to the secondary · Paints the selection, or the area under the start · Shift: 0/45/90° and 2:1 slopes · Right button: colors swapped · Alt before pressing: pick color',
  altPick: true,
  liveModifiers: true,
  options: ['gradShape', 'gradDither', 'gradRamp', 'gradFade', 'contiguous', 'sampleMerged'],

  down(ctx, p) {
    s.active = false;
    ctx.clearPreview();
    if (!ctx.canPaint()) return;
    const W = ctx.doc.width;
    const H = ctx.doc.height;
    if (!ctx.mask && !ctx.doc.contains(p.x, p.y)) {
      ctx.status('Start the drag on the area to paint, or select one first');
      return;
    }
    s.region = ctx.mask ?? fillRegion(ctx, p.x, p.y);
    s.rect = bbox(s.region, W, H);
    if (!s.rect) return;
    const ed = ctx.editor;
    const [a, b] = ctx.button === 2 ? [ed.secondary, ed.primary] : [ed.primary, ed.secondary];
    s.wantsRamp = !!(ctx.opts.gradRamp && ctx.palette.ramps);
    s.ramp = s.wantsRamp ? rampRun(ctx.palette, a, b) : null;
    s.colors = (s.ramp ?? [a, b]).map((c) => withAlpha(c, ed.paintAlpha));
    if (ctx.opts.gradFade && !a !== !b) s.colors = a ? fadeRun(s.colors[0]) : fadeRun(s.colors[1]).reverse();
    s.from = { x: p.x, y: p.y };
    s.active = true;
    preview(ctx, p);
  },

  move(ctx, p) {
    if (s.active) preview(ctx, p);
  },

  up(ctx, p) {
    if (!s.active) return;
    s.active = false;
    ctx.clearPreview();
    const g = gradientTo(ctx, p);
    if (!g) {
      ctx.status(START_HINT);
      return;
    }
    let n = 0;
    eachPixel(ctx, g, (x, y, c) => {
      const old = ctx.getPixel(x, y);
      ctx.setPixel(x, y, c);
      if (ctx.getPixel(x, y) !== old) n++;
    });
    const noRamp = s.wantsRamp && !s.ramp && s.colors[0] !== s.colors[1] ? ' (Ramp: the two colors are not in one ramp, so only they are used)' : '';
    ctx.status(`${describe(g)} · ${plural(n, 'pixel')} changed${noRamp}`);
  },

  cancel() {
    s.active = false;
  },
});
