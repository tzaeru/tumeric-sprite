// frames.js (frames, cels, layers, tags, playback), the timeline actions built on it
// (ui/timeline-actions.js) with a real editor and history, and onion skin in a real View.
import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import { Palette } from '../palette.js';
import * as D from '../doc.js';
import * as F from '../frames.js';
import * as A from '../ui/timeline-actions.js';
import { currentToast, closeToast } from '../ui/toast.js';
import { rgba } from '../pixels.js';
import { View } from '../view.js';

const RED = rgba(255, 0, 0);
const BLUE = rgba(0, 0, 255);
const GREEN = rgba(0, 255, 0);
const OFF = rgba(250, 3, 7); // not a palette color in setup() below

function drawing(doc, layer, color, x = 0) {
  const d = D.newDrawing(doc, layer);
  d.pixels[x] = color;
  return d;
}

const tag = (name, from, to, extra = {}) => ({ name, from, to, direction: 'forward', loop: true, ...extra });
const tagRanges = (doc) => doc.tags.map((t) => [t.name, t.from, t.to]);

describe('frames: insert / delete / move with tags', () => {
  it('addFrameAfter holds, copies or leaves empty and keeps the duration', () => {
    const doc = D.createDoc(4, 1, { frames: 2 });
    const l = doc.layers[0];
    const a = drawing(doc, l, RED);
    l.cels = [a, null];
    doc.frames[0].duration = 250;
    assert.equal(F.addFrameAfter(doc, 0, 'hold'), 1);
    assert.equal(l.cels[1], a);
    assert.equal(doc.frames[1].duration, 250);
    F.addFrameAfter(doc, 1, 'copy');
    assert.ok(l.cels[2] && l.cels[2] !== a, 'copy is a new drawing');
    assert.deepEqual(l.cels[2].pixels, a.pixels);
    F.addFrameAfter(doc, 0, 'empty');
    assert.equal(l.cels[1], null);
    assert.equal(doc.frames.length, 5);
  });
  it('a frame added inside or after a tag\'s last frame extends it; later tags shift, earlier ones stay', () => {
    const doc = D.createDoc(4, 1, { frames: 8 });
    doc.tags = [tag('walk', 0, 2), tag('idle', 3, 5), tag('a', 7, 7)];
    F.addFrameAfter(doc, 2, 'hold');
    assert.deepEqual(tagRanges(doc), [['walk', 0, 3], ['idle', 4, 6], ['a', 8, 8]]);
    F.addFrameAfter(doc, 1, 'hold'); // inside walk
    assert.deepEqual(tagRanges(doc), [['walk', 0, 4], ['idle', 5, 7], ['a', 9, 9]]);
    F.addFrameAfter(doc, 8, 'empty'); // untagged
    assert.deepEqual(tagRanges(doc), [['walk', 0, 4], ['idle', 5, 7], ['a', 10, 10]]);
  });
  it('deleteFrameRange shrinks tags, drops emptied ones and never deletes every frame', () => {
    const doc = D.createDoc(4, 1, { frames: 6 });
    doc.tags = [tag('a', 0, 2), tag('b', 3, 3), tag('c', 4, 5)];
    assert.ok(F.deleteFrameRange(doc, 3, 2));
    assert.deepEqual(tagRanges(doc), [['a', 0, 1], ['c', 2, 3]]);
    assert.equal(doc.frames.length, 4);
    assert.equal(F.deleteFrameRange(doc, 0, 3), false);
    assert.equal(doc.frames.length, 4);
  });
  it('moveFrameRange moves cels and durations, edges refuse; tags follow frames that stay together', () => {
    const doc = D.createDoc(4, 1, { frames: 4 });
    const l = doc.layers[0];
    const ds = [0, 1, 2, 3].map((i) => drawing(doc, l, RED, i));
    l.cels = ds.slice();
    doc.frames.forEach((f, i) => { f.duration = 100 + i; });
    assert.ok(F.moveFrameRange(doc, 1, 2, -1));
    assert.deepEqual(l.cels, [ds[1], ds[2], ds[0], ds[3]]);
    assert.deepEqual(doc.frames.map((f) => f.duration), [101, 102, 100, 103]);
    assert.equal(F.moveFrameRange(doc, 0, 0, -1), false);
    assert.equal(F.moveFrameRange(doc, 2, 3, 1), false);
    const t = D.createDoc(4, 1, { frames: 7 });
    t.tags = [tag('walk', 0, 3), tag('idle', 4, 5), tag('one', 6, 6)];
    F.moveFrameRange(t, 1, 1, 1); // reorder inside walk: unchanged
    assert.deepEqual(tagRanges(t), [['walk', 0, 3], ['idle', 4, 5], ['one', 6, 6]]);
    F.moveFrameRange(t, 4, 5, 1); // the whole idle block: idle follows, the single-frame tag follows its frame
    assert.deepEqual(tagRanges(t), [['walk', 0, 3], ['idle', 5, 6], ['one', 4, 4]]);
    F.moveFrameRange(t, 4, 4, -1); // across the walk / one boundary: walk would split, so it stays put
    assert.deepEqual(tagRanges(t), [['walk', 0, 3], ['idle', 5, 6], ['one', 3, 3]]);
  });
});

