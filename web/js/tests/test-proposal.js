import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import * as D from '../doc.js';
import * as F from '../frames.js';
import * as P from '../proposal.js';
import * as S from '../selection.js';
import { rgba } from '../pixels.js';
import { docFromJson, docToJson } from '../codec.js';
import { exportPlan } from '../docio.js';
import { transformSprite } from '../sprite-ops.js';
import { resizeCanvas } from '../ui/dialog-canvas.js';
import { replaceColor } from '../edit-ops.js';

const RED = rgba(255, 0, 0);
const BLUE = rgba(0, 0, 255);
const GREEN = rgba(0, 255, 0);
const HALF = rgba(0, 0, 255, 128);

// A 4x1 doc, 3 frames; layer "sky" holds drawing A (red at x 0) in frames 1-2 (linked), B in 3.
function setup() {
  const ed = createEditor();
  const doc = D.createDoc(4, 1, { frames: 3, layers: 2 });
  const [sky, top] = doc.layers;
  sky.name = 'sky';
  top.name = 'top';
  const a = D.newDrawing(doc, sky);
  a.pixels[0] = RED;
  const b = D.newDrawing(doc, sky);
  b.pixels[3] = RED;
  sky.cels = [a, a, b];
  ed.setDoc(doc);
  ed.setLayer(0);
  return { ed, doc, sky, top, a, b };
}

const px = (d) => Array.from(d.pixels);

describe('proposal layers: model and compositing', () => {
  it('a proposal hangs off its drawing: linked frames share it, copies copy it', () => {
    const { doc, sky, a } = setup();
    P.addProposalLayer(sky);
    assert.deepEqual(sky.proposal, { visible: true, inGame: false }, 'off the game by default');
    const p = P.ensureSideDrawing(doc, sky, 0, 'proposal');
    assert.equal(a.proposal, p);
    assert.equal(D.sideDrawing(sky, 1, 'proposal'), p, 'frame 2 shows the same drawing, so the same proposal');
    assert.equal(D.sideDrawing(sky, 2, 'proposal'), null);
    p.pixels[1] = BLUE;
    const copy = D.copyDrawing(doc, sky, a);
    assert.ok(copy.proposal && copy.proposal !== p && copy.proposal.pixels[1] === BLUE);
    assert.deepEqual(D.allDrawings(doc).length, 3, 'A, its proposal and B');
    assert.deepEqual(D.findDrawing(doc, p), { l: 0, f: 0, side: 'proposal', owner: a });
    D.insertFrame(doc, 3, { source: 0, mode: 'copy' });
    assert.ok(sky.cels[3].proposal && sky.cels[3].proposal !== p, 'a copied frame copies the proposal');
    assert.ok(P.canHaveProposal(sky));
    sky.reference = true;
    assert.ok(!P.canHaveProposal(sky), 'guide layers never get one');
  });
  it('compositeFrame: right above its own drawing in the view, in the export only when in game', () => {
    const { doc, sky, top, a } = setup();
    P.addProposalLayer(sky);
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels[0] = BLUE; // over the red pixel
    a.proposal.pixels[1] = BLUE;
    const t = D.newDrawing(doc, top);
    t.pixels[1] = GREEN; // the layer above covers the proposal
    top.cels[0] = t;
    assert.deepEqual(Array.from(D.compositeFrame(doc, 0)), [BLUE, GREEN, 0, 0]);
    assert.deepEqual(Array.from(D.compositeFrame(doc, 0, { mode: 'export' })), [RED, GREEN, 0, 0], 'not in the game');
    sky.proposal.inGame = true;
    assert.deepEqual(Array.from(D.compositeFrame(doc, 0, { mode: 'export' })), [BLUE, GREEN, 0, 0]);
    sky.proposal.visible = false;
    assert.deepEqual(Array.from(D.compositeFrame(doc, 0)), [RED, GREEN, 0, 0], 'its eye hides it in the view');
    assert.deepEqual(Array.from(D.compositeFrame(doc, 0, { mode: 'export' })), [BLUE, GREEN, 0, 0], '... but not from the game');
    sky.proposal.visible = true;
    const ed = { showProposals: false };
    assert.deepEqual(Array.from(D.compositeFrame(doc, 0, { proposals: P.viewProposals(ed) })), [RED, GREEN, 0, 0], 'the global toggle');
    assert.ok(!P.previewProposals(ed)(sky), 'the preview follows the view');
    ed.showProposals = true;
    assert.ok(P.previewProposals(ed)(sky));
    sky.exported = false;
    assert.deepEqual(Array.from(D.compositeFrame(doc, 0, { mode: 'export' })), [0, GREEN, 0, 0], 'never without its layer');
    const sides = [];
    D.compositeFrame(doc, 0, { after: (i, out, r, side) => sides.push(`${i}${side[0]}:${out[0] === BLUE ? 'B' : out[0] === RED ? 'R' : '-'}`) });
    assert.deepEqual(sides, ['0d:R', '0p:B', '1d:B', '1p:B'], 'after() runs after the drawing, then after its proposal');
  });
  it('the export plan names the layers that bring their proposal', () => {
    const { doc, sky, top } = setup();
    top.cels[0] = D.newDrawing(doc, top);
    doc.exportSettings = { ...doc.exportSettings, mode: 'layers', name: 'room' };
    P.addProposalLayer(sky, { inGame: true });
    P.addProposalLayer(top);
    const plan = exportPlan(doc, 'sprites/room.tqsprite');
    assert.deepEqual(plan.units.map((u) => [u.name, u.proposals]), [['room-sky', [0]], ['room-top', []]]);
    assert.deepEqual(plan.proposals, ['sky']);
    sky.exported = false;
    assert.deepEqual(exportPlan(doc, 'sprites/room.tqsprite').proposals, [], 'a layer left out takes its proposal with it');
  });
});

