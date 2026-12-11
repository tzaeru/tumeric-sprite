import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import * as D from '../doc.js';
import { rgba } from '../pixels.js';
import * as S from '../selection.js';
import * as F from '../frames.js';

const RED = rgba(255, 0, 0);
const BLUE = rgba(0, 0, 255);

describe('selection: masks', () => {
  it('combineMasks: replace, add, subtract, intersect; empty -> null; never mutates', () => {
    const a = S.rectMask(4, 1, { x: 0, y: 0, w: 2, h: 1 }); // 1100
    const b = S.rectMask(4, 1, { x: 1, y: 0, w: 2, h: 1 }); // 0110
    assert.deepEqual(Array.from(S.combineMasks(a, b, 'replace')), [0, 1, 1, 0]);
    assert.deepEqual(Array.from(S.combineMasks(a, b, 'add')), [1, 1, 1, 0]);
    assert.deepEqual(Array.from(S.combineMasks(a, b, 'subtract')), [1, 0, 0, 0]);
    assert.deepEqual(Array.from(S.combineMasks(a, b, 'intersect')), [0, 1, 0, 0]);
    assert.deepEqual(Array.from(S.combineMasks(null, b, 'add')), [0, 1, 1, 0]);
    assert.equal(S.combineMasks(null, b, 'subtract'), null);
    assert.equal(S.combineMasks(a, a, 'subtract'), null);
    assert.deepEqual(Array.from(a), [1, 1, 0, 0]);
  });
  it('polygonMask (lasso): filled and symmetric, concave notches stay out, lines and clipping', () => {
    const t = S.polygonMask(11, 8, [[5, 0], [10, 7], [0, 7]]);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 11; x++) assert.equal(t[y * 11 + x], t[y * 11 + (10 - x)], `mirror ${x},${y}`);
    }
    assert.deepEqual([t[0 * 11 + 5], t[0 * 11 + 4], t[7 * 11 + 0], t[4 * 11 + 5], t[2 * 11 + 1]], [1, 0, 1, 1, 0],
      'apex, beside the apex, corner, inside, outside');
    const u = S.polygonMask(12, 10, [[1, 1], [3, 1], [3, 6], [8, 6], [8, 1], [10, 1], [10, 8], [1, 8]]);
    assert.deepEqual([u[3 * 12 + 5], u[3 * 12 + 2], u[3 * 12 + 9], u[7 * 12 + 5]], [0, 1, 1, 1], 'notch, arms, base');
    const line = S.polygonMask(6, 6, [[0, 0], [3, 3]]);
    assert.deepEqual([0, 7, 14, 21].map((i) => line[i]), [1, 1, 1, 1]);
    assert.equal(line.reduce((n, v) => n + v, 0), 4, 'two points select the traced line');
    const big = S.polygonMask(4, 4, [[-5, -5], [10, -5], [10, 10], [-5, 10]]);
    assert.equal(big.reduce((n, v) => n + v, 0), 16, 'points off the canvas are clipped');
  });
  it('transformFloating flips with the mask and rotates around the centre without drift', () => {
    const fl = { x: 10, y: 20, w: 3, h: 1, pixels: Uint32Array.from([RED, 0, BLUE]), mask: Uint8Array.from([1, 0, 1]) };
    const f = S.transformFloating(fl, 'flip-h');
    assert.deepEqual(Array.from(f.pixels), [BLUE, 0, RED]);
    assert.deepEqual([f.x, f.y, f.w, f.h], [10, 20, 3, 1]);
    const r = S.transformFloating(fl, 'rotate');
    assert.deepEqual([r.x, r.y, r.w, r.h], [11, 19, 1, 3]);
    assert.deepEqual(Array.from(r.pixels), [RED, 0, BLUE]);
    const back = S.transformFloating(r, 'rotate');
    assert.deepEqual([back.x, back.y], [10, 20], 'two quarter turns end where they started');
    assert.deepEqual(Array.from(back.pixels), [BLUE, 0, RED]);
    let t = { x: 0, y: 0, w: 4, h: 1, pixels: Uint32Array.from([1, 2, 3, 4]), mask: null };
    for (let i = 0; i < 4; i++) t = S.transformFloating(t, 'rotate');
    assert.deepEqual([t.x, t.y, t.w, t.h], [0, 0, 4, 1]);
    assert.deepEqual(Array.from(t.pixels), [1, 2, 3, 4]);
  });
});

