// Half-transparent pixels and special values in the editor's core: how they travel through selections,
// undo, merging, the edits of the Edit menu and the file. The pure parts of palette and pixels are
// tested in test-palette.js, what the file and the game get in tests/test_specials.py.
import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import * as D from '../doc.js';
import * as F from '../frames.js';
import * as S from '../selection.js';
import * as V from '../specials.js';
import { docFromJson, docToJson } from '../codec.js';
import { applyOpacity, opacityPlan, countColor, replaceColor, applyOutline } from '../edit-ops.js';
import { withAlpha } from '../pixels.js';
import { transformSprite } from '../sprite-ops.js';
import { resizeCanvas } from '../ui/dialog-canvas.js';
import { Palette } from '../palette.js';
import { testPaletteJson } from './test-palette.js';

const PAL = new Palette(testPaletteJson());
const RED = PAL.colors[252];
const BLUE = PAL.colors[17];
const list = (d) => d.specials.map((e) => e.join(' ').trim());

function setup(layers = 1) {
  const ed = createEditor();
  ed.palette = PAL;
  ed.setDoc(D.createDoc(8, 6, { frames: 2, layers }));
  S.init(ed);
  const layer = ed.doc.layers[0];
  const d = D.newDrawing(ed.doc, layer);
  layer.cels[0] = d;
  return { ed, layer, d };
}

describe('half-transparent pixels', () => {
  it('merging down mixes to a palette color, and leaves a faint pixel over nothing as it is', () => {
    const { ed, layer, d } = setup(2);
    const upper = ed.doc.layers[1];
    const u = D.newDrawing(ed.doc, upper);
    upper.cels[0] = u;
    d.pixels[0] = RED;
    u.pixels[0] = u.pixels[1] = withAlpha(BLUE, 128);
    d.specials = V.ordered([[0, 0, 'spark', null], [1, 0, 'door', 'cellar']]);
    u.specials = V.ordered([[1, 0, 'door', 'attic']]);
    F.mergeDown(ed.doc, 1, PAL);
    const px = layer.cels[0].pixels;
    assert.ok(px[0] >>> 24 === 255 && PAL.indexOf(px[0]) >= 0 && px[0] !== RED, 'mixed');
    assert.equal(px[1], withAlpha(BLUE, 128));
    assert.deepEqual(list(layer.cels[0]), ['0 0 spark', '1 0 door attic'], 'both layers\u2019 values, the upper\u2019s where both have one');
  });
  it('Transparency… sets or removes it in the selection; Replace color finds a color at any opacity', () => {
    const { ed, d } = setup();
    d.pixels.set([RED, RED, withAlpha(RED, 40), withAlpha(BLUE, 200), 0]);
    S.changeSelection('Select', S.rectMask(8, 6, { x: 1, y: 0, w: 4, h: 1 }));
    assert.deepEqual([opacityPlan(ed).pixels, opacityPlan(ed).half], [3, 2]);
    assert.equal(applyOpacity(ed, { alpha: null }).changed, 2);
    assert.deepEqual(Array.from(d.pixels.slice(0, 5)), [RED, RED, 0, BLUE, 0], 'solid from half up, else empty');
    ed.history.undo();
    assert.equal(applyOpacity(ed, { alpha: 100 }).changed, 3);
    assert.deepEqual(Array.from(d.pixels.slice(0, 5)), [RED, withAlpha(RED, 100), withAlpha(RED, 100), withAlpha(BLUE, 100), 0]);
    S.showMask(null);
    assert.equal(countColor(d.pixels, RED), 3);
    replaceColor(ed, { scope: 'drawing', from: RED, to: BLUE });
    assert.deepEqual(Array.from(d.pixels.slice(0, 3)), [BLUE, withAlpha(BLUE, 100), withAlpha(BLUE, 100)]);
  });
});

describe('special values', () => {
  it('travel with their pixels: lift, move, flip, outline, copy, undo', () => {
    const { ed, d } = setup();
    d.pixels[8 + 1] = d.pixels[8 + 2] = RED;
    ed.history.setSpecials(d, V.ordered([[2, 1, 'spark', null], [1, 1, 'door', 'cellar'], [7, 5, 'far', 3]]));
    assert.deepEqual(list(d), ['1 1 door cellar', '2 1 spark', '7 5 far 3'], 'sorted');
    S.changeSelection('Select', S.rectMask(8, 6, { x: 1, y: 1, w: 2, h: 1 }));
    S.nudge(3, 2);
    assert.deepEqual(list(d), ['7 5 far 3'], 'lifted');
    S.transform('flip-h');
    applyOutline(ed, { color: BLUE });
    assert.deepEqual(S.copySource().specials.length, 2);
    S.drop();
    assert.deepEqual(list(d), ['4 3 spark', '5 3 door cellar', '7 5 far 3']);
    while (ed.history.canUndo) ed.history.undo();
    assert.deepEqual(list(d), []);
    while (ed.history.canRedo) ed.history.redo();
    assert.deepEqual(list(d), ['4 3 spark', '5 3 door cellar', '7 5 far 3']);
  });
  it('turning the sprite and resizing its canvas take them along; those cut off are gone', () => {
    const { ed, d } = setup();
    d.specials = V.ordered([[1, 0, 'door', 'cellar'], [7, 5, 'spark', null]]);
    resizeCanvas(ed.doc, 6, 6, 'nw');
    const cel = () => ed.doc.layers[0].cels[0];
    assert.deepEqual(list(cel()), ['1 0 door cellar']);
    transformSprite(ed.doc, 'rotate-cw');
    assert.deepEqual(list(cel()), ['5 1 door cellar']);
    transformSprite(ed.doc, 'flip-h');
    assert.deepEqual(list(cel()), ['0 1 door cellar']);
  });
  it('the file keeps them and the opacity; a turn by any angle loses none', async () => {
    const { ed, d } = setup();
    d.pixels[9] = withAlpha(RED, 77);
    d.specials = V.ordered([[1, 1, 'door', 'cellar'], [1, 1, 'n', 2.5], [2, 1, 'spark', null]]);
    const back = (await docFromJson(JSON.parse(JSON.stringify(await docToJson(ed.doc))))).layers[0].cels[0];
    assert.equal(back.pixels[9], withAlpha(RED, 77));
    assert.deepEqual(back.specials, d.specials);
    const many = V.ordered([0, 1, 2, 3].flatMap((y) => [0, 1, 2, 3].map((x) => [x, y, 'spark', null])));
    assert.equal(V.turned(many, 4, 4, 30, { x: -1, y: -1, w: 6, h: 6 }).length, 16);
  });
  it('typed values: as the kind says, or for an unnamed key a number when it looks like one', () => {
    assert.deepEqual([V.parseValue(null, ' 12 '), V.parseValue(null, ''), V.parseValue(null, 'a b')], [{ value: 12 }, { value: null }, { value: 'a b' }]);
    assert.deepEqual([V.parseValue({ value: 'text' }, '12'), V.parseValue({ value: 'number' }, '0.5')], [{ value: '12' }, { value: 0.5 }]);
    for (const [kind, typed] of [[{ value: 'number' }, 'x'], [{ value: ['mud'] }, 'stone'], [{ value: 'text' }, '']]) assert.ok(V.parseValue(kind, typed).problem);
  });
});
