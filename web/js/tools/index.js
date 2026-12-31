// Tool registry, generic tool options, pointer dispatch and the ctx tools paint through.
//
// registerTool({                       // at import time, before init()
//   id: 'pencil', label: 'Pencil',      // icon: ICONS[id] unless given
//   cursor: 'crosshair',                // the default
//   group: 'draw' | 'select',           // toolbar section, default 'draw'
//   options: ['size', 'shape', ...],    // keys of OPTIONS, rendered in the tool-options bar; each
//                                       // tool keeps its own values (editor.optionsOf(id))
//   hint: 'Shift-click: line …',        // shown at the end of the tool-options bar (or a function
//                                       // of the editor that gives it)
//   unavailable(editor),                // optional: why the tool cannot be used now ('' when it
//                                       // can), e.g. Shade with a palette without ramps: it is
//                                       // then not in the toolbar, and its key says why
//   tip: 'Freehand pixels',             // one line for the toolbar tooltip (after name and key)
//   brush: true,                        // show the brush outline (toolOpts.size/shape) under the pointer
//   altPick: true,                      // holding Alt switches to the eyedropper for the stroke
//   shiftLines: true,                   // Shift-click lines from ctx.lastPoint; Shift+Alt snaps them
//                                       // to 15° steps (ctx.snappedLineEnd) instead of picking
//   rawMove: true,                      // move() on every pointer event, not only on pixel changes
//   liveModifiers: true,                // move() again when Shift/Ctrl/Alt change mid-drag
//   keepsFloating: true,                // pressing does not drop floating pixels (select, move tools)
//   iconFor(opts),                      // optional: the toolbar icon for these options
//   down(ctx, p), move(ctx, p), up(ctx, p), cancel(ctx), hover(ctx, p),  // all optional
// });
// p = {x, y, button: 0|2, shift, ctrl, alt, clientX, clientY}; button 2 paints with the secondary color.
// The keyboard shortcut is the 'tool.<id>' entry in shortcuts.js (single source of truth).
//
// Every pointer stroke is one history group. ctx.drawing() creates a drawing in an empty cel
// (recorded in history) and starts pixel tracking; the dispatcher records the pixel diff when the
// stroke ends, or rolls everything back on cancel (Esc). Tools never call history for strokes.
// On the proposal side of a layer (editor.side) ctx.cel() and ctx.drawing() are the proposal of
// the cel's drawing, made on demand like a drawing in an empty cel: tools need no special case.
//
// Panning is not a tool: Space+drag and middle-button drag pan with any tool (PAN below).
// After a stroke that changed pixels the dispatcher warns when none of them can be seen (a layer
// above covers them all: status bar) and, the first time per drawing, when the drawing is linked
// into other frames that changed too (a toast with "Undo & unlink this frame").
//
// Tool options are per tool and live for the browser tab (sessionStorage, so a reload keeps them).

import { brush as makeBrush, stamp, linePoints, snapAngle, Bounds } from '../pixels.js';
import { drawingLetter, drawingUsage, formatFrameList, findDrawing } from '../doc.js';
import { ensureSideDrawing, proposalVisible, viewProposals } from '../proposal.js';
import { ICONS } from '../icons.js';
import { clamp } from '../util.js';
import * as shortcuts from '../shortcuts.js';
import { toast } from '../ui/toast.js';

const TOOL_ORDER = ['pencil', 'eraser', 'line', 'rect', 'ellipse', 'fill', 'gradient', 'shade', 'opacity', 'eyedropper', 'specials', 'select', 'wand', 'move'];
const STORE_KEY = 'tq-sprite.tool-options';

// Generic tool options. type: range {min, max} | choice {choices: [{value, label, icon?}]} | bool
// | custom {render(editor) -> {el, sync?}}. enabled(opts, editor) greys an option out (with
// disabledTitle as its tooltip, when given); default sets the initial value. Tool modules add
// their own with registerOption() at import time.
export const OPTIONS = {
  size: { type: 'range', label: 'Size', min: 1, max: 16, title: 'Brush size', shortcut: 'brush.bigger' },
  shape: {
    type: 'choice', label: 'Shape', title: 'Brush shape',
    choices: [
      { value: 'square', label: 'Square', icon: ICONS.square },
      { value: 'round', label: 'Round', icon: ICONS.round },
    ],
  },
  pixelPerfect: { type: 'bool', label: 'Pixel-perfect', title: 'Removes doubled L-corners from 1 px strokes', enabled: (o) => o.size === 1 },
  filled: { type: 'bool', label: 'Filled', title: 'Fill the shape instead of drawing its outline' },
  contiguous: { type: 'bool', label: 'Contiguous', title: 'Off: replace the color everywhere in the drawing' },
  sampleMerged: { type: 'bool', label: 'Edges from all visible layers', title: 'Find where the fill stops in everything you see, not only in this layer (the paint still goes into this layer)' },
  mirror: { type: 'bool', label: 'Mirror', title: 'Also paint mirrored across the vertical centre line' },
  dither: { type: 'bool', label: 'Dither', title: 'Paint only every other pixel (checkerboard)' },
};