// ---------- the selection model with a real editor and history ----------
function setup(w = 8, h = 6) {
  const ed = createEditor();
  ed.setDoc(D.createDoc(w, h, { frames: 2, layers: 1 }));
  S.init(ed);
  const layer = ed.doc.layers[0];
  const d = D.newDrawing(ed.doc, layer);
  layer.cels[0] = d;
  return { ed, layer, d };
}
const px = (ed, d, x, y) => d.pixels[y * ed.doc.width + x];
const lastStatus = (ed) => {
  const out = { text: '' };
  ed.on('status', (s) => { out.text = s.text; out.kind = s.kind; });
  return out;
};
// One red pixel at (1, 1), selected and nudged dx to the right: floating.
const floatAt = (ed, d, dx = 1) => {
  d.pixels[1 * 8 + 1] = RED;
  S.changeSelection('Select', S.rectMask(8, 6, { x: 1, y: 1, w: 1, h: 1 }));
  S.nudge(dx, 0);
  assert.ok(ed.selection.floating);
};

describe('selection: moving pixels with history', () => {
  it('lift + nudges + drop is one undo step; redo moves again', () => {
    const { ed, d } = setup();
    d.pixels[1 * 8 + 1] = RED;
    d.pixels[1 * 8 + 2] = BLUE;
    S.changeSelection('Select', S.rectMask(8, 6, { x: 1, y: 1, w: 2, h: 1 }));
    const n = ed.history.undoStack.length;
    S.nudge(1, 0);
    assert.ok(ed.selection.floating, 'floating after a nudge');
    assert.equal(px(ed, d, 1, 1), 0, 'lifted pixels leave a hole');
    S.nudge(0, 2);
    S.drop();
    assert.equal(ed.history.undoStack.length, n + 1, 'one entry');
    assert.equal(px(ed, d, 2, 3), RED);
    assert.equal(px(ed, d, 3, 3), BLUE);
    assert.equal(px(ed, d, 1, 1), 0);
    assert.deepEqual(ed.selection.bounds, { x: 2, y: 3, w: 2, h: 1 }, 'the selection follows the pixels');
    ed.history.undo();
    assert.equal(px(ed, d, 1, 1), RED);
    assert.equal(px(ed, d, 2, 3), 0);
    assert.equal(ed.selection.floating, null);
    assert.deepEqual(ed.selection.bounds, { x: 1, y: 1, w: 2, h: 1 });
    ed.history.redo();
    assert.equal(px(ed, d, 3, 3), BLUE);
    assert.equal(px(ed, d, 1, 1), 0);
  });
  it('undo while floating puts the pixels back; redo restores the floating pixels', () => {
    const { ed, d } = setup();
    d.pixels[0] = RED;
    S.changeSelection('Select', S.rectMask(8, 6, { x: 0, y: 0, w: 1, h: 1 }));
    S.nudge(3, 0);
    ed.history.undo();
    assert.equal(px(ed, d, 0, 0), RED);
    assert.equal(ed.selection.floating, null);
    ed.history.redo();
    assert.equal(ed.selection.floating.x, 3);
    assert.equal(px(ed, d, 0, 0), 0);
    S.drop();
    assert.equal(px(ed, d, 3, 0), RED);
  });
  it('a Move click without a drag records nothing; a drag back to the start neither', () => {
    const { ed, d } = setup();
    d.pixels[0] = RED;
    const stroke = (pts) => {
      ed.history.beginGroup('Move');
      const drag = S.beginDrag({ x: pts[0][0], y: pts[0][1] });
      for (const [x, y] of pts.slice(1)) S.dragTo(drag, { x, y });
      S.endDrag(drag);
      return ed.history.endGroup('Move');
    };
    assert.equal(stroke([[0, 0]]), null, 'click');
    assert.equal(stroke([[0, 0], [2, 1], [0, 0]]), null, 'there and back');
    assert.ok(!ed.history.canUndo && !ed.history.dirty);
    assert.equal(d.pixels[0], RED);
    assert.ok(stroke([[0, 0], [2, 1]]), 'a real move is recorded');
    assert.equal(d.pixels[1 * 8 + 2], RED);
  });
  it('paste into an empty cel creates a drawing; one undo removes both', () => {
    const { ed, layer } = setup();
    ed.setFrame(1);
    const clip = { x: 2, y: 2, w: 2, h: 1, pixels: Uint32Array.from([RED, BLUE]), mask: null };
    assert.ok(S.pasteFloating(clip));
    assert.ok(layer.cels[1], 'new drawing');
    assert.equal(layer.cels[1].pixels[2 * 8 + 2], 0, 'not dropped yet');
    S.drop();
    assert.equal(layer.cels[1].pixels[2 * 8 + 3], BLUE);
    ed.history.undo();
    assert.equal(layer.cels[1], null, 'one undo removes paste and drawing');
  });
  it('arrows after Select all say the whole drawing moves (and what falls off)', () => {
    const { ed, d } = setup();
    const st = lastStatus(ed);
    d.pixels[7] = RED;
    S.changeSelection('Select all', S.rectMask(8, 6, { x: 0, y: 0, w: 8, h: 6 }));
    S.nudge(1, 0);
    assert.ok(/Moving the whole drawing/.test(st.text), st.text);
    assert.ok(/1 pixel off the canvas/.test(st.text), st.text);
    assert.equal(st.kind, 'warn');
  });
});

