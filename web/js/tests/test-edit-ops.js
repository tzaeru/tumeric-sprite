// Edit › Replace color and Edit › Outline (js/edit-ops.js): scopes, the selection, locked /
// hidden / reference layers, and undo with a real editor and history. The dialogs and the
// whole-sprite undo run in tests/e2e/test_edit_ops.py.
import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import * as D from '../doc.js';
import { rgba } from '../pixels.js';
import * as S from '../selection.js';
import * as E from '../edit-ops.js';

const RED = rgba(255, 0, 0);
const BLUE = rgba(0, 0, 255);
const GREEN = rgba(0, 255, 0);

// Cells set in a mask as "x,y" strings, sorted.
const cellsOf = (m, w) => {
  const out = [];
  for (let i = 0; i < m.length; i++) if (m[i]) out.push(`${i % w},${(i / w) | 0}`);
  return out.sort();
};
const sorted = (list) => list.slice().sort();

// A W x H doc: layer 0 "Back" (drawing A held in frames 0-2), layer 1 "Front" (drawings in
// frames 0 and 2), every drawing with some RED pixels. An editor with selection.js attached.
function setup({ w = 6, h = 4, frames = 3 } = {}) {
  const ed = createEditor();
  const doc = D.createDoc(w, h, { frames, layers: 2 });
  ed.setDoc(doc);
  S.init(ed);
  const [back, front] = doc.layers;
  back.name = 'Back';
  front.name = 'Front';
  const a = D.newDrawing(doc, back);
  back.cels = [a, a, a];
  const b = D.newDrawing(doc, front);
  const c = D.newDrawing(doc, front);
  front.cels = [b, null, c];
  a.pixels.fill(RED, 0, 4); // 4 red
  b.pixels[0] = RED; // 1 red
  b.pixels[1] = BLUE;
  c.pixels.fill(RED, 0, 2); // 2 red
  ed.setLayer(1);
  ed.setFrame(0);
  return { ed, doc, back, front, a, b, c };
}

describe('edit ops: replace color', () => {
  it('this drawing / this layer / whole sprite; held drawings count once', () => {
    const { doc, a, b, c } = setup();
    const plan = (scope, layer = 1, frame = 0) => E.replacePlan(doc, { scope, layer, frame, from: RED, to: GREEN });
    const p1 = plan('drawing');
    assert.deepEqual(p1.drawings.map((t) => t.drawing), [b]);
    assert.deepEqual([p1.pixels, p1.drawingsHit], [1, 1]);
    const p2 = plan('layer');
    assert.deepEqual(p2.drawings.map((t) => t.drawing), [b, c]);
    assert.deepEqual([p2.pixels, p2.drawingsHit], [3, 2]);
    const p3 = plan('sprite');
    assert.equal(p3.drawings.length, 3, 'drawing A is shown in three frames but listed once');
    assert.deepEqual([p3.pixels, p3.drawingsHit], [7, 3]);
    assert.ok(p3.drawings.some((t) => t.drawing === a));
    const held = plan('drawing', 0, 2);
    assert.deepEqual([held.pixels, held.drawingsHit], [4, 1], 'a held drawing in a later frame');
  });
  it('guide (reference) layers are never touched; locked ones are skipped and named; hidden ones are named', () => {
    const { doc, back, front } = setup();
    const ref = D.addLayer(doc, { name: 'Photo', reference: true });
    const rd = D.newDrawing(doc, ref);
    rd.pixels.fill(RED);
    ref.cels = [rd, rd, rd];
    back.locked = true;
    front.visible = false;
    const p = E.replacePlan(doc, { scope: 'sprite', layer: 1, frame: 0, from: RED, to: GREEN });
    assert.deepEqual(p.locked, [back]);
    assert.deepEqual(p.reference, [ref]);
    assert.deepEqual(p.hidden, [front]);
    assert.deepEqual([p.pixels, p.drawingsHit], [3, 2], 'only the hidden (not locked) layer');
    const onLocked = E.replacePlan(doc, { scope: 'layer', layer: 0, frame: 0, from: RED, to: GREEN });
    assert.ok(/locked/.test(onLocked.problem), onLocked.problem);
    assert.equal(onLocked.pixels, 0);
    const onRef = E.replacePlan(doc, { scope: 'drawing', layer: 2, frame: 0, from: RED, to: GREEN });
    assert.ok(/guide layer/.test(onRef.problem), onRef.problem);
    const empty = E.replacePlan(doc, { scope: 'drawing', layer: 1, frame: 1, from: RED, to: GREEN });
    assert.ok(/empty/.test(empty.problem), empty.problem);
  });
  it('the selection limits "this drawing" only; nothing to replace records nothing', () => {
    const { ed, c } = setup();
    ed.setFrame(2);
    S.changeSelection('Select', S.rectMask(6, 4, { x: 1, y: 0, w: 1, h: 1 }));
    const inLayer = E.replacePlan(ed.doc, { scope: 'layer', layer: 1, frame: 2, from: RED, to: GREEN, mask: ed.selection.mask });
    assert.deepEqual([inLayer.masked, inLayer.pixels], [false, 3]);
    const n = ed.history.undoStack.length;
    const r = E.replaceColor(ed, { scope: 'drawing', from: RED, to: GREEN });
    assert.deepEqual([r.masked, r.pixels], [true, 1]);
    assert.deepEqual([c.pixels[0], c.pixels[1]], [RED, GREEN]);
    assert.equal(ed.history.undoStack.length, n + 1);
    const none = E.replaceColor(ed, { scope: 'drawing', from: BLUE, to: GREEN });
    assert.equal(none.pixels, 0);
    assert.equal(ed.history.undoStack.length, n + 1, 'no entry for nothing');
  });
});