const tools = new Map();
let ed = null;
let stroke = null; // {tool, ctx, pointerId, last}
let hover = null; // last hover point {x, y, clientX, clientY, inside}
let spaceHeld = false;
let altHeld = false;
let shiftHeld = false;
let lastPoint = null; // last painted point, for Shift-click lines
let warnedLinked = new WeakSet(); // drawings the "also changed in frames ..." toast was shown for

// Space+drag and middle-button drag: pans the view with any tool (not in the toolbar).
let panFrom = null;
const PAN = {
  id: 'pan', label: 'Pan', cursor: 'grab', options: [], rawMove: true, keepsFloating: true,
  down(ctx, p) { panFrom = { x: p.clientX, y: p.clientY }; },
  move(ctx, p) {
    if (!panFrom) return;
    ctx.editor.view.panBy(p.clientX - panFrom.x, p.clientY - panFrom.y);
    panFrom = { x: p.clientX, y: p.clientY };
  },
  up() { panFrom = null; },
  cancel() { panFrom = null; },
};

export function registerOption(key, def) {
  OPTIONS[key] = def;
}

export function registerTool(def) {
  const t = { group: 'draw', options: [], cursor: 'crosshair', hint: '', icon: ICONS[def.id], ...def };
  tools.set(t.id, t);
  shortcuts.handle(`tool.${t.id}`, () => { selectTool(t.id); });
}

export const getTool = (id) => tools.get(id) ?? null;
export const currentTool = () => tools.get(ed?.tool) ?? null;

export function toolList() {
  const rank = (t) => {
    const i = TOOL_ORDER.indexOf(t.id);
    return i < 0 ? TOOL_ORDER.length : i;
  };
  return [...tools.values()].sort((a, b) => rank(a) - rank(b));
}

// Why a tool cannot be used now ('' when it can).
export const toolProblem = (tool) => (ed && tool?.unavailable?.(ed)) || '';

export function selectTool(id) {
  if (!ed || !tools.has(id) || stroke) return;
  const why = toolProblem(tools.get(id));
  if (why) ed.status(why, 'warn');
  else ed.setTool(id);
}

// Picks a tool with some of its options set (Q: the Select tool, Freehand).
export function selectToolWith(id, opts) {
  if (!ed || !tools.has(id) || stroke) return;
  const o = ed.optionsOf(id);
  for (const [k, v] of Object.entries(opts)) if (o[k] !== v) ed.setToolOpt(k, v, id);
  ed.setTool(id);
}

export const strokeActive = () => !!stroke;

// Wraps an action handler so it runs only with a doc open and no stroke in progress. The key
// counts as handled either way, so the browser never acts on it (Ctrl+A, Ctrl+D, Ctrl+R...).
export const guarded = (fn) => (info) => {
  if (ed?.doc && !stroke) fn(info);
  return true;
};

// Why the layer cannot be painted or edited ('' when it can); verb completes "show it to ...".
// On the proposal side its proposal layer must be shown too (editor: whose "show proposals"
// toggle counts); the padlock covers both sides.
export function layerProblem(layer, verb = 'paint on it', side = 'drawing', editor = ed) {
  if (!layer) return 'There is no layer';
  if (!layer.visible) return `Layer "${layer.name}" is hidden — show it to ${verb}`;
  if (layer.locked) return `Layer "${layer.name}" is locked — unlock it to ${verb}${side === 'proposal' ? ' (the padlock covers its proposal too)' : ''}`;
  if (side === 'proposal' && !layer.proposal) return `Layer "${layer.name}" has no proposal layer`;
  if (side === 'proposal' && !proposalVisible(editor, layer)) {
    return editor?.showProposals === false
      ? `Proposals are hidden — show them (Proposals in the timeline bar) to ${verb}`
      : `The proposal of "${layer.name}" is hidden — show it (its eye in the timeline) to ${verb}`;
  }
  return '';
}

