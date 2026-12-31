// Undo/redo for everything that changes the document.
//
// Pixel edits: history.beginPixels(drawing), paint into drawing.pixels, history.endPixels(label).
//   Only the changed rect is stored. Tools rarely call these directly; ctx.drawing() does.
// Structural edits: history.change(label, () => { ...mutate doc... }, {pixels}).
//   Snapshots frames, tags, export settings, color variants and every layer's props (its
//   proposal layer flags too) + cel references + which proposal and special values each shown
//   drawing has, before and after. opts.pixels
//   (array of drawings, or true = every drawing and proposal) also records copies of those
//   drawings' pixel arrays, for operations that rewrite pixels (canvas size, flip and turn sprite).
//   Return false from fn to record nothing. Emits 'before-change' first, so floating pixels drop
//   into their drawing before the structure changes under them. With pixels: true (every drawing
//   rewritten: canvas size, whole-sprite flips and turns) it also emits 'all-pixels', after the
//   change and after undoing or redoing it.
// Special values (specials.js): history.setSpecials(drawing, list, label).
// Custom reversible ops: history.record(label, {undo(), redo()}, {content}) (e.g. selection
//   changes; content: false = the entry changes only the selection, never the document).
// Groups: beginGroup()/endGroup(label) fold everything recorded in between into one entry
//   (the tool dispatcher wraps each pointer stroke in a group); cancelGroup() rolls it back.
//
// Dirty tracking is by identity: every entry gets a fresh id when it is recorded (and again when
// it is updated in place, see touch()), and contentId is the id of the newest undoable entry
// that changes the document. Saving remembers that id, so undo + a different edit at the same
// depth is dirty, and selection-only entries never are.
//
// Every entry remembers where the user was (layer, side and frame, by identity) when it was made
// and, once undone, where they were then: undo goes back to the place of the change, redo returns.
// While undo/redo applies an entry, `applying` is set: listeners must not record history then.

import { copyRect, writeRect } from './pixels.js';
import { allDrawings, layerDrawings, sideDrawing, findDrawing } from './doc.js';
import { clamp } from './util.js';
import { copyVariant } from './variants.js';
import { equal } from './specials.js';

const HISTORY_CAP = 300;
let nextId = 1; // shared by all histories, so an id never matches another document's

// Layer fields snapshot as they are; the proposal layer ({visible, inGame} or null) is copied.
const LAYER_PROPS = ['name', 'visible', 'locked', 'exported', 'reference', 'light', 'glow', 'front', 'opacity'];
const copyProposal = (p) => (p ? { ...p } : null);

function snapshot(doc) {
  return {
    width: doc.width,
    height: doc.height,
    palettePath: doc.palettePath,
    // Frame objects keep their identity (history entries remember the frame they were made in).
    frames: doc.frames.map((f) => [f, { ...f }]),
    tags: doc.tags.map((t) => ({ ...t })),
    exportSettings: { ...doc.exportSettings },
    // Variant objects keep their identity too (editor.variant is the one the canvas shows).
    variants: doc.variants.map((v) => [v, copyVariant(v)]),
    layers: doc.layers.map((l) => [
      l,
      { ...Object.fromEntries(LAYER_PROPS.map((k) => [k, l[k]])), proposal: copyProposal(l.proposal) },
      l.cels.slice(),
      layerDrawings(l).map((d) => [d, d.proposal, d.specials]), // what hangs off each drawing
    ]),
  };
}

function restore(doc, s) {
  doc.width = s.width;
  doc.height = s.height;
  doc.palettePath = s.palettePath;
  doc.frames = s.frames.map(([f, data]) => {
    for (const k of Object.keys(f)) if (!(k in data)) delete f[k];
    return Object.assign(f, data);
  });
  doc.tags = s.tags.map((t) => ({ ...t }));
  doc.exportSettings = { ...s.exportSettings };
  doc.variants = s.variants.map(([v, data]) => Object.assign(v, copyVariant(data)));
  doc.layers = s.layers.map(([l, props, cels, drawings]) => {
    for (const [d, proposal, specials] of drawings) Object.assign(d, { proposal, specials });
    return Object.assign(l, props, { proposal: copyProposal(props.proposal), cels: cels.slice() });
  });
}