describe('frames: cels', () => {
  function row() {
    const doc = D.createDoc(4, 1, { frames: 6 });
    const l = doc.layers[0];
    const a = drawing(doc, l, RED);
    const b = drawing(doc, l, BLUE);
    l.cels = [a, a, null, b, null, null];
    return { doc, l, a, b };
  }
  it('toggle: shown -> empty; empty -> what it hid, else the drawing to the left, right, or the last one', () => {
    const { l, a, b } = row();
    const r = F.toggleCels(l, 1, 1);
    assert.equal(r.shown, null);
    assert.deepEqual([...r.hidden], [[1, a]]);
    assert.equal(F.toggleCels(l, 1, 1).shown, a, 'the left neighbour');
    const mem = { from: 3, to: 3, cels: F.toggleCels(l, 3, 3).hidden };
    assert.equal(F.toggleCels(l, 3, 3, mem).shown, b, 'exactly what was hidden');
    assert.deepEqual(l.cels, [a, a, null, b, null, null]);
    l.cels[3] = null;
    assert.equal(F.toggleCels(l, 4, 4, mem).shown, a, 'memory for other frames does not apply');
    l.cels = [null, null, null, a, null, null];
    assert.equal(F.toggleCels(l, 0, 0).shown, a, 'nothing to the left: the right');
    l.cels = [null, null, null, null, null, null];
    assert.equal(F.toggleCels(l, 1, 1), null);
    assert.equal(F.toggleCels(l, 1, 1, { cels: new Map(), last: a }).shown, a, 'the remembered drawing');
  });
  it('toggle over a range: any shown -> all empty; all empty -> all show', () => {
    const { l, a, b } = row();
    const r = F.toggleCels(l, 1, 3);
    assert.deepEqual([...r.hidden.values()], [a, b]);
    assert.deepEqual(l.cels, [a, null, null, null, null, null]);
    F.toggleCels(l, 2, 4);
    assert.deepEqual(l.cels, [a, null, a, a, a, null]);
    F.toggleCels(l, 2, 4);
    assert.deepEqual(F.toggleCels(l, 1, 3, { from: 1, to: 3, cels: r.hidden }).shown, a);
    assert.deepEqual(l.cels, [a, a, null, b, null, null]);
  });
  it('makeUnique, newBlankDrawing and sameAsPrevious', () => {
    const { doc, l, a } = row();
    const c = F.makeUnique(doc, l, 1);
    assert.ok(c !== a && l.cels[0] === a && l.cels[1] === c);
    assert.deepEqual(c.pixels, a.pixels);
    assert.equal(F.makeUnique(doc, l, 2), null);
    const n = F.newBlankDrawing(doc, l, 2);
    assert.ok(n.pixels.every((p) => p === 0));
    assert.ok(F.sameAsPrevious(l, 4) && l.cels[4] === l.cels[3]);
    assert.equal(F.sameAsPrevious(l, 0), false);
    assert.equal(F.sameAsPrevious(l, 4), false);
  });
});