// layerProblem for where the user is: the current layer, on the current side.
const currentProblem = (verb = 'paint on it') => layerProblem(ed.currentLayer(), verb, ed.side);

// Whether Alt switches the tool to the eyedropper (Shift+Alt is a snapped line in shiftLines tools).
const altPicks = (tool, alt, shift) => !!(tool?.altPick && alt && !(shift && tool.shiftLines) && tools.has('eyedropper'));

// The tool's own options (each tool remembers its own).
const optsOf = (tool) => ed.optionsOf(tool.id);
const mirrors = (tool) => !!(tool?.options.includes('mirror') && optsOf(tool).mirror);

// The brush a tool's options describe (size 1 for tools without a size option).
function currentBrush(tool = currentTool()) {
  if (!tool?.options.includes('size')) return makeBrush(1, 'square');
  const o = optsOf(tool);
  return makeBrush(o.size, tool.options.includes('shape') ? o.shape : 'square');
}

// ---------- ctx ----------
function makeCtx(tool, button = 0) {
  let drawing = null;
  let dirty = new Bounds();
  const opts = optsOf(tool);
  const twin = (x) => {
    const mx = ed.doc.width - 1 - x;
    return tool.options.includes('mirror') && opts.mirror && mx !== x ? mx : null;
  };
  const ctx = {
    editor: ed,
    tool,
    button,
    color: ed.paintColor(button === 2 ? 'secondary' : 'primary'), // with the opacity set for painting
    get doc() { return ed.doc; },
    get frame() { return ed.frame; },
    get opts() { return opts; },
    get painted() { return drawing; }, // the drawing this stroke painted into (null: none yet)
    get palette() { return ed.palette; },
    get mask() { return ed.selection?.mask ?? null; },
    get preview() { return ed.view.preview; },
    get brush() { return currentBrush(tool); },
    get lastPoint() { return lastPoint; },
    set lastPoint(p) { lastPoint = p ? { x: p.x, y: p.y } : null; },

    status(text, kind = 'info') { ed.status(text, kind); },

    // False (and a status message unless quiet) when the current layer cannot be painted on.
    canPaint(quiet = false) {
      const why = currentProblem();
      if (why && !quiet) ed.status(why, 'warn');
      return !why;
    },

    // The current cel's drawing, or its proposal on the proposal side (no side effects); null
    // when there is none yet.
    cel() { return ed.currentDrawing(); },

    // The drawing to paint into: creates one in an empty cel, or the proposal on the proposal
    // side (undoable), and starts pixel tracking.
    drawing() {
      if (drawing) return drawing;
      const layer = ed.currentLayer();
      if (!layer) return null;
      let d = ed.currentDrawing();
      if (!d) {
        const side = ed.side;
        const empty = !layer.cels[ed.frame];
        ed.history.change(side === 'proposal' ? 'New proposal' : 'New drawing', () => { d = ensureSideDrawing(ed.doc, layer, ed.frame, side); });
        const letter = drawingLetter(layer, layer.cels[ed.frame]);
        ed.status(side === 'proposal'
          ? `Painting on the proposal of drawing ${letter}${empty ? ' (a new, empty drawing)' : ''} in frame ${ed.frame + 1} — kept apart from the hand-drawn pixels`
          : `New drawing ${letter} in frame ${ed.frame + 1}`);
      }
      ed.history.beginPixels(d);
      drawing = d;
      return d;
    },

    getPixel(x, y) {
      const d = drawing ?? ed.currentDrawing();
      return d && ed.doc.contains(x, y) ? d.pixels[y * ed.doc.width + x] : 0;
    },

    // The pixel as it was when this stroke started painting (for idempotent tools like Shade).
    original(x, y) {
      const snap = drawing && ed.history.pending?.drawing === drawing ? ed.history.pending.snapshot : null;
      if (!snap) return ctx.getPixel(x, y);
      return ed.doc.contains(x, y) ? snap[y * ed.doc.width + x] : 0;
    },

    // Writes one pixel of the current drawing, honouring bounds and the selection mask only.
    // An empty cel gets its drawing only when a pixel really changes (transparent paint on an
    // empty cel creates nothing and records nothing).
    put(x, y, color) {
      if (!ed.doc.contains(x, y)) return;
      const i = y * ed.doc.width + x;
      const m = ctx.mask;
      if (m && !m[i]) return;
      const old = (drawing ?? ed.currentDrawing())?.pixels[i] ?? 0;
      const c = typeof color === 'function' ? color(x, y, old) : color;
      if (c == null || old === c >>> 0) return;
      const d = ctx.drawing();
      if (!d) return;
      d.pixels[i] = c >>> 0;
      dirty.add(x, y);
    },

    // Paints one pixel with the tool's dither and mirror options applied (when the tool has them).
    // color may be a function (x, y, old) -> color | null, evaluated per written pixel.
    setPixel(x, y, color) {
      if (tool.options.includes('dither') && opts.dither && ((x + y) & 1)) return;
      ctx.put(x, y, color);
      const mx = twin(x);
      if (mx != null) ctx.put(mx, y, color);
    },

    // Puts back the stroke's original pixel (and its mirror twin); used by pixel-perfect.
    restorePixel(x, y) {
      ctx.put(x, y, ctx.original(x, y));
      const mx = twin(x);
      if (mx != null) ctx.put(mx, y, ctx.original(mx, y));
    },

    // Brush stamp centred on (x, y).
    stamp(x, y, color, b = ctx.brush) {
      stamp(x, y, b, (px, py) => ctx.setPixel(px, py, color));
    },

    // Tool preview: write into ctx.preview, then redraw(rect). The dispatcher clears it after the stroke.
    redraw(rect) { ed.view.updatePreview(rect); },
    clearPreview() { ed.view.clearPreview(); },

    // Shift+Alt: where the Shift-click line from the last point ends, snapped to the nearest
    // 15° ({x, y, angle}); null when p is not a snapped Shift-click.
    snappedLineEnd(p) {
      return p.shift && p.alt && lastPoint ? snapAngle(lastPoint.x, lastPoint.y, p.x, p.y) : null;
    },

    // Previews in one color the brushed line a Shift-click at p would paint from the last point;
    // a snapped one also shows its angle in the status bar.
    previewShiftClick(p, color) {
      const from = lastPoint;
      const snapped = ctx.snappedLineEnd(p);
      const to = snapped ?? p;
      if (snapped) ed.status(`Line at ${snapped.angle}°`);
      const b = ctx.brush;
      const buf = ctx.preview;
      const W = ed.doc.width;
      for (const [x, y] of linePoints(from.x, from.y, to.x, to.y)) {
        stamp(x, y, b, (px, py) => { if (ed.doc.contains(px, py)) buf[py * W + px] = color; });
      }
      ctx.redraw({
        x: Math.min(from.x, to.x) - b.size, y: Math.min(from.y, to.y) - b.size,
        w: Math.abs(to.x - from.x) + 2 * b.size + 1, h: Math.abs(to.y - from.y) + 2 * b.size + 1,
      });
    },

    // Emits the accumulated 'pixels' event (the dispatcher calls this after each tool callback).
    flush() {
      const rect = dirty.rect();
      if (!rect || !drawing) return;
      dirty = new Bounds();
      ed.emit('pixels', { drawing, rect });
    },
  };
  return ctx;
}

