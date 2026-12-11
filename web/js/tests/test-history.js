import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import * as D from '../doc.js';
import { rgba, copyRect } from '../pixels.js';

const RED = rgba(255, 0, 0);
const BLUE = rgba(0, 0, 255);

function setup(opts = {}) {
  const ed = createEditor();
  const doc = D.createDoc(8, 8, { frames: 3, layers: 1, ...opts });
  ed.setDoc(doc);
  const events = [];
  for (const e of ['pixels', 'structure', 'history', 'frame', 'layer']) ed.on(e, (d) => events.push([e, d]));
  const layer = doc.layers[0];
  const d = D.newDrawing(doc, layer);
  layer.cels[0] = d;
  return { ed, doc, layer, d, events };
}

function paintPixels(ed, d, pts, color) {
  ed.history.beginPixels(d);
  for (const [x, y] of pts) d.pixels[y * ed.doc.width + x] = color;
  return ed.history.endPixels('Pencil');
}

describe('history: pixels', () => {
  it('records only the dirty rect and undoes / redoes it', () => {
    const { ed, d, events } = setup();
    const e = paintPixels(ed, d, [[2, 1], [5, 3]], RED);
    assert.deepEqual([e.x, e.y, e.w, e.h], [2, 1, 4, 3]);
    assert.equal(e.before.length, 12);
    assert.ok(ed.history.canUndo && ed.history.dirty);
    events.length = 0;
    ed.history.undo();
    assert.equal(d.pixels[1 * 8 + 2], 0);
    assert.equal(d.pixels[3 * 8 + 5], 0);
    const pe = events.find(([n]) => n === 'pixels');
    assert.ok(pe && pe[1].drawing === d);
    assert.deepEqual(pe[1].rect, { x: 2, y: 1, w: 4, h: 3 });
    assert.ok(!ed.history.dirty);
    ed.history.redo();
    assert.equal(d.pixels[3 * 8 + 5], RED);
    assert.ok(ed.history.dirty);
  });
  it('edits that change nothing record nothing; undo is refused mid-stroke', () => {
    const { ed, d } = setup();
    ed.history.beginPixels(d);
    assert.equal(ed.history.endPixels('Nothing'), null);
    assert.equal(ed.history.change('No', () => false), false);
    assert.ok(!ed.history.canUndo);
    paintPixels(ed, d, [[0, 0]], RED);
    ed.history.beginGroup('Eyedropper');
    assert.equal(ed.history.undo(), false);
    assert.equal(ed.history.endGroup(), null);
    assert.equal(ed.history.undoStack.length, 1);
  });
  it('cancelling a stroke or a throwing change restores everything and records nothing', () => {
    const { ed, doc, d } = setup();
    ed.history.beginPixels(d);
    d.pixels[0] = RED;
    ed.history.cancelPixels();
    assert.equal(d.pixels[0], 0);
    const layer = doc.layers[0];
    ed.history.beginGroup('Pencil');
    let d2;
    ed.history.change('New drawing', () => { d2 = D.newDrawing(doc, layer); layer.cels[2] = d2; });
    ed.history.beginPixels(d2);
    d2.pixels[1] = RED;
    ed.history.cancelGroup();
    assert.equal(layer.cels[2], null);
    assert.equal(d2.pixels[1], 0);
    assert.throws(() => ed.history.change('Boom', () => { D.addLayer(doc); throw new Error('x'); }));
    assert.equal(doc.layers.length, 1);
    assert.ok(!ed.history.canUndo);
  });
  it('a new edit after undo discards redo; the saved state can become unreachable', () => {
    const { ed, d } = setup();
    paintPixels(ed, d, [[0, 0]], RED);
    ed.history.markSaved();
    ed.history.undo();
    assert.ok(ed.history.dirty);
    paintPixels(ed, d, [[1, 1]], BLUE);
    assert.ok(!ed.history.canRedo);
    assert.ok(ed.history.dirty, 'a different state at the saved depth');
    ed.history.undo();
    assert.ok(ed.history.dirty, 'the saved state was in the discarded redo branch');
  });
  it('caps the stack and keeps dirty tracking right', () => {
    const { ed, d } = setup();
    ed.history.cap = 5;
    for (let i = 0; i < 8; i++) paintPixels(ed, d, [[i, 0]], RED);
    assert.equal(ed.history.undoStack.length, 5);
    ed.history.markSaved();
    ed.history.undo();
    ed.history.redo();
    assert.ok(!ed.history.dirty);
    while (ed.history.undo()) { /* undo everything we can */ }
    assert.equal(d.pixels[2], RED, 'the oldest edits were trimmed and stay');
    assert.equal(d.pixels[3], 0);
  });
});

