// Pure logic behind the file flow and dialogs: names, the export plan, canvas resize, palette
// search, used colors, image import and the shortcuts cheat sheet.
import { describe, it, assert } from './runner.js';
import { testPaletteJson } from './test-palette.js';
import { Palette } from '../palette.js';
import { rgba } from '../pixels.js';
import { createDoc, newDrawing } from '../doc.js';
import { slugify, exportPlan } from '../docio.js';
import { resizeCanvas, clippedDrawings } from '../ui/dialog-canvas.js';
import { colorMatches, usedColors, TRANSPARENT } from '../ui/palette-panel.js';
import { placeImage } from '../ui/dialog-import.js';
import { cheatSheet } from '../ui/dialog-shortcuts.js';

const RED = rgba(255, 0, 0);

function docWith(names, opts = {}) {
  const doc = createDoc(8, 4, { layers: names.length });
  names.forEach((n, i) => { doc.layers[i].name = n; });
  doc.exportSettings = { ...doc.exportSettings, name: '', ...opts };
  return doc;
}

describe('files: names and the export plan (mirror spritelib)', () => {
  it('slugify uses the same cases as tests/test_tqsprite.py', () => {
    const cases = {
      'Background trees': 'background-trees',
      'Metsä': 'metsa',
      'Ä/Ö': 'a-o',
      'Big_Tree 2': 'big_tree-2',
      '  --Cloud 1--  ': 'cloud-1',
      screen1: 'screen1',
      '': 'layer',
      '!!!': 'layer',
    };
    for (const [name, slug] of Object.entries(cases)) assert.equal(slugify(name), slug, name);
    assert.equal(slugify('???', 'sprite'), 'sprite');
  });
  it('sprite mode writes one .png and .tres; an empty name falls back to the file stem', () => {
    const plan = exportPlan(docWith(['Body', 'Hat'], { name: 'hero' }), 'sprites/hero.tqsprite');
    assert.equal(plan.error, null);
    assert.deepEqual(plan.files, ['res://sprites/export/hero.png', 'res://sprites/export/hero.tres']);
    assert.deepEqual(plan.units[0].layers, [0, 1]);
    assert.equal(exportPlan(docWith(['A']), 'sprites/Old Oak.tqsprite').name, 'old-oak');
    assert.equal(exportPlan(docWith(['A']), null).name, 'sprite');
  });
  it('layers mode: one unit per exported non-reference layer, bottom first, the scene and the front scene', () => {
    const doc = docWith(['Sky', 'Background trees', 'Sketch', 'Notes', 'Trunk'], { name: 'screen1', mode: 'layers', scene: true, dir: '/sprites/rooms/' });
    doc.layers[2].reference = true;
    doc.layers[3].exported = false;
    doc.layers[4].front = true;
    const plan = exportPlan(doc, 'sprites/screen1.tqsprite');
    assert.deepEqual(plan.files, [ // the layers' files in a folder named after the sprite, the scenes beside it
      'res://sprites/rooms/screen1/screen1-sky.png', 'res://sprites/rooms/screen1/screen1-sky.tres',
      'res://sprites/rooms/screen1/screen1-background-trees.png', 'res://sprites/rooms/screen1/screen1-background-trees.tres',
      'res://sprites/rooms/screen1/screen1-trunk.png', 'res://sprites/rooms/screen1/screen1-trunk.tres',
      'res://sprites/rooms/screen1.tscn', 'res://sprites/rooms/screen1-front.tscn',
    ]);
    assert.deepEqual(plan.units.map((u) => u.front), [false, false, true]);
    assert.deepEqual(plan.excluded.map((x) => x.name), ['Sketch', 'Notes']);
    doc.exportSettings.mode = 'sprite';
    assert.deepEqual(exportPlan(doc, 'sprites/screen1.tqsprite').scenes.map((s) => s.name), ['screen1'], 'front scenes are for rooms only');
  });
  it('reports duplicate slugs, invalid names, bad folders and empty exports like the backend', () => {
    assert.ok(/both export as x-cloud-1/.test(exportPlan(docWith(['Cloud 1', 'cloud_1', 'Cloud-1'], { name: 'x', mode: 'layers' }), 'a.tqsprite').error));
    // Two color variants with one scene file: red's front scene and red-front's own.
    const room = docWith(['Sky', 'Tree'], { name: 'x', mode: 'layers', scene: true });
    room.variants = [{ name: 'red', map: {} }, { name: 'red-front', map: {} }];
    assert.equal(exportPlan(room, 'a.tqsprite').error, null, 'no front scene');
    room.layers[1].front = true;
    assert.ok(/both write x@red-front\.tscn/.test(exportPlan(room, 'a.tqsprite').error));
    assert.ok(exportPlan(docWith(['A'], { name: 'Bad Name' }), 'a.tqsprite').error);
    assert.ok(exportPlan(docWith(['A'], { name: 'x', dir: 'a/../b' }), 'a.tqsprite').error);
    const doc = docWith(['A'], { name: 'x' });
    doc.layers[0].reference = true;
    assert.ok(/Nothing to export/.test(exportPlan(doc, 'a.tqsprite').error));
    assert.deepEqual(exportPlan(doc, 'a.tqsprite').files, []);
  });
});