// ---------- pointer dispatch ----------
function pointFrom(e, base = e) {
  const { x, y } = ed.view.toPixel(e.clientX, e.clientY);
  return {
    x, y,
    button: base.button === 2 ? 2 : 0,
    shift: base.shiftKey, ctrl: base.ctrlKey || base.metaKey, alt: base.altKey,
    clientX: e.clientX, clientY: e.clientY,
  };
}

function call(fn, ...args) {
  try {
    fn?.(...args);
  } catch (err) {
    console.error(err);
    ed.status(`Tool error: ${err.message}`, 'error');
  }
}

function onDown(e) {
  if (stroke || !ed.doc || ![0, 1, 2].includes(e.button)) return;
  e.preventDefault();
  let tool = currentTool();
  if (e.button === 1 || spaceHeld) tool = PAN;
  else if (altPicks(tool, e.altKey, e.shiftKey)) tool = tools.get('eyedropper');
  if (!tool) return;
  // Paint tools work on the drawing, so floating (pasted or moved) pixels are dropped first.
  if (!tool.keepsFloating && ed.selection?.floating) shortcuts.run('select.commit', { source: 'tool' });
  const p = pointFrom(e);
  ed.view.canvas.setPointerCapture(e.pointerId);
  const ctx = makeCtx(tool, p.button);
  stroke = { tool, ctx, pointerId: e.pointerId, last: p };
  ed.history.beginGroup(tool.label);
  call(tool.down, ctx, p);
  ctx.flush();
  updateCursor();
}

