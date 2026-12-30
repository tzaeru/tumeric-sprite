// Strips (name@4.png and its glow): the Glow layer in the file, the files an export writes, and the
// preview's light. (spritelib/strips.py itself: tests/test_strips.py.)
import { describe, it, assert } from './runner.js';
import { withProject } from './test-project.js';
import * as D from '../doc.js';
import * as F from '../frames.js';
import { docFromJson, docToJson } from '../codec.js';
import { exportPlan, parseStrip, untitledDoc } from '../docio.js';
import { lightUp } from '../glow.js';
import { rgba } from '../pixels.js';

describe('strips', () => {
  it('a new sprite of a project with strips exports as one, with what shines beside it', async () => {
    const doc = withProject({ strips: { fps: 8 }, export_dir: 'art', untitled: { w: 2, h: 1 } }, untitledDoc);
    doc.exportSettings.name = 'bat';
    F.newLayer(doc, 1, { name: 'Eyes', reference: true, glow: true });
    F.duplicateLayer(doc, 1);
    assert.deepEqual(exportPlan(doc).files, ['res://art/bat.png'], 'nothing shines yet');
    doc.layers[1].cels[0] = D.newDrawing(doc, doc.layers[1]);
    doc.layers[1].cels[0].pixels[1] = rgba(255, 200, 0);
    doc.frames.push({ duration: 100 });
    for (const l of doc.layers) l.cels.push(null);
    doc.variants = [{ name: 'red', map: {} }];
    const plan = exportPlan(doc);
    assert.deepEqual(plan.files, ['bat@2.png', 'bat@2.glow.png', 'bat-red@2.png', 'bat-red@2.glow.png'].map((f) => `res://art/${f}`));
    assert.deepEqual([plan.glow, plan.units[0].layers, plan.excluded.map((x) => x.name)], [['Eyes'], [0], ['Eyes copy']]);
    const json = await docToJson(doc);
    assert.deepEqual(Object.keys(json.layers[1]).slice(5, 8), ['reference', 'glow', 'opacity'], 'as tqsprite.py writes it');
    assert.ok(!('glow' in json.layers[0]) && (await docFromJson(json)).layers[1].glow);
    assert.deepEqual([parseStrip('art/bat@2.glow.png'), parseStrip('art/a@b.png'), parseStrip('bat.tqsprite')],
      [{ name: 'bat', frames: 2, glow: true }, { name: 'a@b', frames: 1, glow: false }, null]);
  });

  it('the preview dims the picture and adds the glow, only where something is drawn', () => {
    const grey = rgba(100, 100, 100);
    const amber = rgba(255, 180, 0);
    const px = Uint32Array.from([grey, grey, 0, grey]);
    const halo = new Uint32Array(4);
    lightUp(px, Uint32Array.from([0, amber, amber, amber]), halo, 4, { x: 0, y: 0, w: 3, h: 1 });
    const red = (p) => p & 255;
    assert.ok(red(px[0]) < 100 && red(px[1]) > 240, 'dim, and shining');
    assert.deepEqual([px[2], px[3], ...halo], [0, grey, 0, amber, 0, 0], 'the empty pixel and the one outside the rect stay');
  });
});