describe('proposal layers: file format (codec)', () => {
  it('a sprite without proposals keeps its JSON; with them, the keys go where the format says', async () => {
    const { doc, sky, a, b } = setup();
    const plain = await docToJson(doc);
    assert.ok(!JSON.stringify(plain).includes('proposal'));
    P.addProposalLayer(sky, { visible: false, inGame: true });
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels[2] = BLUE;
    b.proposal = D.newProposalDrawing(doc); // empty: not written
    const j = await docToJson(doc);
    assert.deepEqual(Object.keys(j.layers[0]), ['name', 'visible', 'locked', 'export', 'front', 'reference', 'opacity', 'proposal', 'cels', 'drawings']);
    assert.deepEqual(j.layers[0].proposal, { visible: false, game: true });
    assert.deepEqual(Object.keys(j.layers[0].drawings[0]), ['x', 'y', 'w', 'h', 'rgba', 'proposal']);
    const { x, y, w, h } = j.layers[0].drawings[0].proposal;
    assert.deepEqual([x, y, w, h], [2, 0, 1, 1], 'cropped like a drawing');
    assert.deepEqual(Object.keys(j.layers[0].drawings[1]), ['x', 'y', 'w', 'h', 'rgba']);
    assert.ok(!('proposal' in j.layers[1]));
    const back = await docFromJson(JSON.parse(JSON.stringify(j)));
    assert.deepEqual(back.layers[0].proposal, { visible: false, inGame: true });
    assert.deepEqual(px(back.layers[0].cels[1].proposal), [0, 0, BLUE, 0], 'linked frames share the proposal');
    assert.equal(back.layers[0].cels[0].proposal, back.layers[0].cels[1].proposal);
    assert.equal(back.layers[0].cels[2].proposal, null);
    assert.deepEqual(await docToJson(back), j, 'a second round trip changes nothing');
  });
  it('an empty drawing keeps its proposal; proposals without a proposal layer are not written', async () => {
    const { doc, sky, a } = setup();
    a.pixels.fill(0);
    P.addProposalLayer(sky);
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels[3] = GREEN;
    let j = await docToJson(doc);
    assert.deepEqual([j.layers[0].drawings[0].w, j.layers[0].drawings[0].rgba], [0, '']);
    assert.equal(j.layers[0].drawings[0].proposal.x, 3);
    sky.proposal = null;
    j = await docToJson(doc);
    assert.ok(!JSON.stringify(j).includes('proposal'));
  });
});

