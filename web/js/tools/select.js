// Select (a rectangle, or freehand like a lasso: an option of the one tool) and Magic wand, plus
// the selection options shared with Move. M picks Select with Rectangle, Q with Freehand.
// Shift adds to the selection, Alt subtracts, Shift+Alt intersects (or pick the mode in the
// options bar). A click without dragging deselects. Pressing inside floating (pasted or moved)
// pixels drags them; pressing outside drops them first. Select tools have no Alt-eyedropper.

import { registerTool, registerOption, selectToolWith } from './index.js';
import * as shortcuts from '../shortcuts.js';
import { rectFromPoints, clipRect, floodFill } from '../pixels.js';
import * as sel from '../selection.js';
import { h, actionButton } from '../ui/dom.js';
import { ICONS } from '../icons.js';

registerOption('selMode', {
  type: 'choice', label: 'Mode', default: 'replace',
  title: 'How a new selection combines with the current one',
  choices: [
    { value: 'replace', label: 'New selection', icon: ICONS.modeReplace },
    { value: 'add', label: 'Add to the selection (or hold Shift)', icon: ICONS.modeAdd },
    { value: 'subtract', label: 'Subtract from the selection (or hold Alt)', icon: ICONS.modeSubtract },
    { value: 'intersect', label: 'Intersect with the selection (or hold Shift+Alt)', icon: ICONS.modeIntersect },
  ],
});

registerOption('selShape', {
  type: 'choice', label: 'Shape', default: 'rect', words: true,
  title: 'Select a rectangle (M), or draw around an area freehand (Q)',
  choices: [
    { value: 'rect', label: 'Rectangle', icon: ICONS.select },
    { value: 'freehand', label: 'Freehand', icon: ICONS.lasso },
  ],
});

registerOption('wandContiguous', {
  type: 'bool', label: 'Contiguous', default: true,
  title: 'Off (or Ctrl+click): select that color everywhere in the drawing',
});

// Buttons for the selection actions and a readout of the selection, for select tools and Move.
// Built once and moved between option bars (action buttons subscribe to shortcut changes).
let selectionActions = null;
registerOption('selectionActions', {
  type: 'custom',
  render(ed) {
    selectionActions ??= buildSelectionActions(ed);
    return selectionActions;
  },
});

function buildSelectionActions(ed) {
  const btn = (id, icon, label) => actionButton(id, { icon, label, cls: label ? 'sel-btn' : 'sel-btn icon-only' });
  const drop = actionButton('select.commit', { icon: ICONS.drop, label: 'Drop', cls: 'sel-btn drop', isEnabled: () => !!ed.selection?.floating });
  const info = h('span', { class: 'sel-info' });
  const el = h('div', { class: 'sel-actions', role: 'group', 'aria-label': 'Selection' },
    btn('select.all', ICONS.selectAll, 'All'),
    btn('select.none', ICONS.deselect, 'None'),
    btn('select.invert', ICONS.invert, 'Invert'),
    h('span', { class: 'opts-sep' }),
    btn('edit.flip-h', ICONS.flipH),
    btn('edit.flip-v', ICONS.flipV),
    btn('edit.rotate', ICONS.rotate),
    btn('edit.rotate-by', ICONS.rotateBy),
    drop,
    info,
  );
  const sync = () => {
    const s = ed.selection;
    const fl = s?.floating;
    const r = fl ?? s?.bounds;
    info.textContent = r ? `${fl ? 'Floating' : 'Selection'} ${r.w}×${r.h} at ${r.x}, ${r.y}` : 'Nothing selected';
    info.classList.toggle('floating', !!fl);
    drop.update();
    drop.hidden = !fl;
  };
  return { el, sync };
}

const SELECT_OPTIONS = ['selMode', 'selectionActions'];
const MODE_HINT = 'Shift: add · Alt: subtract';
const FLOAT_HINT = 'Drag inside floating pixels to move them';

function modeOf(opts, p) {
  if (p.shift && p.alt) return 'intersect';
  if (p.shift) return 'add';
  if (p.alt) return 'subtract';
  return opts.selMode ?? 'replace';
}

// Shared press handling. Returns true when a new selection gesture starts.
function begin(st, ctx, p) {
  st.drag = null;
  st.start = null;
  if (!p.shift && !p.alt && sel.insideFloating(p.x, p.y)) {
    st.drag = sel.beginDrag(p);
    return false;
  }
  sel.drop();
  st.before = ctx.editor.selection;
  st.base = st.before?.mask ?? null;
  st.mode = modeOf(ctx.opts, p);
  st.start = { x: p.x, y: p.y };
  st.moved = false;
  return true;
}

function finish(st, ctx, label) {
  if (!st.moved && st.mode === 'replace') sel.showMask(null);
  sel.recordChange(ctx.editor.selection ? label : 'Deselect', st.before);
  if (!ctx.editor.selection) ctx.status(st.before ? 'Deselected' : '');
  st.start = null;
}

