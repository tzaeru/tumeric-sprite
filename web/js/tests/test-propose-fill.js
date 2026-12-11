import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import * as D from '../doc.js';
import * as P from '../proposal.js';
import * as PF from '../propose-fill.js';
import { rectMask } from '../selection.js';
import { rgba } from '../pixels.js';
import { patchFill } from '../propose/patch-engine.js';

// Synthetic fixtures only: flat colours and stripes.
const RED = rgba(200, 40, 40);
const BLUE = rgba(40, 40, 200);
const GREEN = rgba(40, 200, 40);
const SAND = rgba(230, 210, 160);

// 6x4, two frames. "Sky" (bottom) holds drawing A: red on row 0, blue on row 1, in both frames;
// "Hills" (top) a green pixel at (5, 3) in frame 2 only; "Sketch" is a guide layer.
function setup() {
  const ed = createEditor();
  const doc = D.createDoc(6, 4, { frames: 2, layers: 3 });
  const [sky, hills, sketch] = doc.layers;
  sky.name = 'Sky';
  hills.name = 'Hills';
  sketch.name = 'Sketch';
  sketch.reference = true;
  const a = D.newDrawing(doc, sky);
  for (let x = 0; x < 6; x++) { a.pixels[x] = RED; a.pixels[6 + x] = BLUE; }
  sky.cels = [a, a];
  const g = D.newDrawing(doc, hills);
  g.pixels[3 * 6 + 5] = GREEN;
  hills.cels = [null, g];
  const s = D.newDrawing(doc, sketch);
  s.pixels[0] = SAND;
  sketch.cels = [s, s];
  ed.setDoc(doc);
  ed.setLayer(0);
  return { ed, doc, sky, hills, sketch, a, g };
}

const select = (ed, r) => { ed.selection = { mask: rectMask(ed.doc.width, ed.doc.height, r), floating: null, version: 1, bounds: r }; };