describe('selection: floating pixels stay on their cel', () => {
  it('switching frames drops floating pixels into their own drawing and says so', () => {
    const { ed, d, layer } = setup();
    const st = lastStatus(ed);
    floatAt(ed, d);
    ed.setFrame(1);
    assert.equal(ed.selection.floating, null);
    assert.equal(px(ed, d, 2, 1), RED);
    assert.equal(layer.cels[1], null);
    assert.ok(/Dropped the floating pixels/.test(st.text), st.text);
  });
  it('a structural change drops floating pixels first (make unique keeps them in both frames)', () => {
    const { ed, layer, d } = setup();
    layer.cels[1] = d; // linked in frames 1 and 2
    floatAt(ed, d);
    ed.history.change('Copy to new drawing', () => { F.makeUnique(ed.doc, layer, 0); });
    assert.equal(ed.selection.floating, null);
    assert.equal(layer.cels[0].pixels[1 * 8 + 2], RED, 'the copy has the moved pixels');
    assert.equal(layer.cels[1].pixels[1 * 8 + 2], RED, 'and so does the original');
    const n = ed.history.undoStack.length;
    ed.history.undo();
    ed.history.undo();
    assert.equal(ed.history.undoStack.length, n - 2, 'undo records nothing new');
    assert.equal(ed.history.redoStack.length, 2, 'redo survives');
    assert.equal(d.pixels[1 * 8 + 1], RED, 'back where it was');
  });
  it('undoing a drop made by changing layer goes back to the pixels\' layer (fuzzer BUG-7)', () => {
    const ed = createEditor();
    ed.setDoc(D.createDoc(8, 6, { frames: 1, layers: 2 }));
    S.init(ed);
    const top = ed.doc.layers[1];
    const d = D.newDrawing(ed.doc, top);
    top.cels[0] = d;
    ed.setLayer(1);
    floatAt(ed, d);
    S.clearSelected('Delete');
    ed.history.undo(); // they float again (their session is closed)
    assert.ok(ed.selection.floating, 'undoing Delete brings the floating pixels back');
    ed.setLayer(0); // drops them, recorded as a new entry
    assert.equal(ed.selection?.floating ?? null, null);
    ed.history.undo();
    assert.ok(ed.selection.floating);
    assert.equal(ed.layer, 1, 'the floating pixels are on the current cel');
  });
});