function onMove(e) {
  if (!ed.doc) return;
  const p = pointFrom(e);
  hover = { ...p, inside: true };
  ed.emit('cursor', { x: p.x, y: p.y, inside: ed.doc.contains(p.x, p.y) });
  if (stroke && e.pointerId === stroke.pointerId) {
    const events = e.getCoalescedEvents?.() ?? [];
    for (const ce of events.length ? events : [e]) {
      const q = pointFrom(ce, e);
      if (!stroke.tool.rawMove && q.x === stroke.last.x && q.y === stroke.last.y) continue;
      stroke.last = q;
      call(stroke.tool.move, stroke.ctx, q);
    }
    stroke.ctx.flush();
  } else if (!stroke) {
    hoverAt(p);
  }
  updateBrushCursor();
}

function finish(e) {
  const s = stroke;
  if (!s) return;
  if (e) {
    const p = pointFrom(e);
    if (!s.tool.rawMove && (p.x !== s.last.x || p.y !== s.last.y)) call(s.tool.move, s.ctx, p);
    call(s.tool.up, s.ctx, p);
  } else {
    call(s.tool.up, s.ctx, s.last); // capture lost: end the stroke where it was
  }
  s.ctx.flush();
  stroke = null;
  const entry = ed.history.endGroup(s.tool.label);
  endStroke(s);
  if (entry) afterStroke(s, entry);
}

function endStroke(s) {
  ed.view.clearPreview();
  try { ed.view.canvas.releasePointerCapture(s.pointerId); } catch { /* already released */ }
  updateCursor();
}

// ---------- after a stroke ----------
// The pixel edit of `drawing` inside a history entry (a stroke's group may also hold "New drawing").
function pixelEntry(entry, drawing) {
  if (entry.kind === 'pixels') return entry.drawing === drawing ? entry : null;
  return entry.entries?.find((e) => e.kind === 'pixels' && e.drawing === drawing) ?? null;
}

// Whether every pixel a stroke changed is hidden under opaque pixels shown above the painted
// side: the visible layers above (and their shown proposals), and for a stroke on the drawing
// side its own shown proposal. -> {layer, proposal: whether that layer's proposal covers}
// covering the most of them, or null when some pixel shows. edit: {x, y, w, h, before, after} (a
// history pixel entry). opts: side (painted), proposals(layer) (the shown proposal layers).
export function covering(doc, layerIndex, frame, edit, { side = 'drawing', proposals = () => false } = {}) {
  const W = doc.width;
  const covers = [];
  doc.layers.forEach((l, i) => {
    const d = l.cels[frame];
    if (i < layerIndex || !d || !l.visible || (l.reference && l.opacity < 255)) return;
    if (i > layerIndex) covers.push({ layer: l, proposal: false, pixels: d.pixels });
    const ownProposal = i > layerIndex || side === 'drawing';
    if (ownProposal && d.proposal && l.proposal && proposals(l)) covers.push({ layer: l, proposal: true, pixels: d.proposal.pixels });
  });
  covers.reverse(); // topmost first
  if (!covers.length) return null;
  const counts = new Map();
  let changed = 0;
  for (let y = 0; y < edit.h; y++) {
    for (let x = 0; x < edit.w; x++) {
      const k = y * edit.w + x;
      if (edit.before[k] === edit.after[k]) continue;
      changed++;
      const i = (edit.y + y) * W + edit.x + x;
      const cover = covers.find((c) => (c.pixels[i] >>> 24) === 255);
      if (!cover) return null;
      counts.set(cover, (counts.get(cover) ?? 0) + 1);
    }
  }
  if (!changed) return null;
  const top = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  return { layer: top.layer, proposal: top.proposal };
}

// The visible layer above a stroke on layerIndex that covers all of it (layers only), or null.
export function coveringLayer(doc, layerIndex, frame, edit) {
  const c = covering(doc, layerIndex, frame, edit);
  return c?.layer ?? null;
}

