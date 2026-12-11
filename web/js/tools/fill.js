// Fill: the clicked color region (4-way contiguous, or every pixel of that color in the drawing)
// becomes the button's color. "Edges from all visible layers" (sampleMerged) finds the region in
// what is visible instead of the current drawing; the fill itself always goes into the current
// drawing. The selection mask both limits and bounds the fill, and dither paints every other pixel.

import { registerTool } from './index.js';
import { floodFill } from '../pixels.js';
import { compositeFrame } from '../doc.js';
import { viewProposals } from '../proposal.js';
import { plural } from '../util.js';

// The region a click at (x, y) fills: Uint8Array(w*h) of 1s (the Gradient tool's area too).
export function fillRegion(ctx, x, y) {
  const W = ctx.doc.width;
  const H = ctx.doc.height;
  const cel = ctx.cel();
  const src = ctx.opts.sampleMerged
    ? compositeFrame(ctx.doc, ctx.frame, { mode: 'view', proposals: viewProposals(ctx.editor) })
    : cel ? cel.pixels : new Uint32Array(W * H);
  return floodFill(src, W, H, x, y, { contiguous: ctx.opts.contiguous, mask: ctx.mask });
}

registerTool({
  id: 'fill',
  label: 'Fill',
  tip: 'Fill an area of one color',
  hint: 'Click to fill · Contiguous off: that color everywhere in the drawing · Right button: secondary color · Alt: pick color',
  altPick: true,
  options: ['contiguous', 'sampleMerged', 'dither'],

  down(ctx, p) {
    if (!ctx.canPaint()) return;
    const W = ctx.doc.width;
    if (!ctx.doc.contains(p.x, p.y)) return;
    if (ctx.mask && !ctx.mask[p.y * W + p.x]) {
      ctx.status('Click inside the selection to fill (Ctrl+D deselects)');
      return;
    }
    const color = ctx.color;
    const name = ctx.palette.nameOf(color);
    if (!ctx.opts.sampleMerged && ctx.getPixel(p.x, p.y) === color) {
      ctx.status(`This area is already ${name}`);
      return;
    }
    const region = fillRegion(ctx, p.x, p.y);
    let n = 0;
    for (let i = 0; i < region.length; i++) {
      if (!region[i]) continue;
      const x = i % W;
      const y = (i / W) | 0;
      const old = ctx.getPixel(x, y);
      ctx.setPixel(x, y, color);
      if (ctx.getPixel(x, y) !== old) n++;
    }
    ctx.status(`Filled ${plural(n, 'pixel')} with ${name}`);
  },
});