// What the select tools share: settings, and dragging floating pixels / cancelling.
const selectTool = (st) => ({
  group: 'select',
  keepsFloating: true,
  options: SELECT_OPTIONS,
  move(ctx, p) { if (st.drag) sel.dragTo(st.drag, p); },
  up() { if (st.drag) sel.endDrag(st.drag); st.drag = null; },
  cancel() {
    if (st.drag) sel.cancelDrag(st.drag);
    else if (st.start) sel.restoreState(st.before);
    st.drag = null;
    st.start = null;
  },
  hover(ctx, p) {
    ctx.editor.view.setCursor(p && sel.insideFloating(p.x, p.y) ? 'move' : ctx.tool.cursor);
  },
});

const describe = (mask, ctx) => {
  const b = ctx.editor.selection?.bounds;
  return mask && b ? `Selection ${b.w}×${b.h} at ${b.x}, ${b.y}` : 'Nothing selected';
};

// ---------- select: rectangle or freehand ----------
{
  const st = { pts: [], raf: 0 };
  const d = selectTool(st);
  const freehand = (ctx) => ctx.opts.selShape === 'freehand';
  const lassoMask = (ctx) => {
    cancelAnimationFrame(st.raf);
    st.raf = 0;
    const mask = sel.combineMasks(st.base, sel.polygonMask(ctx.doc.width, ctx.doc.height, st.pts), st.mode);
    sel.showMask(mask);
    return mask;
  };
  registerTool({
    ...d,
    id: 'select',
    label: 'Select',
    tip: 'Select a rectangle (M) or a freehand shape (Q)',
    hint: `Drag to select (Freehand: around the area, the ends join) · ${MODE_HINT} · Click: deselect · ${FLOAT_HINT}`,
    options: ['selShape', ...SELECT_OPTIONS],
    iconFor: (opts) => (opts.selShape === 'freehand' ? ICONS.lasso : ICONS.select),
    down(ctx, p) {
      if (begin(st, ctx, p)) st.pts = [[p.x, p.y]];
      st.freehand = freehand(ctx);
    },
    move(ctx, p) {
      if (!st.start) return d.move(ctx, p);
      st.moved = true;
      if (st.freehand) {
        st.pts.push([p.x, p.y]);
        if (!st.raf) st.raf = requestAnimationFrame(() => lassoMask(ctx));
        return;
      }
      const W = ctx.doc.width;
      const H = ctx.doc.height;
      const r = rectFromPoints(st.start.x, st.start.y, p.x, p.y);
      const mask = sel.combineMasks(st.base, sel.rectMask(W, H, r), st.mode);
      sel.showMask(mask);
      const c = clipRect(r, W, H);
      ctx.status(c ? `${c.w}×${c.h} at ${c.x}, ${c.y}` : describe(mask, ctx));
    },
    up(ctx) {
      if (!st.start) return d.up(ctx);
      if (!st.freehand) return finish(st, ctx, 'Select');
      const mask = st.moved ? lassoMask(ctx) : null;
      finish(st, ctx, 'Freehand select');
      if (mask) ctx.status(describe(mask, ctx));
    },
    cancel(ctx) {
      cancelAnimationFrame(st.raf);
      st.raf = 0;
      d.cancel(ctx);
    },
  });

  // M: Select with Rectangle, Q: Select with Freehand (the shape shows in the options bar).
  const pickShape = (shape) => () => {
    selectToolWith('select', { selShape: shape });
    return true;
  };
  shortcuts.handle('tool.select', pickShape('rect'));
  shortcuts.handle('select.freehand', pickShape('freehand'));
}

// ---------- magic wand ----------
{
  const st = {};
  registerTool({
    ...selectTool(st),
    id: 'wand',
    label: 'Magic wand',
    tip: 'Select an area of one color',
    hint: `Click a color · Ctrl+click: that color everywhere · ${MODE_HINT} · ${FLOAT_HINT}`,
    options: ['wandContiguous', ...SELECT_OPTIONS],
    down(ctx, p) {
      if (!begin(st, ctx, p)) return;
      const W = ctx.doc.width;
      const H = ctx.doc.height;
      st.start = null;
      if (!ctx.doc.contains(p.x, p.y)) {
        if (st.mode === 'replace') { sel.showMask(null); sel.recordChange('Deselect', st.before); }
        return;
      }
      const src = ctx.cel()?.pixels ?? new Uint32Array(W * H);
      const contiguous = ctx.opts.wandContiguous !== p.ctrl;
      const region = floodFill(src, W, H, p.x, p.y, { contiguous });
      const mask = sel.combineMasks(st.base, region, st.mode);
      sel.showMask(mask);
      sel.recordChange('Magic wand', st.before);
      const name = ctx.palette.nameOf(src[p.y * W + p.x]);
      ctx.status(`${describe(mask, ctx)} · ${contiguous ? 'connected' : 'every'} ${name} pixel${contiguous ? 's' : ''}`);
    },
  });
}