function afterStroke(s, entry) {
  const drawing = s.ctx.painted;
  const edit = drawing && pixelEntry(entry, drawing);
  if (!edit) return;
  const doc = ed.doc;
  const at = findDrawing(doc, drawing, ed.layer);
  if (!at) return;
  const layer = doc.layers[at.l];
  const frame = layer.cels[ed.frame] === at.owner ? ed.frame : at.f;
  const cover = covering(doc, at.l, frame, edit, { side: at.side, proposals: viewProposals(ed) });
  if (cover?.proposal && cover.layer === layer) {
    ed.status(`Covered by the proposal of "${layer.name}" — hide it (its eye in the timeline) to see the hand-drawn pixels`, 'warn');
  } else if (cover) {
    ed.status(`Covered by ${cover.proposal ? 'the proposal of ' : ''}"${cover.layer.name}" above — Alt+click the eye of "${layer.name}" to see only that layer`, 'warn');
  }
  warnLinked(entry, layer, frame, at.owner, at.side);
}

// The first stroke into a drawing (or its proposal) that other frames show too: say so, and
// offer to take the stroke back and give this frame its own copy instead (then the user paints
// again).
function warnLinked(entry, layer, frame, drawing, side = 'drawing') {
  const others = drawingUsage(layer, drawing).filter((f) => f !== frame);
  if (!others.length || warnedLinked.has(drawing)) return;
  warnedLinked.add(drawing);
  const doc = ed.doc;
  const where = `${others.length === 1 ? 'frame' : 'frames'} ${formatFrameList(others)}`;
  toast(`${side === 'proposal' ? 'The proposal also changed' : 'Also changed'} in ${where} (linked to this frame)`, {
    kind: 'warn',
    id: 'linked-stroke',
    action: {
      label: 'Undo & unlink this frame',
      run: () => {
        if (ed.doc !== doc || stroke || !ed.history.isNewest(entry)) {
          ed.status(`Something else changed since — undo (${shortcuts.keysLabel('edit.undo')}) and unlink (${shortcuts.keysLabel('cel.unique')}) by hand`, 'warn');
          return;
        }
        ed.history.undo();
        const l = doc.layers.indexOf(layer);
        if (l < 0) return;
        ed.setLayer(l, side);
        ed.setFrame(frame);
        if (!shortcuts.run('cel.unique')) return;
        ed.status(`Frame ${frame + 1} has its own copy now — paint again; frames ${formatFrameList(others)} stay as they were`);
      },
    },
  });
}

function cancelStroke() {
  const s = stroke;
  if (!s) return false;
  call(s.tool.cancel, s.ctx);
  stroke = null;
  ed.history.cancelGroup();
  ed.status('Cancelled');
  endStroke(s);
  return true;
}

// ---------- cursors ----------
function activeHoverTool() {
  if (spaceHeld) return PAN;
  const t = currentTool();
  if (altPicks(t, altHeld, shiftHeld)) return tools.get('eyedropper');
  return t;
}

function updateCursor() {
  const v = ed.view;
  if (stroke?.tool === PAN) v.setCursor('grabbing');
  else if (!stroke && spaceHeld) v.setCursor('grab');
  else v.setCursor((stroke?.tool ?? activeHoverTool())?.cursor ?? 'default');
  v.mirrorActive = mirrors(currentTool());
  updateBrushCursor();
}

function updateBrushCursor() {
  const t = stroke?.tool ?? activeHoverTool();
  if (!hover?.inside || !t?.brush) return ed.view.setBrushCursor(null);
  ed.view.setBrushCursor({ x: hover.x, y: hover.y, brush: currentBrush(t), mirror: mirrors(t) });
}

function hoverAt(p) {
  const tool = activeHoverTool();
  if (tool?.hover) call(tool.hover, makeCtx(tool), p);
}

// Re-run hover when modifiers change so previews (e.g. Shift line) follow the keyboard.
function rehover(e) {
  if (hover && !stroke) hoverAt({ ...hover, shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, alt: e.altKey });
}

function onKey(e) {
  const down = e.type === 'keydown';
  // Space let go in a text field still ends the pan it started over the canvas.
  if (e.key === ' ' && !down && spaceHeld) { spaceHeld = false; updateCursor(); }
  if (shortcuts.isTyping(e.target) || shortcuts.modalOpen()) return;
  if (e.key === ' ') {
    e.preventDefault();
    if (spaceHeld !== down) { spaceHeld = down; updateCursor(); }
  } else if (e.key === 'Alt') {
    e.preventDefault(); // keeps Firefox from toggling its menu bar
    if (altHeld !== down) { altHeld = down; updateCursor(); }
  } else if (e.key === 'Shift') {
    if (shiftHeld !== down) { shiftHeld = down; updateCursor(); }
  }
  if (['Shift', 'Alt', 'Control', 'Meta'].includes(e.key)) {
    rehover(e);
    if (stroke?.tool.liveModifiers) {
      const q = { ...stroke.last, shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, alt: e.altKey };
      stroke.last = q;
      call(stroke.tool.move, stroke.ctx, q);
      stroke.ctx.flush();
    }
  }
}

