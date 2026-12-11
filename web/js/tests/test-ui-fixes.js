// Pure logic behind the menus, fields and dialogs: whole-sprite flips, export folder rules,
// number fields, layer names and open errors.
import { describe, it, assert } from './runner.js';
import { createDoc, newDrawing, uniqueLayerName } from '../doc.js';
import { exportDirProblem } from '../docio.js';
import { withProject } from './test-project.js';
import { transformBuffer, transformSprite } from '../sprite-ops.js';
import { layerNameProblem } from '../ui/timeline.js';
import { durationProblem } from '../ui/timeline-menus.js';
import { intProblem, openErrorText } from '../util.js';

// 3x2 buffer:  1 2 3
//              4 5 6
const B = () => Uint32Array.from([1, 2, 3, 4, 5, 6]);

describe('sprite ops: whole-sprite flips and rotations', () => {
  it('flips and turns a buffer; selection masks keep their type', () => {
    assert.deepEqual([...transformBuffer(B(), 3, 2, 'flip-h').pixels], [3, 2, 1, 6, 5, 4]);
    assert.deepEqual([...transformBuffer(B(), 3, 2, 'flip-v').pixels], [4, 5, 6, 1, 2, 3]);
    assert.deepEqual([...transformBuffer(B(), 3, 2, 'rotate-180').pixels], [6, 5, 4, 3, 2, 1]);
    const cw = transformBuffer(B(), 3, 2, 'rotate-cw');
    assert.deepEqual([cw.w, cw.h, ...cw.pixels], [2, 3, 4, 1, 5, 2, 6, 3]);
    assert.deepEqual([...transformBuffer(B(), 3, 2, 'rotate-ccw').pixels], [3, 6, 2, 5, 1, 4]);
    const mask = transformBuffer(Uint8Array.from([1, 0, 0, 0, 0, 0]), 3, 2, 'flip-h').pixels;
    assert.ok(mask instanceof Uint8Array);
    assert.deepEqual([...mask], [0, 0, 1, 0, 0, 0]);
  });
  it('turns every drawing of every layer once and swaps the size for 90°', () => {
    const doc = createDoc(3, 2, { layers: 2, frames: 2 });
    const a = newDrawing(doc, doc.layers[0], B());
    const b = newDrawing(doc, doc.layers[1], Uint32Array.from([0, 0, 9, 0, 0, 0]));
    doc.layers[0].cels = [a, a];
    doc.layers[1].cels = [null, b];
    doc.layers[1].locked = true; // a sprite-wide turn keeps the layers lined up, locked or not
    assert.equal(transformSprite(doc, 'flip-h'), 2);
    assert.deepEqual([...a.pixels], [3, 2, 1, 6, 5, 4]);
    assert.deepEqual([...b.pixels], [9, 0, 0, 0, 0, 0]);
    assert.equal(doc.layers[0].cels[0], doc.layers[0].cels[1], 'held drawings stay linked');
    transformSprite(doc, 'rotate-cw');
    assert.deepEqual([doc.width, doc.height, a.pixels.length], [2, 3, 6]);
    transformSprite(doc, 'rotate-ccw');
    transformSprite(doc, 'flip-h');
    assert.deepEqual([...a.pixels], [1, 2, 3, 4, 5, 6], 'back where it started');
  });
});

describe('fields and messages', () => {
  it('export folders: project folders only, refusing what the server refuses (the project’s skip_dirs, path_problem)', () => {
    withProject({ export_dir: 'art/out', skip_dirs: ['Tools', 'addons', 'build', 'export', 'lib/editor'] }, () => {
      for (const d of ['', 'sprites/export', 'sprites/sheets/', 'art/rooms', 'sprites/export/forest', 'Exports', 'storyboard', 'lib', 'lib/editors']) {
        assert.equal(exportDirProblem(d), '', d);
      }
      const bad = [
        'tools', 'Tools/x', 'addons/x', 'build', 'export', 'EXPORT/sub', '.godot/imported', 'lib/editor', 'Lib/Editor/web',
        'sprites/.hidden', '.git', '../outside', 'sprites/../..', '/home/me/sprites', 'C:/sprites', '~/sprites',
        'sprites\\export', 'sprites/a\u0001b', './sprites',
      ];
      for (const d of bad) assert.ok(exportDirProblem(d), d);
      assert.ok(exportDirProblem('build/x').endsWith('like art/out'), 'the example is the project’s own export folder');
      assert.ok(exportDirProblem('Lib/Editor/web').includes('into Lib/Editor/ '), 'a skip folder deeper down is named whole');
    });
  });
  it('number fields say why a value is not a whole number in range, never clamp', () => {
    assert.equal(intProblem('100', 1, 60000, 'Duration'), '');
    assert.equal(intProblem(' 1 ', 1, 60000, 'Duration'), '');
    assert.equal(intProblem('0', 1, 60000, 'Duration'), 'Duration must be from 1 to 60000');
    assert.equal(intProblem('-5', 1, 4096, 'Width'), 'Width must be from 1 to 4096');
    assert.equal(intProblem('10.5', 1, 4096, 'Width'), 'Width must be a whole number');
    assert.equal(intProblem('abc', 1, 4096, 'Width'), 'Width must be a number');
    assert.equal(intProblem('', 1, 4096, 'Width'), 'Width is missing');
    assert.equal(durationProblem('60000'), '');
    assert.ok(durationProblem('60001'));
  });
  it('layer names are unique ignoring case, and never make the same export file in layers mode', () => {
    const d = createDoc(4, 4, { layers: 3 });
    ['Sky', 'Tree 1', 'Ground'].forEach((n, i) => { d.layers[i].name = n; });
    assert.equal(uniqueLayerName(d, 'SKY'), 'SKY 2');
    assert.equal(uniqueLayerName(d, 'Trees'), 'Trees');
    assert.equal(layerNameProblem(d, 0, 'Sky'), '', 'its own name');
    assert.ok(/already a layer called "Ground"/.test(layerNameProblem(d, 0, 'ground')));
    assert.ok(layerNameProblem(d, 0, '  '), 'empty');
    assert.equal(layerNameProblem(d, 0, 'tree-1'), '', 'sprite mode: only the names count');
    d.exportSettings = { ...d.exportSettings, mode: 'layers' };
    assert.ok(/same file/.test(layerNameProblem(d, 0, 'tree-1')));
    d.layers[1].exported = false;
    assert.equal(layerNameProblem(d, 0, 'tree-1'), '', 'a layer left out of the export makes no file');
  });
  it('open errors name the path once', () => {
    const p = 'sprites/x.tqsprite';
    assert.equal(openErrorText(p, `${p}: animation 'a' is bad`), `Could not open ${p}: animation 'a' is bad`);
    assert.equal(openErrorText('sprites/a.aseprite', 'could not import sprites/a.aseprite: bad header'), 'Could not open sprites/a.aseprite: bad header');
    assert.equal(openErrorText(p, `${p} not found`), `Could not open ${p}: the file is not there any more`);
    assert.equal(openErrorText(p, 'Cannot reach the sprite editor server'), `Could not open ${p}: Cannot reach the sprite editor server`);
  });
});
