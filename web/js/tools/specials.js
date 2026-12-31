// Special values: a click opens what a pixel holds (ui/specials.js), Shift+click or a drag puts the
// value given last on more pixels, the right button takes a pixel's values away. The values belong to
// the current layer's drawing, on its proposal side too; the pixels stay as they are.

import { registerTool, layerProblem } from './index.js';
import * as specials from '../specials.js';
import { linePoints } from '../pixels.js';
import { plural } from '../util.js';
import { editPixel, lastValue, put } from '../ui/specials.js';

const s = { mode: null, start: null, last: null, count: 0 };

// Puts the last value on a pixel, or takes the pixel's values away.
function apply(ctx, x, y) {
  const ed = ctx.editor;
  if (!ctx.doc.contains(x, y) || (ctx.mask && !ctx.mask[y * ctx.doc.width + x])) return;
  const had = specials.at(ed.currentCel()?.specials ?? specials.NONE, x, y);
  if (s.mode === 'clear') {
    for (const [, , key] of had) put(ed, x, y, key, undefined);
    s.count += had.length;
  } else {
    const { key, value } = lastValue();
    if (put(ed, x, y, key, value)) s.count++;
  }
}

function applyTo(ctx, p) {
  for (const [x, y] of linePoints(s.last.x, s.last.y, p.x, p.y)) apply(ctx, x, y);
  s.last = { x: p.x, y: p.y };
}

registerTool({
  id: 'specials',
  label: 'Special values',
  tip: 'Tell the game about a pixel: “sparks fly from here”, “door = cellar”',
  hint: 'Click a pixel: see and change its values · Shift+click or drag: the last value again · Right button: take its values away',
  cursor: 'crosshair',
  brush: true,

  down(ctx, p) {
    s.mode = null;
    if (!ctx.doc.contains(p.x, p.y)) return;
    const why = layerProblem(ctx.editor.currentLayer(), 'give its pixels special values');
    if (why) {
      ctx.status(why, 'warn');
      return;
    }
    s.start = s.last = { x: p.x, y: p.y };
    s.count = 0;
    s.mode = ctx.button === 2 ? 'clear' : p.shift ? 'put' : 'open';
    if (s.mode === 'put' && !lastValue()) {
      s.mode = null;
      ctx.status('Shift+click repeats the value given last, and none was given yet: click a pixel first');
    } else if (s.mode !== 'open') apply(ctx, p.x, p.y);
  },

  move(ctx, p) {
    if (s.mode === 'open' && lastValue()) { // a drag: the value given last, from where it began
      s.mode = 'put';
      apply(ctx, s.start.x, s.start.y);
    }
    if (s.mode === 'put' || s.mode === 'clear') applyTo(ctx, p);
  },

  up(ctx) {
    const { mode, start, count } = s;
    s.mode = null;
    if (mode === 'open') editPixel(start.x, start.y);
    else if (mode === 'put') ctx.status(`${specials.text(lastValue().key, lastValue().value)}: put on ${plural(count, 'pixel')}`);
    else if (mode === 'clear') ctx.status(count ? `Took ${plural(count, 'special value')} away` : 'There is no special value here');
  },

  cancel() {
    s.mode = null;
  },
});