describe('edit ops: outline', () => {
  it('outlineCells: 4 sides = the plus, 8 = the ring; only into transparent cells; nothing past the edges', () => {
    const dot = new Uint32Array(25); // 5x5 with one opaque pixel in the middle
    dot[12] = RED;
    const four = E.outlineCells(dot, 5, 5, { sides: 4 });
    assert.equal(four.count, 4);
    assert.deepEqual(cellsOf(four.cells, 5), sorted(['2,1', '1,2', '3,2', '2,3']));
    const eight = E.outlineCells(dot, 5, 5, { sides: 8 });
    assert.equal(eight.count, 8);
    assert.deepEqual(cellsOf(eight.cells, 5), sorted(['1,1', '2,1', '3,1', '1,2', '3,2', '1,3', '2,3', '3,3']));
    dot[13] = BLUE; // right of the dot: opaque, so it is shape too and never painted over
    assert.equal(E.outlineCells(dot, 5, 5, { sides: 4 }).cells[13], 0);
    const block = new Uint32Array(16);
    for (const i of [5, 6, 9, 10]) block[i] = RED;
    assert.equal(E.outlineCells(block, 4, 4, { sides: 4 }).count, 8);
    assert.equal(E.outlineCells(block, 4, 4, { sides: 8 }).count, 12);
    const corner = new Uint32Array(9);
    corner[0] = RED;
    assert.deepEqual(cellsOf(E.outlineCells(corner, 3, 3, { sides: 4 }).cells, 3), sorted(['1,0', '0,1']));
    assert.equal(E.outlineCells(corner, 3, 3, { sides: 8 }).count, 3);
  });

  function one() {
    const ed = createEditor();
    const doc = D.createDoc(5, 5, { frames: 2, layers: 1 });
    ed.setDoc(doc);
    S.init(ed);
    const layer = doc.layers[0];
    const d = D.newDrawing(doc, layer);
    layer.cels = [d, d];
    d.pixels[12] = RED;
    ed.primary = BLUE;
    return { ed, doc, layer, d };
  }
  it('refuses on locked and hidden layers, an empty cel and a transparent color', () => {
    const { ed, layer, d } = one();
    layer.locked = true;
    assert.ok(/locked/.test(E.applyOutline(ed).problem));
    layer.locked = false;
    layer.visible = false;
    assert.ok(/hidden/.test(E.applyOutline(ed).problem));
    layer.visible = true;
    assert.ok(/transparent/.test(E.applyOutline(ed, { color: 0 }).problem));
    layer.cels[1] = null;
    ed.setFrame(1);
    assert.ok(/empty/.test(E.applyOutline(ed).problem));
    assert.equal(ed.history.undoStack.length, 0, 'nothing recorded');
    assert.equal(E.countColor(d.pixels, BLUE), 0);
  });
  it('a selection outlines only its pixels; floating pixels keep the outline as they move', () => {
    const { ed, d } = one();
    d.pixels[0] = RED; // corner pixel, not selected
    S.changeSelection('Select', S.rectMask(5, 5, { x: 2, y: 2, w: 1, h: 1 }));
    const plan = E.applyOutline(ed, { sides: 4 });
    assert.equal(plan.target, 'selection');
    assert.equal(plan.count, 4);
    assert.equal(d.pixels[1], 0, 'the unselected corner pixel gets no outline');
    assert.equal(d.pixels[7], BLUE, 'the outline lies outside the selection');
    ed.history.undo();
    S.nudge(0, 0); // lift: the selected pixel floats
    assert.ok(ed.selection.floating);
    const n = ed.history.undoStack.length;
    const fp = E.applyOutline(ed, { sides: 4 });
    assert.equal(fp.target, 'floating');
    assert.equal(ed.history.undoStack.length, n, 'part of the floating session, like a flip');
    assert.deepEqual([ed.selection.floating.w, ed.selection.floating.h], [3, 3]);
    S.nudge(1, 0);
    S.drop();
    assert.equal(d.pixels[13], RED, 'moved right');
    assert.deepEqual([d.pixels[8], d.pixels[12], d.pixels[14], d.pixels[18]], [BLUE, BLUE, BLUE, BLUE]);
    ed.history.undo();
    assert.equal(d.pixels[12], RED, 'one undo puts the pixel back');
    assert.equal(E.countColor(d.pixels, BLUE), 0);
  });
});