describe('files: dialogs and panels', () => {
  it('resizeCanvas moves every drawing once (linked cels too) by the anchor and counts clipped drawings', () => {
    const doc = createDoc(4, 4, { layers: 1, frames: 2 });
    const layer = doc.layers[0];
    const d = newDrawing(doc, layer);
    d.pixels[0] = RED; // top-left corner
    layer.cels = [d, d];
    assert.equal(clippedDrawings(doc, 2, 2, -2, -2), 1);
    assert.equal(clippedDrawings(doc, 2, 2, 0, 0), 0);
    resizeCanvas(doc, 6, 5, 'se');
    assert.deepEqual([doc.width, doc.height, d.pixels.length], [6, 5, 30]);
    assert.equal(d.pixels[1 * 6 + 2], RED);
    assert.equal(layer.cels[1], d);
    resizeCanvas(doc, 9, 3, 'c'); // centred; the odd extra pixel goes right: dx 1, dy -1
    assert.equal(d.pixels[0 * 9 + 3], RED);
  });
  it('palette search matches name words, ramp and hex; empty matches all', () => {
    const pal = new Palette(testPaletteJson());
    assert.ok(colorMatches(pal, 3, 'hue0 shade'));
    assert.ok(!colorMatches(pal, 3, 'hue1'));
    assert.ok(colorMatches(pal, 251, '#000000'));
    assert.ok(colorMatches(pal, TRANSPARENT, 'transp'));
    assert.ok(colorMatches(pal, 7, '  '));
  });
  it('used colors: distinct, palette order, reference layers ignored, frame or whole sprite', () => {
    const pal = new Palette(testPaletteJson());
    const doc = createDoc(4, 2, { layers: 2, frames: 2 });
    const [a, ref] = doc.layers;
    const d0 = newDrawing(doc, a);
    const d1 = newDrawing(doc, a);
    d0.pixels.set([pal.colors[9], pal.colors[9], pal.colors[2], 0, pal.colors[9]]);
    d1.pixels[3] = pal.colors[100];
    a.cels = [d0, d1];
    ref.reference = true;
    const r = newDrawing(doc, ref);
    r.pixels[0] = rgba(1, 2, 3);
    ref.cels = [r, r];
    assert.deepEqual(usedColors(doc, pal, 0), [pal.colors[2], pal.colors[9]]);
    assert.deepEqual(usedColors(doc, pal, null), [pal.colors[2], pal.colors[9], pal.colors[100]]);
  });
  it('placeImage snaps to the palette or keeps colors, places and clips', () => {
    const pal = new Palette(testPaletteJson());
    const near = (pal.colors[7] & 0xfffefe) | 0xff000000; // one step off a palette color
    const src = Uint32Array.from([near >>> 0, rgba(5, 5, 5, 100), rgba(1, 2, 3, 200), 0]); // 2x2
    const a = placeImage(src, 2, 2, { W: 3, H: 3, placement: 'topleft', palette: pal });
    assert.equal(a.pixels[0], pal.colors[7]);
    assert.deepEqual([a.pixels[1] >>> 24, a.pixels[3] >>> 24], [100, 200], 'half-transparent pixels stay');
    const cut = placeImage(src, 2, 2, { W: 3, H: 3, placement: 'topleft', palette: pal, faint: false });
    assert.deepEqual([cut.pixels[1], cut.pixels[3] >>> 24], [0, 255], 'or become solid or empty');
    assert.ok(!a.clipped);
    const b = placeImage(src, 2, 2, { W: 3, H: 3, placement: 'center', reference: true });
    assert.equal(b.pixels[1], src[1], 'reference keeps semi-transparent pixels');
    const c = placeImage(src, 2, 2, { W: 1, H: 1, placement: 'center', reference: true });
    assert.ok(c.clipped && c.pixels.length === 1);
  });
  it('the cheat sheet lists only entries with keys and filters by words', () => {
    const all = cheatSheet('');
    assert.ok(all.some((g) => g.group === 'Tools' && g.items.some((i) => i.id === 'tool.pencil')));
    assert.ok(!all.some((g) => g.items.some((i) => i.id === 'file.export-settings')));
    assert.deepEqual(cheatSheet('zoom in').flatMap((g) => g.items.map((i) => i.id)), ['view.zoom-in']);
  });
});
