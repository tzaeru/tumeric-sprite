// Line, Rectangle and Ellipse. Drag from one corner (or end) to the other; the shape shows in the
// view's preview buffer while dragging and is painted on release, through ctx.setPixel so the
// selection mask and mirror apply. Shift snaps lines to 0/45/90 degrees and clean 2:1
// slopes, and makes rectangles square and ellipses round. Alt pressed during the drag grows the
// shape from its centre; Alt held when pressing is the temporary eyedropper, as with every paint tool.

import { registerTool } from './index.js';
import { line, stamp, rectangle, ellipse, snapLine, rgba, Bounds } from '../pixels.js';

// ---------- geometry (exported for tests) ----------
function lineEnd(start, p, snap) {
  return snap ? snapLine(start.x, start.y, p.x, p.y) : { x: p.x, y: p.y };
}

// Corner points {x0, y0, x1, y1} of a rectangle / ellipse box dragged from start to p.
export function shapeBox(start, p, { square = false, centre = false } = {}) {
  let dx = p.x - start.x;
  let dy = p.y - start.y;
  if (square) {
    const m = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * m;
    dy = Math.sign(dy || 1) * m;
  }
  if (centre) return { x0: start.x - dx, y0: start.y - dy, x1: start.x + dx, y1: start.y + dy };
  return { x0: start.x, y0: start.y, x1: start.x + dx, y1: start.y + dy };
}

const norm = (b) => ({ x0: Math.min(b.x0, b.x1), y0: Math.min(b.y0, b.y1), x1: Math.max(b.x0, b.x1), y1: Math.max(b.y0, b.y1) });

// Outline t pixels thick, drawn inside the box (or filled).
export function rectPixels(box, filled, t, plot) {
  const b = norm(box);
  if (filled) return rectangle(b.x0, b.y0, b.x1, b.y1, true, plot);
  for (let k = 0; k < t && b.x0 + k <= b.x1 - k && b.y0 + k <= b.y1 - k; k++) {
    rectangle(b.x0 + k, b.y0 + k, b.x1 - k, b.y1 - k, false, plot);
  }
}

// 1 px outlines use the clean pixel-art ellipse; thicker ones are the filled ellipse minus the
// filled ellipse inset by t.
export function ellipsePixels(box, filled, t, plot) {
  const b = norm(box);
  if (filled || t <= 1) return ellipse(b.x0, b.y0, b.x1, b.y1, filled, plot);
  const w = b.x1 - b.x0 + 1;
  const h = b.y1 - b.y0 + 1;
  const m = new Uint8Array(w * h);
  ellipse(b.x0, b.y0, b.x1, b.y1, true, (x, y) => { m[(y - b.y0) * w + (x - b.x0)] = 1; });
  if (b.x1 - b.x0 >= 2 * t && b.y1 - b.y0 >= 2 * t) {
    ellipse(b.x0 + t, b.y0 + t, b.x1 - t, b.y1 - t, true, (x, y) => { m[(y - b.y0) * w + (x - b.x0)] = 0; });
  }
  for (let i = 0; i < m.length; i++) if (m[i]) plot(b.x0 + (i % w), b.y0 + ((i / w) | 0));
}

// ---------- preview ----------
// Transparent (erasing) shapes preview as a light veil, since nothing else would show.
export const ERASE_PREVIEW = rgba(255, 255, 255, 110);

// A plot function that writes what ctx.setPixel would paint into the preview buffer.
function previewSink(ctx, color) {
  const W = ctx.doc.width;
  const buf = ctx.preview;
  const mask = ctx.mask;
  const mirror = ctx.tool.options.includes('mirror') && ctx.opts.mirror;
  const c = color || ERASE_PREVIEW;
  const bounds = new Bounds();
  const put = (x, y) => {
    if (!ctx.doc.contains(x, y)) return;
    const i = y * W + x;
    if (mask && !mask[i]) return;
    buf[i] = c;
    bounds.add(x, y);
  };
  return {
    plot(x, y) {
      put(x, y);
      if (mirror && W - 1 - x !== x) put(W - 1 - x, y);
    },
    rect: () => bounds.rect(),
  };
}

// ---------- tools ----------
function shapeTool({ id, label, tip, hint, options, brush = false, draw, describe }) {
  const s = { active: false, start: null, color: 0 };

  const preview = (ctx, p) => {
    ctx.clearPreview();
    const sink = previewSink(ctx, s.color);
    draw(ctx, s.start, p, sink.plot);
    const r = sink.rect();
    if (r) ctx.redraw(r);
    ctx.status(describe(s.start, p));
  };

  registerTool({
    id, label, tip, hint, options, brush,
    altPick: true,
    liveModifiers: true,

    down(ctx, p) {
      s.active = false;
      ctx.clearPreview();
      if (!ctx.canPaint()) return;
      s.active = true;
      s.color = ctx.color;
      s.start = { x: p.x, y: p.y };
      preview(ctx, p);
    },

    move(ctx, p) {
      if (s.active) preview(ctx, p);
    },

    up(ctx, p) {
      if (!s.active) return;
      s.active = false;
      ctx.clearPreview();
      draw(ctx, s.start, p, (x, y) => ctx.setPixel(x, y, s.color));
      if (id === 'line') ctx.lastPoint = lineEnd(s.start, p, p.shift); // Pencil Shift-click continues here
    },

    cancel() {
      s.active = false;
    },
  });
}

const boxText = (b) => {
  const n = norm(b);
  return `${n.x1 - n.x0 + 1}×${n.y1 - n.y0 + 1} at ${n.x0}, ${n.y0}`;
};

shapeTool({
  id: 'line',
  label: 'Line',
  tip: 'Straight lines; Shift snaps to clean pixel-art angles',
  hint: 'Drag to draw · Shift: 0/45/90° and 2:1 slopes · Right button: secondary color · Alt (before pressing): pick color',
  options: ['size', 'shape', 'mirror'],
  brush: true,
  draw(ctx, a, p, plot) {
    const e = lineEnd(a, p, p.shift);
    const b = ctx.brush;
    line(a.x, a.y, e.x, e.y, (x, y) => stamp(x, y, b, plot));
  },
  describe(a, p) {
    const e = lineEnd(a, p, p.shift);
    return `Line ${e.x - a.x}, ${e.y - a.y}${p.shift ? ' (snapped)' : ''}`;
  },
});

function boxTool(id, label, tip, pixels) {
  const box = (a, p) => shapeBox(a, p, { square: p.shift, centre: p.alt });
  shapeTool({
    id, label, tip,
    hint: 'Drag corner to corner · Shift: square / circle · Alt during the drag: from the centre · Alt before pressing: pick color · Right button: secondary color',
    options: ['filled', 'size', 'mirror'],
    draw: (ctx, a, p, plot) => pixels(box(a, p), ctx.opts.filled, ctx.opts.size, plot),
    describe: (a, p) => `${label} ${boxText(box(a, p))}`,
  });
}

boxTool('rect', 'Rectangle', 'Rectangles, outlined or filled', rectPixels);
boxTool('ellipse', 'Ellipse', 'Ellipses and circles, outlined or filled', ellipsePixels);
