// Transparency: a brush that changes how opaque pixels are and leaves their colors alone. The left
// button gives them the opacity set for painting (the palette panel's slider), the right button makes
// them solid again. Empty pixels stay empty. Edit › Transparency… does it to many pixels at once.

import { registerTool, registerOption } from './index.js';
import { linePoints, withAlpha, percentOf, VEIL } from '../pixels.js';
import { opacitySlider } from '../ui/opacity-slider.js';

registerOption('paintOpacity', { type: 'custom', label: 'Opacity', render: (editor) => opacitySlider(editor) });

const s = { active: false, alpha: 255, last: null, snapped: null };

function paintTo(ctx, p) {
  for (const [x, y] of linePoints(s.last.x, s.last.y, p.x, p.y)) ctx.stamp(x, y, (px, py, old) => withAlpha(old, s.alpha));
  s.last = { x: p.x, y: p.y };
}

registerTool({
  id: 'opacity',
  label: 'Transparency',
  tip: 'Make drawn pixels see-through, keeping their colors; right button: solid again',
  hint: 'Left: this opacity · Right: solid · Shift-click: line · Alt: pick',
  brush: true,
  altPick: true,
  shiftLines: true,
  options: ['paintOpacity', 'size', 'shape', 'mirror', 'dither'],

  down(ctx, p) {
    s.active = false;
    if (!ctx.canPaint()) return;
    if (!ctx.cel()) {
      ctx.status(`The ${ctx.editor.side === 'proposal' ? 'proposal' : 'layer'} is empty in this frame — nothing to make transparent`);
      return;
    }
    s.active = true;
    s.alpha = ctx.button === 2 ? 255 : ctx.editor.paintAlpha;
    s.last = p.shift && ctx.lastPoint ? ctx.lastPoint : { x: p.x, y: p.y };
    s.snapped = ctx.snappedLineEnd(p);
    paintTo(ctx, s.snapped ?? p);
    ctx.status(s.alpha === 255 && ctx.button !== 2
      ? 'Opacity is 100%, which makes pixels solid — lower it first'
      : `Setting pixels to ${percentOf(s.alpha)}% opacity`);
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

  // Shift held: a light veil over the straight stroke a click would make.
  hover(ctx, p) {
    ctx.clearPreview();
    if (!p?.shift || !ctx.lastPoint || !ctx.canPaint(true)) return;
    ctx.previewShiftClick(p, VEIL);
  },
});