describe('frames: layers', () => {
  it('duplicateLayer copies drawings and keeps links within the copy; the last layer is never deleted', () => {
    const doc = D.createDoc(4, 1, { frames: 3 });
    const l = doc.layers[0];
    const a = drawing(doc, l, RED);
    l.cels = [a, a, null];
    l.locked = true;
    const c = F.duplicateLayer(doc, 0);
    assert.equal(doc.layers[1], c);
    assert.equal(c.name, 'Layer 1 copy');
    assert.ok(c.cels[0] && c.cels[0] !== a && c.cels[0] === c.cels[1] && c.cels[2] === null);
    assert.deepEqual(c.cels[0].pixels, a.pixels);
    assert.equal(c.locked, false);
    assert.ok(F.deleteLayer(doc, 1));
    assert.equal(F.deleteLayer(doc, 0), null);
    assert.equal(doc.layers.length, 1);
  });
  it('mergeDown composites per frame and keeps linked cels linked', () => {
    const doc = D.createDoc(2, 1, { frames: 5, layers: 2 });
    const [lower, upper] = doc.layers;
    lower.name = 'Body';
    lower.exported = false;
    const a = drawing(doc, lower, RED, 0);
    a.pixels[1] = RED;
    const u = drawing(doc, upper, BLUE, 1);
    const v = drawing(doc, upper, GREEN, 0);
    lower.cels = [a, a, a, null, a];
    upper.cels = [u, u, null, u, v];
    const res = F.mergeDown(doc, 1);
    assert.equal(res, lower);
    assert.equal(doc.layers.length, 1);
    assert.equal(lower.name, 'Body');
    assert.equal(lower.exported, false);
    const c = lower.cels;
    assert.ok(c[0] === c[1], 'frames 1-2 stay linked');
    assert.deepEqual(Array.from(c[0].pixels), [RED, BLUE]);
    assert.equal(c[2], a, 'upper empty: the lower drawing itself');
    assert.deepEqual(Array.from(c[3].pixels), [0, BLUE]);
    assert.ok(c[3] !== c[0]);
    assert.deepEqual(Array.from(c[4].pixels), [GREEN, RED]);
    assert.deepEqual(Array.from(a.pixels), [RED, RED], 'original drawing untouched (undo keeps it)');
    const ids = new Set(F.celRuns(lower).filter((r) => r.drawing).map((r) => r.drawing.id));
    assert.equal(ids.size, 4, 'unique drawing ids within the layer');
  });
  it('mergeDown refuses guide (reference), locked and bottom layers', () => {
    const doc = D.createDoc(2, 1, { layers: 2 });
    assert.ok(F.mergeDownProblem(doc, 0));
    doc.layers[1].reference = true;
    assert.ok(/Guide layers/.test(F.mergeDownProblem(doc, 1)));
    assert.equal(F.mergeDown(doc, 1), null);
    doc.layers[1].reference = false;
    doc.layers[0].locked = true;
    assert.ok(/Unlock/.test(F.mergeDownProblem(doc, 1)));
    doc.layers[0].locked = false;
    assert.equal(F.mergeDownProblem(doc, 1), '');
  });
});

describe('frames: tags and playback', () => {
  it('addTag uses the next free name and color; names stay unique; tagAt picks the given or the shortest tag', () => {
    const doc = D.createDoc(4, 1, { frames: 6 });
    const t1 = F.addTag(doc, 2, 0);
    assert.deepEqual([t1.name, t1.from, t1.to, t1.direction, t1.loop], ['anim', 0, 2, 'forward', true]);
    const t2 = F.addTag(doc, 1, 1);
    assert.equal(t2.name, 'anim2');
    assert.notEqual(t1.color, t2.color);
    assert.equal(F.addTag(doc, 0, 0, { name: 'anim' }), null);
    assert.ok(F.tagNameProblem(doc, ' '));
    assert.equal(F.tagNameProblem(doc, 'anim', t1), '');
    assert.equal(F.tagAt(doc, 1), t2);
    assert.equal(F.tagAt(doc, 1, t1), t1);
    assert.equal(F.tagAt(doc, 2, t2), t1);
    assert.ok(F.removeTag(doc, t1));
    assert.equal(F.uniqueTagName(doc), 'anim');
  });
  it('sequences: all frames, forward, reverse, pingpong (as the Godot export)', () => {
    const doc = D.createDoc(4, 1, { frames: 6 });
    assert.deepEqual(F.playSequence(doc, null), { frames: [0, 1, 2, 3, 4, 5], loop: true });
    assert.deepEqual(F.playSequence(doc, tag('f', 1, 3)).frames, [1, 2, 3]);
    assert.deepEqual(F.playSequence(doc, tag('r', 1, 3, { direction: 'reverse' })).frames, [3, 2, 1]);
    assert.deepEqual(F.playSequence(doc, tag('p', 1, 4, { direction: 'pingpong' })).frames, [1, 2, 3, 4, 3, 2]);
    assert.deepEqual(F.playSequence(doc, tag('p1', 2, 2, { direction: 'pingpong' })).frames, [2]);
    assert.equal(F.playSequence(doc, tag('o', 0, 1, { loop: false })).loop, false);
  });
  it('Player honours per-frame durations with accumulated time', () => {
    const p = new F.Player([0, 1, 2], [100, 300, 50]);
    assert.equal(p.advance(99), 0);
    assert.equal(p.advance(1), 1);
    assert.equal(p.advance(299), 1);
    assert.equal(p.advance(1), 2);
    assert.equal(p.advance(50), 0, 'loops');
    assert.equal(p.advance(100 + 300 + 50 + 100), 1, 'one big step skips whole frames without drift');
  });
  it('Player starts at the current frame when it is in the sequence; one that does not loop stops', () => {
    const d = D.createDoc(4, 1, { frames: 4 });
    const p = F.Player.for(d, tag('pp', 0, 3, { direction: 'pingpong' }), 2);
    assert.deepEqual(p.frames, [0, 1, 2, 3, 2, 1]);
    assert.equal(p.frame, 2);
    assert.equal(p.advance(100), 3);
    assert.equal(p.advance(100), 2);
    const once = F.Player.for(d, tag('once', 1, 3, { direction: 'reverse', loop: false }));
    assert.equal(once.frame, 3);
    assert.equal(once.advance(200), 1);
    assert.equal(once.advance(1000), 1);
    assert.ok(once.done);
  });
});

