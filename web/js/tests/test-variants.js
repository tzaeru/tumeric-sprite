import { describe, it, assert } from './runner.js';
import * as D from '../doc.js';
import { docFromJson, docToJson } from '../codec.js';
import { exportPlan } from '../docio.js';
import { createEditor } from '../editor.js';
import { Palette } from '../palette.js';
import { recolorRect, variantLut, withSwap } from '../variants.js';

// 256 distinct synthetic colors in the ramp layout: 50 ramps of 5, then 6 others.
const pal = new Palette({ colors: Array.from({ length: 256 }, (_, i) => ({ r: i, g: 40, b: 90 })), ramps: { size: 5, count: 50 } });

describe('color variants', () => {
  it('a map swaps one color or a whole ramp, keeps the rest, and draws through it', () => {
    let map = withSwap({}, pal, 7, 31); // one color
    assert.deepEqual(map, { 7: 31 });
    map = withSwap(map, pal, 7, 7); // the color itself: it keeps it
    assert.deepEqual(map, {});
    // Ramp 1 (5..9), from its pivot to ramp 6's (30..34): step for step.
    assert.deepEqual(withSwap({}, pal, 7, 32, true), { 5: 30, 6: 31, 7: 32, 8: 33, 9: 34 });
    // Clicking a darker step shifts them all, the ends staying at the ends.
    assert.deepEqual(withSwap({}, pal, 7, 33, true), { 5: 31, 6: 32, 7: 33, 8: 34, 9: 34 });
    // Its own ramp one step darker: the Deep step keeps its color (no entry).
    assert.deepEqual(withSwap({}, pal, 5, 6, true), { 5: 6, 6: 7, 7: 8, 8: 9 });
    // A True color (no ramp) swaps alone, even with ramp on.
    assert.deepEqual(withSwap({}, pal, 251, 7, true), { 251: 7 });

    const px = Uint32Array.from([pal.colors[5], pal.colors[9], pal.colors[100], 0]);
    recolorRect(px, 4, { x: 0, y: 0, w: 4, h: 1 }, variantLut(pal, { map: withSwap({}, pal, 7, 32, true) }));
    assert.deepEqual([...px], [pal.colors[30], pal.colors[34], pal.colors[100], 0]);
    assert.equal(variantLut(pal, { map: {} }), null, 'nothing swapped: nothing to draw through');
  });

  it('variants are saved, undone and exported as <name>@<variant>', async () => {
    const doc = D.createDoc(4, 2, { exportSettings: { mode: 'layers', name: 'door', scene: true } });
    const ed = createEditor();
    ed.setDoc(doc);
    const { history } = ed;
    history.change('Color variants', () => { doc.variants = [{ name: 'blue', map: { 57: 167, 3: 4 } }]; });
    const blue = doc.variants[0];
    const json = await docToJson(doc);
    assert.deepEqual(json.variants, [{ name: 'blue', map: { 3: 4, 57: 167 } }]);
    assert.deepEqual(Object.keys(json.variants[0].map), ['3', '57'], 'in palette order');
    assert.deepEqual((await docFromJson(json)).variants, [{ name: 'blue', map: { 3: 4, 57: 167 } }]);
    history.change('Color variants', () => { blue.name = 'night'; });
    history.undo();
    assert.equal(doc.variants[0], blue, 'undo keeps the variant object (the one the canvas shows)');
    assert.equal(blue.name, 'blue');
    assert.deepEqual(exportPlan(doc, 'sprites/door.tqsprite').variants[0].files, [
      'res://sprites/export/door@blue/door@blue-layer-1.png', 'res://sprites/export/door@blue/door@blue-layer-1.tres',
      'res://sprites/export/door@blue.tscn']);
    assert.equal((await docToJson(D.createDoc(2, 2))).variants, undefined, 'none: the JSON as before');
  });
});
