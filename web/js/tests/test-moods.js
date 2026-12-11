import { describe, it, assert } from './runner.js';
import * as D from '../doc.js';
import { docFromJson, docToJson } from '../codec.js';
import { exportPlan } from '../docio.js';
import { Palette } from '../palette.js';
import { applyMood, hexMapOf, indexMapOf, isLit, moodLut, pixelOf } from '../moods.js';
import { withSwap } from '../variants.js';

// 256 distinct synthetic colors in the ramp layout: 50 ramps of 5, then 6 others.
const pal = new Palette({ colors: Array.from({ length: 256 }, (_, i) => ({ r: i, g: 40, b: 90 })), ramps: { size: 5, count: 50 } });
const hex = (i) => `#${i.toString(16).padStart(2, '0')}285a`; // palette color i

describe('moods', () => {
  it('a mood maps colors by #rrggbb, through the variants’ map editor, keeping colors outside the palette', () => {
    const file = { [hex(7)]: hex(32), '#123456': '#000000' };
    const { map, extra } = indexMapOf(file, pal);
    assert.deepEqual([map, extra], [{ 7: 32 }, { '#123456': '#000000' }]);
    // The whole ramp one step darker, as the color-map editor does it, and back into the file's form.
    const next = hexMapOf(withSwap(map, pal, 7, 8, true), extra, pal);
    assert.deepEqual(next, { [hex(5)]: hex(6), [hex(6)]: hex(7), [hex(7)]: hex(8), [hex(8)]: hex(9), '#123456': '#000000' });
    // Drawn through it: exact colors only, alpha kept, the rest as they are.
    const px = Uint32Array.from([pal.colors[7], pal.colors[9], (pixelOf('#123456') & 0xffffff | 0x80000000) >>> 0, 0]);
    applyMood(px, 4, { x: 0, y: 0, w: 4, h: 1 }, moodLut(next));
    assert.deepEqual([...px], [pal.colors[8], pal.colors[9], 0x80000000, 0]);
    assert.equal(moodLut({ [hex(3)]: hex(3) }), null, 'a map that changes nothing draws nothing');
  });

  it('light keeps colors by the game’s Bayer rule, and the Light layer exports as the room’s light.png', async () => {
    // Hand-computed from BAYER4 = [[0,8,2,10],[12,4,14,6],[3,11,1,9],[15,7,13,5]]: (b + .5) / 16 < a.
    assert.ok(isLit(0, 0, 9), 'cell 0: 0.03125 < 9/255 = 0.0353');
    assert.ok(!isLit(0, 0, 7), 'cell 0: 0.03125 >= 7/255 = 0.0275');
    assert.ok(isLit(1, 1, 128) && !isLit(2, 1, 128), 'cells 4 (0.28) and 14 (0.91) at half light');
    assert.ok(isLit(4, 7, 255) && !isLit(0, 3, 0), 'cell 15 (0.97) is lit only at full light; nothing at none');
    // A 4x4 field at half light: the pixels whose cell is under 8 stay, the others take the mood.
    const W = 4;
    const night = moodLut({ [hex(0)]: hex(1) });
    const px = new Uint32Array(16).fill(pal.colors[0]);
    const light = new Uint32Array(16).fill(0x80ffffff);
    applyMood(px, W, { x: 0, y: 0, w: 4, h: 4 }, night, light);
    const kept = [...px].map((p) => (p === pal.colors[0] ? 1 : 0));
    assert.deepEqual(kept, [1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1]);
    // Dithering in, a quarter of the way: only the cells at or under it (0..3) have the mood yet.
    px.fill(pal.colors[0]);
    applyMood(px, W, { x: 0, y: 0, w: 4, h: 4 }, night, null, 0.25);
    assert.equal([...px].filter((p) => p === pal.colors[1]).length, 4);

    const doc = D.createDoc(4, 2, { exportSettings: { mode: 'layers', name: 'den', scene: false } });
    doc.layers.push(new D.Layer({ name: 'Glow', reference: true, light: true, cels: [null] }));
    const json = await docToJson(doc);
    assert.deepEqual(Object.keys(json.layers[1]).slice(5, 8), ['reference', 'light', 'opacity'], 'as tqsprite.py writes it');
    assert.ok(!('light' in json.layers[0]), 'only the Light layer says so');
    assert.ok((await docFromJson(json)).layers[1].light);
    const plan = exportPlan(doc, 'sprites/den.tqsprite');
    assert.deepEqual([plan.light, plan.files.at(-1)], ['res://sprites/export/den/light.png', 'res://sprites/export/den/light.png']);
    assert.ok(plan.units.every((u) => !u.layers.includes(1)), 'never in the room’s sheets');
  });
});