describe('history: structure', () => {
  it('restores layers, cels, frames, tags and props, keeping their identity', () => {
    const { ed, doc, layer, d, events } = setup();
    doc.tags = [{ name: 'idle', from: 0, to: 2, direction: 'forward', loop: true }];
    const [f0, f1, f2] = doc.frames;
    ed.setFrame(1);
    let added;
    ed.history.change('Edit', () => {
      added = D.addLayer(doc, { name: 'Top' });
      layer.cels[1] = d;
      layer.name = 'Renamed';
      layer.visible = false;
      f2.duration = 999;
      D.deleteFrames(doc, 0, 0);
    });
    assert.ok(events.some(([n]) => n === 'structure'));
    assert.equal(doc.frames[0], f1);
    assert.deepEqual([doc.layers.length, doc.frames.length, doc.tags[0].to], [2, 2, 1]);
    ed.history.undo();
    assert.ok(doc.frames[0] === f0 && doc.frames[1] === f1, 'same frame objects');
    assert.equal(ed.frame, 1, 'the frame that moved is found again');
    assert.deepEqual([doc.layers.length, doc.frames.length, doc.tags[0].to, f2.duration], [1, 3, 2, 100]);
    assert.equal(layer.cels[1], null);
    assert.deepEqual([layer.name, layer.visible], ['Layer 1', true]);
    ed.history.redo();
    assert.equal(doc.layers[1], added, 'the same layer object comes back');
    assert.equal(added.name, 'Top');
    assert.deepEqual([doc.frames.length, f2.duration], [2, 999]);
    assert.equal(layer.cels[0], d);
  });
  it('undo / redo go back to the layer and frame of the change; vanished ones are clamped', () => {
    const { ed, doc, layer } = setup({ layers: 3 });
    const moved = doc.layers[2];
    ed.setLayer(2);
    ed.history.change('Move layer', () => { doc.layers.splice(1, 0, ...doc.layers.splice(2, 1)); });
    ed.setLayer(1);
    ed.history.undo();
    assert.equal(doc.layers[ed.layer], moved, 'the moved layer stays current');
    ed.history.redo();
    assert.equal(doc.layers[ed.layer], moved);
    const d2 = D.newDrawing(doc, layer);
    layer.cels[2] = d2;
    ed.setLayer(0);
    ed.setFrame(2);
    paintPixels(ed, d2, [[1, 1]], RED);
    ed.setFrame(0);
    ed.history.undo();
    assert.equal(ed.frame, 2, 'undo shows the frame it changed');
    ed.setFrame(1);
    ed.history.redo();
    assert.equal(ed.frame, 2);
    ed.setLayer(2);
    ed.history.change('Delete', () => { D.deleteFrames(doc, 1, 2); doc.layers.splice(2, 1); });
    assert.deepEqual([ed.frame, ed.layer], [0, 1], 'clamped');
  });
  it('structure + pixels in one stroke undo as one step', () => {
    const { ed, doc } = setup();
    const layer = doc.layers[0];
    ed.setFrame(1);
    ed.history.beginGroup('Pencil');
    let d;
    ed.history.change('New drawing', () => { d = D.newDrawing(doc, layer); layer.cels[1] = d; });
    ed.history.beginPixels(d);
    d.pixels[9] = RED;
    ed.history.endGroup('Pencil');
    assert.equal(ed.history.undoStack.length, 1);
    assert.equal(ed.history.undoLabel, 'Pencil');
    ed.history.undo();
    assert.equal(layer.cels[1], null);
    ed.history.redo();
    assert.equal(layer.cels[1], d);
    assert.equal(d.pixels[9], RED);
  });
  it('amend folds more changes into the newest entry, refuses older ones; discard drops it', () => {
    const { ed, doc, d } = setup();
    doc.tags = [{ name: 'idle', from: 0, to: 2, direction: 'forward', loop: true }];
    ed.history.markSaved();
    ed.history.change('Animation direction', () => { doc.tags[0].direction = 'pingpong'; });
    const e = ed.history.undoStack.at(-1);
    ed.history.amend(e, () => { doc.tags[0].loop = false; });
    assert.equal(ed.history.undoStack.length, 1);
    ed.history.undo();
    assert.deepEqual([doc.tags[0].direction, doc.tags[0].loop], ['forward', true]);
    ed.history.redo();
    assert.deepEqual([doc.tags[0].direction, doc.tags[0].loop], ['pingpong', false]);
    assert.ok(ed.history.discard(e));
    assert.deepEqual([doc.tags[0].direction, doc.tags[0].loop], ['forward', true]);
    assert.ok(!ed.history.canUndo && !ed.history.canRedo && !ed.history.dirty);
    ed.history.change('Rename', () => { doc.layers[0].name = 'A'; });
    const old = ed.history.undoStack.at(-1);
    paintPixels(ed, d, [[0, 0]], RED);
    assert.equal(ed.history.amend(old, () => { doc.layers[0].name = 'B'; }), false);
    assert.equal(doc.layers[0].name, 'A');
  });
});