// ---------- timeline actions with a real editor ----------

// A character-like doc: 1 layer, frames [1500, 150, 150, 1200], drawings A B C D, "idle" 0-3.
function charDoc() {
  const doc = D.createDoc(4, 2, { frames: 4 });
  [1500, 150, 150, 1200].forEach((ms, i) => { doc.frames[i].duration = ms; });
  const l = doc.layers[0];
  l.cels = [0, 1, 2, 3].map((i) => { const d = D.newDrawing(doc, l); d.pixels[i] = RED; return d; });
  doc.tags = [tag('idle', 0, 3, { direction: 'pingpong' })];
  return doc;
}

function setup(doc = charDoc()) {
  const ed = createEditor();
  ed.palette = new Palette({ path: '', name: 't', colors: [{ r: 255, g: 0, b: 0, name: 'Red' }, { r: 0, g: 0, b: 0, name: 'Black' }] });
  ed.setDoc(doc);
  A.init(ed);
  const events = [];
  ed.on('animation', (name) => events.push(name));
  return { ed, doc, events };
}

describe('timeline actions', () => {
  it('N after an animation\'s last frame extends it; "Keep it outside" undoes that in the same step', () => {
    const { ed, doc } = setup();
    closeToast();
    ed.setFrame(1);
    A.newFrame('hold');
    assert.ok(!currentToast(), 'a frame added inside an animation: no toast');
    ed.history.undo();
    ed.setFrame(3);
    A.newFrame('hold');
    assert.deepEqual([ed.frame, doc.tags[0].to], [4, 4]);
    const t = currentToast();
    assert.ok(t && /added to "idle"/.test(t.el.textContent), t?.el.textContent);
    const action = t.el.querySelector('.toast-action');
    assert.equal(action.textContent, 'Keep it outside');
    const steps = ed.history.undoStack.length;
    action.click();
    assert.equal(doc.tags[0].to, 3);
    assert.equal(doc.frames.length, 5, 'the frame stays');
    assert.equal(ed.history.undoStack.length, steps, 'part of the New frame step');
    assert.ok(!currentToast(), 'the toast closed');
    ed.history.undo();
    assert.deepEqual([doc.frames.length, doc.tags[0].to], [4, 3]);
    ed.history.redo();
    assert.deepEqual([doc.frames.length, doc.tags[0].to], [5, 3], 'redo keeps it outside');
  });
  it('"Keep it outside" after another edit is its own step; after an undo it does nothing', () => {
    const { ed, doc } = setup();
    ed.setFrame(3);
    A.newFrame('copy');
    const t = currentToast();
    A.setDuration(4, 4, 90);
    const steps = ed.history.undoStack.length;
    t.el.querySelector('.toast-action').click();
    assert.equal(doc.tags[0].to, 3);
    assert.equal(ed.history.undoStack.length, steps + 1);
    ed.history.undo();
    assert.equal(doc.tags[0].to, 4);
    // undo the new frame, then the action: nothing happens
    ed.setFrame(4); // idle's last frame now
    A.newFrame('hold');
    const t2 = currentToast();
    ed.history.undo();
    const n = doc.frames.length;
    t2.el.querySelector('.toast-action').click();
    assert.equal(doc.frames.length, n);
    assert.equal(ed.history.canRedo, true, 'nothing recorded');
  });
  it('newAnimation: linked frames at the end, outside other animations, selected, one undo step, announced', () => {
    const { ed, doc, events } = setup();
    const last = doc.layers[0].cels[3];
    ed.setFrame(1);
    assert.equal(A.newAnimation({ name: ' blink ', count: '3', duration: '120' }), null);
    assert.deepEqual(tagRanges(doc), [['idle', 0, 3], ['blink', 4, 6]], 'idle (ending on the last frame) did not grow');
    assert.ok(doc.tags[1].color && doc.tags[1].color !== doc.tags[0].color, 'its own color');
    assert.deepEqual(doc.frames.map((f) => f.duration), [1500, 150, 150, 1200, 120, 120, 120]);
    assert.ok(doc.layers[0].cels.slice(4).every((c) => c === last), 'linked to the last frame');
    assert.deepEqual([ed.frame, ed.frameSel.from, ed.frameSel.to], [4, 4, 6]);
    assert.deepEqual(events, ['blink']);
    assert.equal(ed.history.undoStack.length, 1);
    assert.equal(ed.history.undoLabel, 'New animation');
    assert.ok(/already/.test(A.newAnimation({ name: 'blink', count: 2, duration: 100 })));
    for (const bad of [{ name: '' }, { count: 0 }, { count: 1.5 }, { count: F.MAX_NEW_FRAMES + 1 }, { duration: 0 }, { duration: 'abc' }]) {
      assert.ok(A.newAnimation({ name: 'x', count: 2, duration: 100, ...bad }), JSON.stringify(bad));
    }
    assert.equal(ed.history.undoStack.length, 1, 'refused ones record nothing');
    ed.history.undo();
    assert.deepEqual([doc.frames.length, doc.tags.length], [4, 1]);
  });
  it('guide toggle: on = faded reference layer; off = normal layer in the game, snapped; one step each', () => {
    const doc = charDoc();
    D.addLayer(doc, { name: 'Sketch', exported: false }); // an old "not exported" layer: a guide
    const { ed } = setup(doc);
    const [body, sketch] = doc.layers;
    assert.ok(F.isGuide(sketch));
    A.setGuide(0, true);
    assert.deepEqual([body.reference, body.exported, body.opacity, ed.history.undoLabel], [true, true, 128, 'Make guide layer']);
    body.cels[0].pixels[1] = OFF; // a guide may hold any color
    A.toggleGuide(0);
    assert.deepEqual([body.reference, body.exported, body.opacity], [false, true, 128]);
    assert.equal(body.cels[0].pixels[1], ed.palette.snap(OFF), 'snapped to the palette');
    assert.equal(ed.history.undoLabel, 'Make normal layer');
    ed.history.undo();
    assert.deepEqual([body.reference, body.cels[0].pixels[1]], [true, OFF], 'undo brings the color back');
    A.toggleGuide(1);
    assert.deepEqual([sketch.reference, sketch.exported], [false, true], 'turning Guide off puts it in the game');
    assert.ok(!F.isGuide(sketch));
  });
});

