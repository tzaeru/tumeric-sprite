// Pencil and Eraser: the reference implementation of a painting tool.
// Pattern: check ctx.canPaint() in down(), paint through ctx.stamp/ctx.setPixel (which apply
// mask, dither and mirror), keep per-stroke state in the closure, and let the dispatcher handle
// history, flushing and preview cleanup. Dither is a Pencil option only (an eraser that skips
// every other pixel is never what is wanted).

import { registerTool } from './index.js';
import { linePoints } from '../pixels.js';

const HINT = 'Shift-click: straight line from the last point · Shift+Alt-click: snapped to 15° steps · Right button: secondary color · Alt: pick color';

function brushTool({ id, label, eraser, tip, options }) {
  const s = { active: false, color: 0, last: null, pts: [], snapped: null };

  // Pixel-perfect: when the last three stroke points form an L, the corner pixel is put back.
  const paint = (ctx, x, y) => {
    ctx.stamp(x, y, s.color);
    if (!(ctx.opts.pixelPerfect && ctx.opts.size === 1)) return;
    s.pts.push([x, y]);
    if (s.pts.length >= 3) {
      const [a, b, c] = s.pts.slice(-3);
      const corner = (a[0] === b[0] || a[1] === b[1]) && (c[0] === b[0] || c[1] === b[1]) && a[0] !== c[0] && a[1] !== c[1];
      if (corner) {
        ctx.restorePixel(b[0], b[1]);
        s.pts.splice(s.pts.length - 2, 1);
      }
    }
    if (s.pts.length > 3) s.pts.shift();
  };

  const paintTo = (ctx, p) => {
    const pts = linePoints(s.last.x, s.last.y, p.x, p.y);
    for (let i = 1; i < pts.length; i++) paint(ctx, pts[i][0], pts[i][1]);
    s.last = { x: p.x, y: p.y };
  };

  registerTool({
    id, label, tip,
    brush: true,
    altPick: true,
    shiftLines: true,
    options,
    hint: HINT,

    down(ctx, p) {
      s.active = false;
      ctx.clearPreview();
      if (!ctx.canPaint()) return;
      if (eraser && !ctx.cel()) {
        ctx.status(`The ${ctx.editor.side === 'proposal' ? 'proposal' : 'layer'} is empty in this frame — nothing to erase`);
        return;
      }
      s.active = true;
      s.color = eraser ? 0 : ctx.color;
      s.pts = [];
      s.snapped = ctx.snappedLineEnd(p);
      if (p.shift && ctx.lastPoint) {
        s.last = ctx.lastPoint;
        paint(ctx, s.last.x, s.last.y);
        paintTo(ctx, s.snapped ?? p);
      } else {
        s.last = { x: p.x, y: p.y };
        paint(ctx, p.x, p.y);
      }
    },

    // A snapped line ends where it snapped: dragging on would join it to the pointer.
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

    // Holding Shift previews the straight line a click would draw (with Alt, the snapped one).
    hover(ctx, p) {
      ctx.clearPreview();
      if (eraser || !p?.shift || !ctx.lastPoint || !ctx.color || !ctx.canPaint(true)) return;
      ctx.previewShiftClick(p, ctx.color);
    },
  });
}

brushTool({
  id: 'pencil', label: 'Pencil', eraser: false, tip: 'Draw pixels; right button paints the secondary color',
  options: ['size', 'shape', 'pixelPerfect', 'mirror', 'dither'],
});
brushTool({
  id: 'eraser', label: 'Eraser', eraser: true, tip: 'Erase pixels to transparent',
  options: ['size', 'shape', 'pixelPerfect', 'mirror'],
});