describe('history: dirty tracking by identity', () => {
  it('markSaved(id) marks the state a save snapshot had, not the state after it', () => {
    const { ed, d } = setup();
    paintPixels(ed, d, [[0, 0]], RED);
    const marker = ed.history.contentId; // taken when the save copied the doc
    ed.history.undo();
    paintPixels(ed, d, [[1, 1]], BLUE); // made while the PUT ran
    ed.history.markSaved(marker);
    assert.ok(ed.history.dirty);
    ed.history.undo();
    ed.history.redo();
    assert.ok(ed.history.dirty);
  });
  it('selection-only entries are undoable but never dirty; an entry touched in place is', () => {
    const { ed, d } = setup();
    paintPixels(ed, d, [[0, 0]], RED);
    ed.history.markSaved();
    let v = 0;
    ed.history.record('Select all', { undo: () => { v = 0; }, redo: () => { v = 1; } }, { content: false });
    v = 1;
    assert.ok(!ed.history.dirty, 'selecting does not make the doc dirty');
    ed.history.undo();
    assert.equal(v, 0);
    assert.ok(!ed.history.dirty);
    ed.history.undo(); // the paint
    assert.ok(ed.history.dirty);
    ed.history.redo();
    assert.ok(!ed.history.dirty);
    ed.history.touch();
    assert.ok(ed.history.dirty, 'the newest entry updated in place is a new state');
  });
});

describe('history: whole-doc pixel rewrites', () => {
  it('resize, paint, resize, undo x3, redo: the stroke is not back (fuzz BUG-1); all-pixels on each step', () => {
    const { ed, doc, d } = setup();
    let n = 0;
    ed.on('all-pixels', () => { n++; });
    const resize = (w, h) => ed.history.change('Resize', () => {
      d.pixels = copyRect(d.pixels, doc.width, doc.height, { x: 0, y: 0, w, h });
      doc.width = w;
      doc.height = h;
    }, { pixels: true });
    resize(6, 6);
    paintPixels(ed, d, [[2, 2]], RED);
    resize(8, 8);
    assert.equal(n, 2, 'only for every-drawing changes');
    ed.history.undo();
    ed.history.undo();
    assert.equal(d.pixels[2 * 6 + 2], 0, 'stroke undone');
    ed.history.undo();
    assert.equal(n, 4);
    ed.history.redo();
    assert.equal(doc.width, 6);
    assert.equal(d.pixels[2 * 6 + 2], 0, 'redoing the first resize does not bring the later stroke');
    ed.history.redo();
    assert.equal(d.pixels[2 * 6 + 2], RED);
  });
  it('stored snapshots are never the live array', () => {
    const { ed, d } = setup();
    ed.history.change('Merge', () => { d.pixels = d.pixels.slice(); d.pixels[3] = BLUE; }, { pixels: [d] });
    d.pixels[4] = RED; // writes into the live array must not reach the stored states
    ed.history.undo();
    ed.history.redo();
    d.pixels[5] = RED;
    ed.history.undo();
    assert.equal(d.pixels[4], 0);
    ed.history.redo();
    assert.deepEqual([d.pixels[3], d.pixels[4], d.pixels[5]], [BLUE, 0, 0]);
  });
});
