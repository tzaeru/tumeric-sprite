// Shade: left button moves pixels one step lighter along their ramp of the palette (in the
// bundled palette Deep -> Shade -> Pivot -> Light -> Bright), right button one step darker. Pixels
// outside a ramp, at the end of their ramp or transparent stay as they are, and each pixel moves
// at most one step per stroke (the step is always taken from the pixel as it was when the stroke
// started). A palette without ramps (palette.js) has no Shade tool.

import { registerTool } from './index.js';
import { linePoints, rgba } from '../pixels.js';

// One step from the stroke's original color; null = leave the pixel alone.
function shadeOnce(palette, original, dir) {
  if (!original) return null;
  const c = palette.step(original, dir);
  return c === original ? null : c;
}

const s = { active: false, dir: -1, last: null, snapped: null };

function paintTo(ctx, p) {
  const color = (x, y) => shadeOnce(ctx.palette, ctx.original(x, y), s.dir);
  for (const [x, y] of linePoints(s.last.x, s.last.y, p.x, p.y)) ctx.stamp(x, y, color);
  s.last = { x: p.x, y: p.y };
}

registerTool({
  id: 'shade',
  label: 'Shade',
  tip: 'Lighten (left) or darken (right) along the color ramp',
  hint: (editor) => `Left: one step lighter · Right: one step darker · along each color's ${editor.palette?.ramps?.size ?? ''}-step ramp, once per stroke · Shift-click: line · Shift+Alt-click: snapped to 15° steps · Alt: pick color`,
  unavailable: (editor) => (editor.palette?.ramps ? '' : 'Shade steps a color along its ramp, and this palette has no ramps'),
  brush: true,
  altPick: true,
  shiftLines: true,
  options: ['size', 'shape', 'mirror'],

  down(ctx, p) {
    s.active = false;
    if (!ctx.canPaint()) return;
    if (!ctx.cel()) {
      ctx.status(`The ${ctx.editor.side === 'proposal' ? 'proposal' : 'layer'} is empty in this frame — nothing to shade`);
      return;
    }
    s.active = true;
    s.dir = ctx.button === 2 ? 1 : -1;
    ctx.drawing();
    s.last = p.shift && ctx.lastPoint ? ctx.lastPoint : { x: p.x, y: p.y };
    s.snapped = ctx.snappedLineEnd(p);
    paintTo(ctx, s.snapped ?? p);
  },

  move(ctx, p) {
    if (s.active && !s.snapped) paintTo(ctx, p);
  },

  up(ctx) {
    if (s.active) ctx.lastPoint = s.last;
    s.active = false;
  },

  cancel() {
    s.active = false;
  },

  // Shift held: a light veil over the straight stroke a click would make (with Alt, the snapped one).
  hover(ctx, p) {
    ctx.clearPreview();
    if (!p?.shift || !ctx.lastPoint || !ctx.canPaint(true)) return;
    ctx.previewShiftClick(p, rgba(255, 255, 255, 90));
  },
});