describe('proposal layers: history and the editor side', () => {
  it('adding, painting, flags and deleting are undoable and make the doc dirty', () => {
    const { ed, doc, sky, a } = setup();
    ed.history.change('Add proposal layer', () => P.addProposalLayer(sky));
    ed.setLayer(0, 'proposal');
    assert.equal(ed.side, 'proposal');
    assert.equal(ed.currentDrawing(), null, 'nothing proposed yet');
    let p;
    ed.history.change('New proposal', () => { p = P.ensureSideDrawing(doc, sky, 0, 'proposal'); });
    assert.equal(ed.currentDrawing(), p);
    assert.equal(ed.currentCel(), a);
    ed.history.beginPixels(p);
    p.pixels[1] = BLUE;
    ed.history.endPixels('Pencil');
    ed.history.change('Proposal in the game', () => { sky.proposal = { ...sky.proposal, inGame: true }; });
    assert.ok(ed.history.dirty);
    ed.history.change('Delete proposal layer', () => P.removeProposalLayer(sky));
    assert.equal(sky.proposal, null);
    assert.equal(a.proposal, null);
    assert.equal(ed.side, 'drawing', 'the side goes back when the proposal layer goes');
    ed.history.undo(); // delete
    assert.deepEqual(sky.proposal, { visible: true, inGame: true });
    assert.equal(a.proposal, p, 'the drawing has its proposal back');
    ed.history.undo(); // in game
    assert.equal(sky.proposal.inGame, false);
    ed.history.undo(); // the stroke: undo goes back to the proposal side to show it
    assert.equal(p.pixels[1], 0);
    assert.deepEqual([ed.layer, ed.side], [0, 'proposal']);
    ed.history.undo(); // new proposal
    assert.equal(a.proposal, null);
    ed.history.undo(); // add proposal layer
    assert.equal(sky.proposal, null);
    assert.equal(ed.side, 'drawing');
    assert.ok(!ed.history.dirty);
    for (let i = 0; i < 4; i++) ed.history.redo();
    assert.equal(a.proposal, p);
    assert.equal(p.pixels[1], BLUE);
    ed.history.redo();
    assert.deepEqual([sky.proposal, a.proposal], [null, null], 'redo deletes it again');
  });
  it('changing layer goes back to the drawing side unless asked; setSide needs a proposal layer', () => {
    const { ed, sky } = setup();
    assert.equal(ed.setSide('proposal'), false);
    P.addProposalLayer(sky);
    const events = [];
    ed.on('layer', (l) => events.push(l));
    assert.equal(ed.setSide('proposal'), true);
    assert.deepEqual(events, [0], 'a side change is a layer event');
    ed.setLayer(1);
    assert.deepEqual([ed.layer, ed.side], [1, 'drawing']);
    ed.setLayer(1, 'proposal');
    assert.equal(ed.side, 'drawing', 'that layer has none');
    ed.setLayer(0, 'proposal');
    ed.setLayer(0);
    assert.equal(ed.side, 'drawing', 'the same layer, its drawing row');
  });
  it('whole-sprite operations rewrite proposals too, in one undo step', () => {
    const { ed, doc, sky, a } = setup();
    P.addProposalLayer(sky);
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels[1] = BLUE;
    ed.history.change('Flip', () => transformSprite(doc, 'flip-h'), { pixels: true });
    assert.deepEqual(px(a), [0, 0, 0, RED]);
    assert.deepEqual(px(a.proposal), [0, 0, BLUE, 0]);
    ed.history.change('Canvas size', () => resizeCanvas(doc, 2, 1, 'e'), { pixels: true });
    assert.deepEqual(px(a.proposal), [BLUE, 0]);
    ed.history.undo();
    ed.history.undo();
    assert.deepEqual(px(a.proposal), [0, BLUE, 0, 0]);
    // Replace color in the whole sprite reaches proposals; "this drawing" is the side worked on.
    a.proposal.pixels[0] = RED;
    let r = replaceColor(ed, { scope: 'sprite', from: RED, to: GREEN });
    assert.equal(r.pixels, 3, 'A, B and the proposal of A');
    assert.deepEqual(px(a.proposal), [GREEN, BLUE, 0, 0]);
    ed.history.undo();
    ed.setLayer(0, 'proposal');
    r = replaceColor(ed, { scope: 'drawing', from: RED, to: GREEN });
    assert.equal(r.pixels, 1);
    assert.deepEqual([a.pixels[0], a.proposal.pixels[0]], [RED, GREEN], 'only the proposal changed');
  });
  it('duplicate carries the proposal layer; merge down refuses proposal pixels, like guide layers', () => {
    const { doc, sky, a } = setup();
    P.addProposalLayer(sky, { inGame: true });
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels[2] = BLUE;
    const copy = F.duplicateLayer(doc, 0);
    assert.deepEqual(copy.proposal, { visible: true, inGame: true });
    assert.ok(copy.proposal !== sky.proposal);
    const cp = copy.cels[0].proposal;
    assert.ok(cp && cp !== a.proposal && cp.pixels[2] === BLUE, 'its own copy of the proposal');
    assert.equal(copy.cels[0], copy.cels[1], 'still linked');
    assert.ok(/proposal pixels cannot be merged \("sky copy"/.test(F.mergeDownProblem(doc, 1)));
    assert.ok(/proposal pixels cannot be merged \("sky copy"/.test(F.mergeDownProblem(doc, 2)), 'into a layer with them neither');
    assert.equal(F.mergeDown(doc, 1), null);
    assert.equal(doc.layers.length, 3);
    cp.pixels[2] = 0;
    a.proposal.pixels[2] = 0;
    assert.equal(F.mergeDownProblem(doc, 1), '', 'empty proposals do not stop a merge');
  });
});

describe('proposal layers: operations', () => {
  it('Merge into drawing blends the proposal in (the selection only, when given) as one undo step', () => {
    const { ed, doc, sky, a } = setup();
    P.addProposalLayer(sky);
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels.set([HALF, BLUE, 0, GREEN]);
    const before = px(a);
    let res = P.mergeProposal(ed, 0, 1, { mask: Uint8Array.from([1, 1, 0, 0]) });
    assert.equal(res.count, 2);
    assert.deepEqual(px(a).slice(1), [BLUE, 0, 0]);
    assert.ok(a.pixels[0] !== RED && (a.pixels[0] >>> 24) === 255, 'a half-transparent pixel is blended over the red one');
    assert.deepEqual(px(a.proposal), [0, 0, 0, GREEN], 'only the selected pixels left the proposal');
    assert.equal(ed.history.undoStack.length, 1);
    ed.history.undo();
    assert.deepEqual(px(a), before);
    assert.deepEqual(px(a.proposal), [HALF, BLUE, 0, GREEN]);
    res = P.mergeProposal(ed, 0, 0);
    assert.equal(res.count, 3);
    assert.ok(!D.hasPixels(a.proposal));
    assert.ok(/no proposal pixels/.test(P.mergeProposal(ed, 0, 0).problem));
    assert.ok(/no proposal pixels/.test(P.mergeProposal(ed, 0, 2).problem), 'drawing B has none');
    sky.locked = true;
    ed.history.undo();
    assert.ok(/locked/.test(P.mergeProposal(ed, 0, 0).problem), 'the padlock covers the proposal');
  });
  it('Clear proposal empties it as one undo step', () => {
    const { ed, doc, sky, a } = setup();
    P.addProposalLayer(sky);
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels.set([BLUE, 0, BLUE, 0]);
    const res = P.clearProposal(ed, 0, 1);
    assert.deepEqual(res.rect, { x: 0, y: 0, w: 3, h: 1 });
    assert.ok(!D.hasPixels(a.proposal));
    ed.history.undo();
    assert.deepEqual(px(a.proposal), [BLUE, 0, BLUE, 0]);
  });
  it('writeProposal (the Propose fill hook) makes what is missing and is one undo step', () => {
    const { ed, doc, sky, top } = setup();
    const events = [];
    ed.on('pixels', (e) => events.push(e));
    // Layer "top" has no proposal layer and frame 2 is empty: all of it is made on demand.
    const res = P.writeProposal(ed, 1, 1, { x: 2, y: 0, w: 3, h: 1 }, Uint32Array.from([BLUE, GREEN, RED]), { mask: Uint8Array.from([1, 0, 1]) });
    assert.ok(!res.problem, res.problem);
    assert.deepEqual(top.proposal, { visible: true, inGame: false });
    const d = top.cels[1];
    assert.ok(d && !D.hasPixels(d), 'an empty hand-drawn drawing');
    assert.equal(d.proposal, res.drawing);
    assert.deepEqual(px(d.proposal), [0, 0, BLUE, 0], 'masked out, and off the canvas, is not written');
    assert.deepEqual(res.rect, { x: 2, y: 0, w: 1, h: 1 });
    assert.deepEqual(events.at(-1), { drawing: d.proposal, rect: res.rect });
    assert.equal(ed.history.undoStack.length, 1);
    assert.equal(ed.history.undoLabel, 'Propose fill');
    ed.history.undo();
    assert.deepEqual([top.proposal, top.cels[1]], [null, null], 'one undo takes it all back');
    // An existing proposal is written over, transparent cells too.
    P.addProposalLayer(sky);
    P.writeProposal(ed, 0, 0, { x: 0, y: 0, w: 2, h: 1 }, Uint32Array.from([GREEN, GREEN]), { label: 'Fill' });
    P.writeProposal(ed, 0, 1, { x: 0, y: 0, w: 2, h: 1 }, Uint32Array.from([0, BLUE]));
    assert.deepEqual(px(sky.cels[0].proposal), [0, BLUE, 0, 0], 'frame 2 shows the same drawing');
    sky.reference = true;
    assert.ok(/guide layer/.test(P.writeProposal(ed, 0, 0, { x: 0, y: 0, w: 1, h: 1 }, Uint32Array.from([RED])).problem));
    sky.reference = false;
    sky.locked = true;
    assert.ok(/locked/.test(P.writeProposal(ed, 0, 0, { x: 0, y: 0, w: 1, h: 1 }, Uint32Array.from([RED])).problem));
    assert.throws(() => P.writeProposal(ed, 1, 0, { x: 0, y: 0, w: 2, h: 1 }, Uint32Array.from([RED])), 'a buffer of the wrong size');
    const n = ed.history.undoStack.length;
    assert.ok(/outside the canvas/.test(P.writeProposal(ed, 1, 2, { x: 9, y: 0, w: 1, h: 1 }, Uint32Array.from([RED])).problem));
    assert.deepEqual([ed.history.undoStack.length, top.cels[2]], [n, null], 'off the canvas: nothing is made');
  });
});

describe('proposal layers: selection on the proposal side', () => {
  it('lifting, moving and dropping work on the proposal; switching sides drops them', () => {
    const { ed, doc, sky, a } = setup();
    S.init(ed);
    P.addProposalLayer(sky);
    a.proposal = D.newProposalDrawing(doc);
    a.proposal.pixels[1] = BLUE;
    ed.setLayer(0, 'proposal');
    S.changeSelection('Select', S.rectMask(4, 1, { x: 0, y: 0, w: 2, h: 1 }));
    S.nudge(1, 0);
    const fl = S.floating();
    assert.ok(fl && fl.drawing === a.proposal && fl.side === 'proposal');
    assert.deepEqual(px(a), [RED, 0, 0, 0], 'the hand-drawn pixel stays where it was');
    assert.deepEqual(px(a.proposal), [0, 0, 0, 0], 'lifted out of the proposal');
    ed.setSide('drawing');
    assert.equal(S.floating(), null, 'dropped when the side changed');
    assert.deepEqual(px(a.proposal), [0, 0, BLUE, 0]);
    assert.deepEqual(px(a), [RED, 0, 0, 0]);
    ed.history.undo();
    assert.deepEqual(px(a.proposal), [0, BLUE, 0, 0]);
    assert.deepEqual([ed.layer, ed.side], [0, 'proposal'], 'undo goes back to the proposal side');
  });
  it('paste on the proposal side makes the proposal in the same undo step', () => {
    const { ed, sky, a } = setup();
    S.init(ed);
    P.addProposalLayer(sky);
    ed.setLayer(0, 'proposal');
    assert.ok(S.pasteFloating({ x: 2, y: 0, w: 1, h: 1, pixels: Uint32Array.from([GREEN]), mask: null }));
    S.drop();
    assert.deepEqual(px(a.proposal), [0, 0, GREEN, 0]);
    assert.deepEqual(px(a), [RED, 0, 0, 0]);
    ed.history.undo();
    assert.equal(a.proposal, null);
  });
});