describe('propose fill: the target and the mask', () => {
  it('needs a selection on a visible, unlocked layer that is not a guide', () => {
    const { ed, sky, a } = setup();
    assert.ok(/Select the area to fill first/.test(PF.fillTarget(ed).problem));
    select(ed, { x: 0, y: 1, w: 3, h: 2 });
    const t = PF.fillTarget(ed);
    assert.deepEqual([t.layer, t.layerIndex, t.frame, t.drawing], [sky, 0, 0, a]);
    sky.locked = true;
    assert.ok(/locked/.test(PF.fillTarget(ed).problem));
    sky.locked = false;
    sky.visible = false;
    assert.ok(/hidden/.test(PF.fillTarget(ed).problem));
    ed.setLayer(2);
    assert.ok(/guide layer/.test(PF.fillTarget(ed).problem));
    ed.setLayer(1);
    assert.equal(PF.fillTarget(ed).drawing, null, 'an empty frame can be filled');
  });
  it('"Only where the layer is empty" leaves the hand-drawn pixels out of the mask', () => {
    const { a } = setup();
    const selection = rectMask(6, 4, { x: 0, y: 1, w: 3, h: 2 }); // row 1 drawn, row 2 empty
    const only = PF.fillMask(selection, a, true);
    assert.deepEqual([only.count, only.kept], [3, 3]);
    assert.deepEqual(Array.from(only.mask.slice(6, 18)), [0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
    const all = PF.fillMask(selection, a, false);
    assert.deepEqual([all.count, all.kept], [6, 0]);
    assert.deepEqual(Array.from(all.mask), Array.from(selection));
    assert.equal(PF.fillMask(selection, null, true).count, 6, 'no drawing: the whole selection');
  });
  it('the context is the layer as it looks: its drawing with its proposal over it', () => {
    const { doc, sky, a } = setup();
    P.addProposalLayer(sky, { visible: false });
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels[2] = GREEN; // over red
    a.proposal.pixels[13] = GREEN; // on nothing
    const c = PF.layerContext(doc, sky, 0);
    assert.deepEqual([c[0], c[2], c[6], c[13], c[20]], [RED, GREEN, BLUE, GREEN, 0], 'a hidden proposal counts too');
  });
});

describe('propose fill: sources', () => {
  it('this layer is the context buffer itself; other layers are off; guides and empty layers are not offered', () => {
    const { doc } = setup();
    const context = PF.layerContext(doc, doc.layers[0], 0);
    const items = PF.sourceCatalog({ doc, layerIndex: 0, context });
    assert.deepEqual(items.map((c) => [c.id, c.group, c.checked]), [['self', '', true], ['layer:1', '', false]]);
    assert.equal(items[0].source.pixels, context, 'the same buffer: the engine recognises the target by it');
    const hills = items[1].source;
    assert.deepEqual([hills.width, hills.height, hills.pixels[23]], [6, 4, GREEN], 'the first frame that has pixels (frame 2)');
  });
  it('another layer gives its hand-drawn pixels only, from its first frame with any', () => {
    const { doc, hills, g } = setup();
    P.addProposalLayer(hills);
    g.proposal = D.newProposalDrawing(doc);
    g.proposal.pixels[0] = RED;
    const blank = D.newDrawing(doc, hills); // an empty drawing first: skipped
    hills.cels = [blank, g];
    const [s] = PF.layerSources(doc, 0);
    assert.equal(s.pixels, g.pixels);
    assert.equal(s.pixels[0], 0, 'not its proposal');
  });
  it('layers of other sprites are on by default when their name makes the same file name', () => {
    const { doc } = setup();
    const other = D.createDoc(8, 5, { layers: 4 });
    const names = ['sky', 'Hills', 'Back Sky', 'Sky'];
    other.layers.forEach((l, i) => {
      l.name = names[i];
      const d = D.newDrawing(other, l);
      d.pixels[i] = SAND;
      l.cels[0] = d;
    });
    other.layers[3].reference = true; // a guide "Sky": not offered
    const found = [{ path: 'sprites/far.tqsprite', layers: PF.layerSources(other) }];
    const items = PF.sourceCatalog({ doc, layerIndex: 0, context: new Uint32Array(24), others: found });
    const far = items.filter((c) => c.group === 'sprites/far.tqsprite');
    assert.deepEqual(far.map((c) => [c.label, c.checked]), [['sky', true], ['Hills', false], ['Back Sky', false]]);
    assert.deepEqual([far[0].source.width, far[0].source.height], [8, 5], 'their own size');
    assert.equal(far[0].id, 'file:sprites/far.tqsprite#0');
  });
  it('buildRequest: the engine contract, with only the chosen sources', () => {
    const { ed, doc } = setup();
    select(ed, { x: 0, y: 2, w: 6, h: 2 });
    const t = PF.fillTarget(ed);
    const { mask } = PF.fillMask(t.selection, t.drawing, true);
    const context = PF.layerContext(doc, t.layer, 0);
    const composite = PF.viewComposite(ed, 0);
    const items = PF.sourceCatalog({ doc, layerIndex: 0, context });
    const req = PF.buildRequest({
      doc, mask, context, composite, sources: items.filter((c) => c.checked).map((c) => c.source),
      palette: [RED, BLUE], params: { seed: 3 }, prompt: undefined,
    });
    assert.deepEqual(Object.keys(req), ['width', 'height', 'mask', 'context', 'composite', 'sources', 'palette', 'prompt', 'params']);
    assert.deepEqual([req.width, req.height, req.prompt, req.params], [6, 4, '', { seed: 3 }]);
    assert.ok(req.palette instanceof Uint32Array && req.palette[1] === BLUE);
    assert.equal(req.sources.length, 1);
    assert.deepEqual(Object.keys(req.sources[0]), ['label', 'width', 'height', 'pixels']);
    assert.equal(req.sources[0].pixels, req.context);
    assert.deepEqual([req.composite[0], req.composite[1]], [SAND, RED], "the frame as the view shows it, guide layer too");
  });
});

describe('propose fill: preview and keep', () => {
  it('placeResult replaces the masked cells of the proposal, transparent ones too', () => {
    const { doc, sky, a } = setup();
    P.addProposalLayer(sky);
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels[12] = GREEN; // inside the mask: replaced
    a.proposal.pixels[0] = GREEN; // outside: kept
    const mask = rectMask(6, 4, { x: 0, y: 2, w: 2, h: 1 });
    const out = PF.placeResult(doc, sky, 0, mask, { rect: { x: 0, y: 2, w: 2, h: 1 }, pixels: Uint32Array.from([0, SAND]) });
    assert.deepEqual([out[0], out[12], out[13]], [GREEN, 0, SAND]);
    assert.equal(a.proposal.pixels[12], GREEN, 'the document is not touched');
  });
  it('compositeWith shows the result at the layer’s place in the stack, shown even when hidden', () => {
    const { ed, doc, sky, hills } = setup();
    ed.setFrame(1);
    P.addProposalLayer(sky, { visible: false });
    const prop = new Uint32Array(24);
    prop[23] = SAND; // under Hills' green pixel
    prop[22] = SAND;
    const view = PF.compositeWith(ed, 1, 0, prop);
    assert.deepEqual([view[22], view[23]], [SAND, GREEN], 'the layer above still covers it');
    assert.equal(PF.viewComposite(ed, 1)[22], 0, 'the view itself is not changed');
    assert.equal(sky.proposal.visible, false);
    void hills;
  });
  it('keepResult is one undo step that also shows a hidden proposal', () => {
    const { ed, doc, sky, a } = setup();
    P.addProposalLayer(sky, { visible: false });
    select(ed, { x: 1, y: 2, w: 3, h: 1 });
    const t = PF.fillTarget(ed);
    const { mask } = PF.fillMask(t.selection, t.drawing, true);
    const res = PF.keepResult(ed, t, mask, { rect: { x: 1, y: 2, w: 3, h: 1 }, pixels: Uint32Array.from([SAND, SAND, SAND]) });
    assert.ok(!res.problem, res.problem);
    assert.ok(res.revealed);
    assert.deepEqual(Array.from(a.proposal.pixels.slice(12, 18)), [0, SAND, SAND, SAND, 0, 0]);
    assert.equal(sky.proposal.visible, true);
    assert.equal(ed.history.undoStack.length, 1);
    assert.equal(ed.history.undoLabel, 'Propose fill');
    assert.ok(ed.selection?.mask, 'the selection stays');
    ed.history.undo();
    assert.equal(a.proposal, null);
    assert.equal(sky.proposal.visible, false, 'one undo hides it again');
    assert.equal(a.pixels[13], 0, 'the hand-drawn pixels were never touched');
  });
  it('a request from a striped layer with a hole: the patch engine continues the stripes', async () => {
    const ed = createEditor();
    const doc = D.createDoc(24, 12, { layers: 1 });
    const layer = doc.layers[0];
    layer.name = 'Stripes';
    const d = D.newDrawing(doc, layer);
    const stripe = (y) => ((y >> 1) % 2 ? BLUE : SAND);
    for (let y = 0; y < 12; y++) for (let x = 0; x < 24; x++) if (x < 9 || x > 14) d.pixels[y * 24 + x] = stripe(y);
    layer.cels[0] = d;
    ed.setDoc(doc);
    select(ed, { x: 9, y: 0, w: 6, h: 12 });
    const t = PF.fillTarget(ed);
    const { mask, count } = PF.fillMask(t.selection, t.drawing, true);
    assert.equal(count, 72);
    const context = PF.layerContext(doc, layer, 0);
    const [self] = PF.sourceCatalog({ doc, layerIndex: 0, context });
    const req = PF.buildRequest({ doc, mask, context, composite: PF.viewComposite(ed, 0), sources: [self.source], palette: [SAND, BLUE], params: { seed: 1 } });
    const res = await patchFill(req);
    PF.keepResult(ed, t, mask, res);
    for (let y = 0; y < 12; y++) {
      for (let x = 9; x <= 14; x++) assert.equal(d.proposal.pixels[y * 24 + x], stripe(y), `(${x}, ${y})`);
    }
  });
});