describe('onion skin', () => {
  it('neighbour frames show under the current layer and never tint its own pixels', () => {
    // A real View in a hidden box (styled as style.css does: this page has none of it).
    const ed = createEditor();
    const area = document.createElement('div');
    area.style.cssText = 'position: fixed; left: 0; top: 0; width: 160px; height: 160px; display: flex; flex-direction: column; visibility: hidden';
    document.body.append(area);
    const view = new View(ed, area);
    view.container.style.cssText = 'position: relative; flex: 1 1 0; min-height: 0; overflow: hidden';
    view.canvas.style.cssText = 'position: absolute; inset: 0; width: 100%; height: 100%; display: block';
    try {
      const doc = D.createDoc(8, 8, { frames: 3, layers: 1 });
      const l = doc.layers[0];
      const a = drawing(doc, l, rgba(224, 32, 32), 2 * 8 + 2);
      const c = drawing(doc, l, rgba(32, 32, 224), 2 * 8 + 2);
      c.pixels[5 * 8 + 5] = rgba(32, 32, 224);
      l.cels = [a, c, a];
      ed.setDoc(doc);
      const screen = (x, y) => {
        view.render();
        const s = view.scale;
        const px = view.ctx.getImageData(Math.round(view.ox + (x + 0.5) * s), Math.round(view.oy + (y + 0.5) * s), 1, 1).data;
        return [px[0], px[1], px[2]];
      };
      const empty = screen(5, 5);
      ed.setOnion({ on: true, before: 1, after: 1 });
      assert.deepEqual(screen(2, 2), [224, 32, 32], 'frame 1: its own red, not tinted by the blue next frame');
      assert.notEqual(screen(5, 5).join(), empty.join(), 'the next frame shows where this one is empty');
      ed.setFrame(1);
      assert.deepEqual(screen(2, 2), [32, 32, 224], 'frame 2: its own blue over both red neighbours');
    } finally {
      area.remove();
    }
  });
});