export function init(editor) {
  ed = editor;
  const canvas = ed.view.canvas;
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', (e) => { if (stroke && e.pointerId === stroke.pointerId) finish(e); });
  canvas.addEventListener('pointercancel', () => cancelStroke());
  canvas.addEventListener('lostpointercapture', () => { if (stroke) finish(null); });
  canvas.addEventListener('pointerleave', () => {
    if (stroke) return;
    hover = null;
    ed.emit('cursor', { x: 0, y: 0, inside: false });
    hoverAt(null);
    updateBrushCursor();
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('keydown', onKey);
  window.addEventListener('keyup', onKey);
  window.addEventListener('blur', () => {
    spaceHeld = false;
    altHeld = false;
    shiftHeld = false;
    updateCursor();
  });

  for (const [key, def] of Object.entries(OPTIONS)) {
    if (ed.toolDefaults[key] === undefined && 'default' in def) ed.toolDefaults[key] = def.default;
  }
  for (const o of Object.values(ed.toolOptions)) {
    for (const [k, v] of Object.entries(ed.toolDefaults)) if (o[k] === undefined) o[k] = v;
  }
  loadToolOptions();
  ed.on('tool', updateCursor);
  ed.on('tool', saveToolOptions);
  ed.on('doc', () => { lastPoint = null; warnedLinked = new WeakSet(); });
  ed.on('layer', () => { lastPoint = null; });
  // Another palette may leave the current tool with nothing to do (Shade without ramps).
  ed.on('color', () => {
    if (!stroke && toolProblem(currentTool())) ed.setTool(toolList().find((t) => !toolProblem(t))?.id ?? ed.tool);
  });

  shortcuts.handle('cancel', () => cancelStroke());
  const size = (d) => {
    const t = currentTool();
    if (!t?.options.includes('size')) return false;
    const v = clamp(optsOf(t).size + d, OPTIONS.size.min, OPTIONS.size.max);
    ed.setToolOpt('size', v, t.id);
    ed.status(`Brush size ${v}`);
    return true;
  };
  shortcuts.handle('brush.smaller', () => size(-1));
  shortcuts.handle('brush.bigger', () => size(1));

  if (!tools.has(ed.tool)) ed.tool = toolList()[0]?.id ?? ed.tool;
  updateCursor();
}

// ---------- remembered options ----------
// The value def accepts, or undefined (stored junk is ignored).
function validOption(def, v) {
  if (!def) return undefined;
  if (def.type === 'range') return Number.isInteger(v) && v >= def.min && v <= def.max ? v : undefined;
  if (def.type === 'choice') return def.choices.some((c) => c.value === v) ? v : undefined;
  if (def.type === 'bool') return typeof v === 'boolean' ? v : undefined;
  return undefined;
}

// {tool id: {option: value}} for the options each tool declares.
function toolOptionsSnapshot() {
  const out = {};
  for (const t of tools.values()) {
    const o = ed.toolOptions[t.id];
    if (!o) continue;
    const mine = {};
    for (const k of t.options) if (validOption(OPTIONS[k], o[k]) !== undefined) mine[k] = o[k];
    if (Object.keys(mine).length) out[t.id] = mine;
  }
  return out;
}

function loadToolOptions() {
  let stored = null;
  try { stored = JSON.parse(sessionStorage.getItem(STORE_KEY) ?? 'null'); } catch { /* blocked or junk */ }
  if (!stored || typeof stored !== 'object') return;
  for (const t of tools.values()) {
    const saved = stored[t.id];
    if (!saved || typeof saved !== 'object') continue;
    for (const k of t.options) {
      const v = validOption(OPTIONS[k], saved[k]);
      if (v !== undefined) ed.optionsOf(t.id)[k] = v;
    }
  }
}

function saveToolOptions() {
  try { sessionStorage.setItem(STORE_KEY, JSON.stringify(toolOptionsSnapshot())); } catch { /* blocked or full */ }
}