const changesContent = (e) => e.content !== false;

// The drawing whose pixels or special values an entry changed last (undo shows it), or null.
function drawingOf(e) {
  if (e.kind === 'pixels' || e.kind === 'specials') return e.drawing;
  if (e.kind === 'group') {
    for (let i = e.entries.length - 1; i >= 0; i--) {
      const d = drawingOf(e.entries[i]);
      if (d) return d;
    }
  }
  return null;
}

export class History {
  constructor(editor, opts = {}) {
    this.editor = editor;
    this.cap = opts.cap ?? HISTORY_CAP;
    this.undoStack = [];
    this.redoStack = [];
    this.base = 0; // entries trimmed off the bottom
    this.floorId = 0; // contentId once every content entry is trimmed off (0 = the doc as loaded)
    this.savedId = 0; // contentId of the saved file; -1 = no history state matches it
    this.pending = null; // {drawing, snapshot, where} between beginPixels and endPixels
    this.groups = [];
    this.applying = 0; // > 0 while undo / redo / cancelGroup apply entries
  }

  get doc() { return this.editor.doc; }
  get position() { return this.base + this.undoStack.length; }
  // Identity of the document state shown: the newest undoable entry that changes the document.
  get contentId() {
    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      if (changesContent(this.undoStack[i])) return this.undoStack[i].id;
    }
    return this.floorId;
  }
  get dirty() { return this.contentId !== this.savedId; }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  get undoLabel() { return this.undoStack.at(-1)?.label ?? ''; }
  get redoLabel() { return this.redoStack.at(-1)?.label ?? ''; }
  get inGroup() { return this.groups.length > 0; }

  // id: the contentId the saved file has (taken when its snapshot was made); default now.
  markSaved(id = this.contentId) {
    this.savedId = id;
    this.editor.emit('history');
  }

  // The doc differs from the file although nothing undoable says so (restored work).
  markUnsaved() {
    this.savedId = -1;
    this.editor.emit('history');
  }

  // Where the user is: {layer, frame} objects plus their indices (fallback when they are gone),
  // and the side of the layer.
  here() {
    const ed = this.editor;
    return { layer: ed.doc?.layers[ed.layer] ?? null, frame: ed.doc?.frames[ed.frame] ?? null, l: ed.layer, f: ed.frame, side: ed.side ?? 'drawing' };
  }

  // ---------- recording ----------
  push(entry) {
    entry.where ??= this.here();
    if (this.groups.length) {
      this.groups.at(-1).entries.push(entry);
      return entry;
    }
    entry.id = nextId++;
    this.redoStack = [];
    this.undoStack.push(entry);
    while (this.undoStack.length > this.cap) {
      const old = this.undoStack.shift();
      this.base++;
      if (changesContent(old)) this.floorId = old.id;
    }
    this.editor.emit('history');
    return entry;
  }

  // The newest entry was updated in place (a floating selection session): it now stands for
  // another document state, so it gets a new identity.
  touch() {
    if (this.groups.length) return; // the group gets its id when it is recorded
    const top = this.undoStack.at(-1);
    if (top) top.id = nextId++;
    this.editor.emit('history');
  }

  // pending.snapshot: the drawing's pixels as they were here (pixel-perfect strokes restore from it).
  beginPixels(drawing) {
    if (this.pending?.drawing === drawing) return;
    if (this.pending) this.endPixels();
    this.pending = { drawing, snapshot: drawing.pixels.slice(), where: this.here() };
  }

  endPixels(label = 'Paint') {
    const p = this.pending;
    if (!p) return null;
    this.pending = null;
    const rect = diffRect(p.snapshot, p.drawing.pixels, this.doc.width, this.doc.height);
    if (!rect) return null;
    const W = this.doc.width;
    const H = this.doc.height;
    return this.push({
      kind: 'pixels', label, drawing: p.drawing, ...rect, where: p.where,
      before: copyRect(p.snapshot, W, H, rect),
      after: copyRect(p.drawing.pixels, W, H, rect),
    });
  }

  cancelPixels() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    const rect = diffRect(p.snapshot, p.drawing.pixels, this.doc.width, this.doc.height);
    if (!rect) return;
    writeRect(p.drawing.pixels, this.doc.width, rect, copyRect(p.snapshot, this.doc.width, this.doc.height, rect));
    this.editor.emit('pixels', { drawing: p.drawing, rect });
  }

  // Gives a drawing other special values. False when they are what it has.
  setSpecials(drawing, list, label = 'Special value') {
    if (equal(drawing.specials, list)) return false;
    this.push({ kind: 'specials', label, drawing, before: drawing.specials, after: list });
    drawing.specials = list;
    this.editor.emit('specials', { drawing });
    return true;
  }

  change(label, fn, opts = {}) {
    if (!this.applying) this.editor.emit('before-change', label);
    const doc = this.doc;
    const where = this.here();
    const before = snapshot(doc);
    const all = opts.pixels === true;
    const tracked = all ? allDrawings(doc) : opts.pixels || [];
    before.pixels = tracked.map((d) => [d, d.pixels.slice()]);
    let result;
    try {
      result = fn();
    } catch (e) {
      this.restoreSnapshot(before);
      throw e;
    }
    if (result === false) return false;
    const after = snapshot(doc);
    // Copies: the live arrays keep changing (painting), the snapshot must not.
    after.pixels = tracked.map((d) => [d, d.pixels.slice()]);
    before.all = after.all = all;
    this.push({ kind: 'structure', label, before, after, where });
    this.editor.clampPosition();
    if (all) this.editor.emit('all-pixels');
    this.editor.emit('structure');
    return result;
  }

  // True when entry is the newest undoable entry and nothing is being recorded or applied.
  isNewest(entry) {
    return !!entry && !this.groups.length && !this.applying && !this.pending
      && !this.redoStack.length && this.undoStack.at(-1) === entry;
  }

  // Runs fn as part of `entry`, the newest structural entry (an editor whose live changes are one
  // undo step). Returns fn's result, or false without running fn when entry is not the newest.
  amend(entry, fn) {
    if (entry?.kind !== 'structure' || !this.isNewest(entry)) return false;
    let result;
    try {
      result = fn();
    } catch (e) {
      this.restoreSnapshot(entry.after);
      throw e;
    }
    entry.after = { ...snapshot(this.doc), pixels: entry.after.pixels };
    this.touch();
    this.editor.clampPosition();
    this.editor.emit('structure');
    return result;
  }

  // Undoes the newest entry and forgets it (no redo): an edit cancelled with Esc, or one that
  // ended where it started. False when entry is not the newest.
  discard(entry) {
    if (!this.isNewest(entry)) return false;
    this.undoStack.pop();
    this.whileApplying(() => this.apply(entry, 'undo'));
    this.editor.clampPosition();
    this.editor.emit('history');
    return true;
  }

  // opts.content: false for entries that change only the selection (they never make the doc dirty).
  record(label, ops, opts = {}) {
    return this.push({ kind: 'custom', label, undo: ops.undo, redo: ops.redo, content: opts.content !== false });
  }

  beginGroup(label = '') {
    this.groups.push({ label, entries: [], where: this.here() });
  }

  endGroup(label) {
    if (this.groups.length === 1 && this.pending) this.endPixels(label);
    const g = this.groups.pop();
    // Entries that turned out to change nothing (entry.isNoop(), e.g. a drag back to its origin).
    const entries = g ? g.entries.filter((e) => !e.isNoop?.()) : [];
    if (!entries.length) return null;
    const name = label || g.label || entries.at(-1).label;
    const entry = entries.length === 1 ? entries[0] : {
      kind: 'group', label: name, entries, content: entries.some(changesContent),
    };
    entry.label = name;
    entry.where = g.where;
    return this.push(entry);
  }

  cancelGroup() {
    if (this.groups.length === 1) this.cancelPixels();
    const g = this.groups.pop();
    if (g) this.whileApplying(() => this.apply({ kind: 'group', entries: g.entries }, 'undo'));
  }

  group(label, fn) {
    this.beginGroup(label);
    try {
      fn();
    } catch (e) {
      this.cancelGroup();
      throw e;
    }
    return this.endGroup(label);
  }

  // ---------- undo / redo ----------
  undo() { return this.step('undo'); }
  redo() { return this.step('redo'); }

  step(dir) {
    if (this.pending || this.groups.length || this.applying) return false;
    const undo = dir === 'undo';
    const [from, to] = undo ? [this.undoStack, this.redoStack] : [this.redoStack, this.undoStack];
    const e = from.pop();
    if (!e) return false;
    if (undo) e.whereAfter = this.here();
    this.whileApplying(() => {
      this.apply(e, dir);
      to.push(e);
      this.goTo(undo ? e.where : e.whereAfter ?? e.where, e);
    });
    this.editor.clampPosition();
    this.editor.emit('history');
    this.editor.status(`${undo ? 'Undo' : 'Redo'}: ${e.label}`);
    return true;
  }

  // Shows the place an entry belongs to: its layer, side and frame (by identity, else by index),
  // and for pixel edits a cel that shows the changed drawing (or proposal).
  goTo(where, e) {
    const ed = this.editor;
    const doc = this.doc;
    if (!where || !doc) return;
    let l = doc.layers.indexOf(where.layer);
    if (l < 0) l = clamp(where.l, 0, doc.layers.length - 1);
    let f = doc.frames.indexOf(where.frame);
    if (f < 0) f = clamp(where.f, 0, doc.frames.length - 1);
    let side = where.side ?? 'drawing';
    // Floating pixels the entry brought back must stay on their own cel.
    const fl = ed.selection?.floating;
    const fli = fl ? doc.layers.indexOf(fl.layer) : -1;
    const d = fli >= 0 ? fl.drawing : drawingOf(e);
    if (fli >= 0) {
      l = fli;
      side = fl.side ?? 'drawing';
    }
    if (d && sideDrawing(doc.layers[l], f, side) !== d) {
      const at = findDrawing(doc, d, l);
      if (at) ({ l, f, side } = at);
    }
    ed.setLayer(l, side);
    if (f !== ed.frame) {
      ed.setFrame(f);
      if (f < ed.frameSel.from || f > ed.frameSel.to) ed.setFrameSel(f);
    }
  }

  whileApplying(fn) {
    this.applying++;
    try {
      fn();
    } finally {
      this.applying--;
    }
  }

  apply(e, dir) {
    const W = this.doc.width;
    if (e.kind === 'pixels') {
      const rect = { x: e.x, y: e.y, w: e.w, h: e.h };
      writeRect(e.drawing.pixels, W, rect, dir === 'undo' ? e.before : e.after);
      this.editor.emit('pixels', { drawing: e.drawing, rect });
    } else if (e.kind === 'specials') {
      e.drawing.specials = dir === 'undo' ? e.before : e.after;
      this.editor.emit('specials', { drawing: e.drawing });
    } else if (e.kind === 'structure') {
      this.restoreSnapshot(dir === 'undo' ? e.before : e.after);
    } else if (e.kind === 'custom') {
      e[dir]();
    } else if (e.kind === 'group') {
      const list = dir === 'undo' ? [...e.entries].reverse() : e.entries;
      for (const x of list) this.apply(x, dir);
    }
  }

  restoreSnapshot(s) {
    restore(this.doc, s);
    // Copies, so later painting never writes into a stored snapshot.
    for (const [d, px] of s.pixels ?? []) d.pixels = px.slice();
    this.editor.clampPosition();
    if (s.all) this.editor.emit('all-pixels');
    this.editor.emit('structure');
  }
}

// Bounding rect of the pixels that differ between two full-canvas buffers, or null.
export function diffRect(a, b, w, h) {
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let first = -1;
    let last = -1;
    for (let x = 0; x < w; x++) {
      if (a[row + x] !== b[row + x]) {
        if (first < 0) first = x;
        last = x;
      }
    }
    if (first >= 0) {
      if (first < x0) x0 = first;
      if (last > x1) x1 = last;
      if (y0 > y) y0 = y;
      y1 = y;
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
