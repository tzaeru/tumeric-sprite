// Move: drags the selected pixels as a floating selection (they stay floating until dropped), or
// the whole current drawing when nothing is selected (dropped on release). Shift keeps the drag
// on one axis; Ctrl when pressing moves a copy and leaves the original pixels in place.

import { registerTool } from './index.js';
import * as sel from '../selection.js';

let drag = null;

registerTool({
  id: 'move',
  label: 'Move',
  tip: 'Move the selection\'s pixels, or the whole drawing',
  hint: 'Drag to move · Shift: one axis · Ctrl: move a copy · Arrows nudge 1 px (Shift: 10) · Enter drops · Esc puts back',
  group: 'select',
  cursor: 'move',
  keepsFloating: true,
  liveModifiers: true,
  options: ['selectionActions'],

  down(ctx, p) {
    drag = null;
    if (!ctx.canPaint()) return;
    drag = sel.beginDrag(p, { copy: p.ctrl });
  },
  move(ctx, p) {
    if (drag) sel.dragTo(drag, p);
  },
  up() {
    if (drag) sel.endDrag(drag);
    drag = null;
  },
  cancel() {
    if (drag) sel.cancelDrag(drag);
    drag = null;
  },
});
