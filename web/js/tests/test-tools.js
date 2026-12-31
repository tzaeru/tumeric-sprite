import { describe, it, assert } from './runner.js';
import { Palette } from '../palette.js';
import { rgba, ellipse, withAlpha } from '../pixels.js';
import { shapeBox, rectPixels, ellipsePixels } from '../tools/shapes.js';
import { gradientColor, rampRun, fadeRun } from '../tools/gradient.js';
import { pickedColor } from '../tools/eyedropper.js';
import { prepareForLayer, pastePosition } from '../clipboard.js';

// 256 distinct colors laid out like tumeric-256.gpl: 50 ramps of 5, then 6 loose colors.
const PAL = new Palette({ colors: Array.from({ length: 256 }, (_, i) => ({ r: i, g: (i * 3) & 255, b: 255 - i, name: `C${i}` })), ramps: { size: 5, count: 50 } });
const C = (i) => PAL.colors[i];

const collect = (fn) => {
  const s = new Set();
  fn((x, y) => s.add(`${x},${y}`));
  return s;
};

describe('tools: shape geometry', () => {
  it('shapeBox: square (any direction) and from the centre', () => {
    assert.deepEqual(shapeBox({ x: 2, y: 2 }, { x: 6, y: 4 }), { x0: 2, y0: 2, x1: 6, y1: 4 });
    assert.deepEqual(shapeBox({ x: 2, y: 2 }, { x: 6, y: 4 }, { square: true }), { x0: 2, y0: 2, x1: 6, y1: 6 });
    assert.deepEqual(shapeBox({ x: 2, y: 2 }, { x: -1, y: 3 }, { square: true }), { x0: 2, y0: 2, x1: -1, y1: 5 });
    assert.deepEqual(shapeBox({ x: 5, y: 5 }, { x: 7, y: 6 }, { centre: true }), { x0: 3, y0: 4, x1: 7, y1: 6 });
  });
  it('rectangle outline grows inwards with the size', () => {
    const one = collect((p) => rectPixels({ x0: 0, y0: 0, x1: 5, y1: 4 }, false, 1, p));
    assert.equal(one.size, 2 * 6 + 2 * 3);
    const two = collect((p) => rectPixels({ x0: 5, y0: 4, x1: 0, y1: 0 }, false, 2, p));
    assert.equal(two.size, 30 - 2 * 1, 'only the 2x1 core stays empty');
    assert.ok(!two.has('2,2') && !two.has('3,2') && two.has('1,1'));
    const filled = collect((p) => rectPixels({ x0: 0, y0: 0, x1: 2, y1: 2 }, true, 1, p));
    assert.equal(filled.size, 9);
  });
  it('thick ellipse: a ring inside the filled ellipse, around an empty middle', () => {
    const box = { x0: 0, y0: 0, x1: 20, y1: 14 };
    const full = collect((p) => ellipse(0, 0, 20, 14, true, p));
    const outline = collect((p) => ellipse(0, 0, 20, 14, false, p));
    const ring = collect((p) => ellipsePixels(box, false, 3, p));
    for (const k of ring) assert.ok(full.has(k), `ring pixel ${k} inside the ellipse`);
    for (const k of outline) assert.ok(ring.has(k), `outline pixel ${k} in the ring`);
    assert.ok(!ring.has('10,7'), 'middle stays empty');
    assert.ok(ring.has('1,7') && ring.has('2,7') && ring.has('0,7'), 'three pixels thick at the side');
    const thin = collect((p) => ellipsePixels(box, false, 1, p));
    assert.equal([...thin].sort().join(' '), [...outline].sort().join(' '), 'size 1 is the clean outline');
  });
});

describe('tools: gradient', () => {
  const [A, B] = [C(10), C(14)];
  // rows of colors over w x h canvas pixels
  const paint = (g, w, h) => Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) => gradientColor(g, x, y)));
  const col = (px, x) => px.map((row) => row[x]);

  it('only the two colors; the end color takes over along the drag; the pattern is fixed to the canvas', () => {
    for (const dither of ['bayer4', 'bayer2', 'checker', 'none']) {
      for (const shape of ['linear', 'radial']) {
        const px = paint({ shape, dither, from: { x: 0, y: 0 }, to: { x: 31, y: 0 }, colors: [A, B] }, 32, 8);
        const what = `${shape} ${dither}`;
        assert.ok(px.flat().every((c) => c === A || c === B), `${what}: only the two colors`);
        assert.equal(px[0][0], A, `${what}: the start`);
        assert.ok(col(px, 31).every((c) => c === B), `${what}: the end`);
        // the end color's share per 4 columns (a whole dither period) never falls
        const shares = Array.from({ length: 8 }, (_, k) => px.flat().filter((c, i) => (i % 32 >> 2) === k && c === B).length);
        assert.ok(shares.every((n, k) => !k || n >= shares[k - 1]) && shares[0] < shares[7], `${what}: rising ${shares}`);
      }
      // A vertical drag moved sideways paints the same pixels: the pattern follows the canvas, not the drag.
      const at = (x) => paint({ shape: 'linear', dither, from: { x, y: 0 }, to: { x, y: 15 }, colors: [A, B] }, 16, 16);
      assert.deepEqual(at(5), at(3), `${dither}: anchored to the canvas`);
    }
  });

  it('Checker steps: solid, a 50% checkerboard, solid; None: a hard edge halfway; Ramp: the swatches between', () => {
    const g = { shape: 'linear', dither: 'checker', from: { x: 0, y: 0 }, to: { x: 29, y: 0 }, colors: [A, B] };
    const px = paint(g, 30, 4);
    for (let x = 0; x < 30; x++) {
      const want = x < 10 ? [A, A, A, A] : x >= 20 ? [B, B, B, B] : [0, 1, 2, 3].map((y) => ((x + y) & 1 ? B : A));
      assert.deepEqual(col(px, x), want, `column ${x}`);
    }
    const none = paint({ ...g, dither: 'none' }, 30, 1)[0];
    assert.ok(none.slice(0, 15).every((c) => c === A) && none.slice(15).every((c) => c === B), 'a hard edge halfway');

    assert.deepEqual(rampRun(PAL, C(13), C(10)), [C(13), C(12), C(11), C(10)]);
    assert.equal(rampRun(PAL, C(14), C(15)), null, 'neighbours in two ramps');
    assert.equal(rampRun(PAL, C(10), C(250)), null, 'a True color');
    const ramp = paint({ ...g, dither: 'bayer4', colors: rampRun(PAL, A, B) }, 30, 4).flat();
    assert.deepEqual([...new Set(ramp)].sort(), [10, 11, 12, 13, 14].map(C).sort(), 'all five swatches, nothing else');
  });
  it('Fade: one color down to nothing, in steps of its opacity', () => {
    const fade = fadeRun(withAlpha(C(12), 200));
    assert.deepEqual(fade.map((c) => c >>> 24), [200, 175, 150, 125, 100, 75, 50, 25, 0]);
    assert.ok(fade.slice(0, -1).every((c) => PAL.indexOf(c) === 12) && fade.at(-1) === 0, 'the same color, then empty');
  });
});

describe('colors from outside the palette', () => {
  it('the eyedropper and pasting snap them to the palette and keep the opacity; guide layers keep colors', () => {
    assert.deepEqual(pickedColor(PAL, 0), { color: 0, alpha: 0, snapped: false });
    assert.deepEqual(pickedColor(PAL, (C(40) & 0xffffff) >>> 0), { color: 0, alpha: 0, snapped: false }, 'alpha 0');
    assert.deepEqual(pickedColor(PAL, C(40)), { color: C(40), alpha: 255, snapped: false });
    assert.deepEqual(pickedColor(PAL, withAlpha(C(40), 90)), { color: C(40), alpha: 90, snapped: false }, 'the solid color and its opacity');
    const p = pickedColor(PAL, rgba(41, 124, 214));
    assert.ok(p.snapped && PAL.indexOf(p.color) === 41);
    const src = Uint32Array.from([0, rgba(100, 44, 156, 255), rgba(9, 9, 9, 100), rgba(9, 9, 9, 200), C(3)]);
    const out = prepareForLayer(src, PAL, false);
    assert.equal(out[0], 0);
    assert.equal(PAL.indexOf(out[1]), 100, 'nearest palette color');
    assert.ok(out[2] >>> 24 === 100 && PAL.indexOf(out[2]) >= 0, 'a palette color, as faint as it was');
    assert.equal(out[4], C(3));
    assert.deepEqual(Array.from(prepareForLayer(src, PAL, true)), Array.from(src));
    assert.ok(out !== src && src[2] === rgba(9, 9, 9, 100), 'source untouched');
  });
});

describe('clipboard: paste position', () => {
  it('original spot, else centred on the view and kept on the canvas; oversize keeps the top-left', () => {
    const centre = { x: 30, y: 20 };
    assert.deepEqual(pastePosition({ x: 5, y: 6, w: 10, h: 10 }, 64, 48, centre), { x: 5, y: 6 });
    assert.deepEqual(pastePosition({ x: 60, y: 6, w: 10, h: 10 }, 64, 48, centre), { x: 25, y: 15 }, 'off the canvas');
    assert.deepEqual(pastePosition({ x: null, y: null, w: 10, h: 10 }, 64, 48, centre), { x: 25, y: 15 }, 'no position');
    assert.deepEqual(pastePosition({ x: null, y: null, w: 10, h: 10 }, 64, 48, { x: 62, y: -40 }), { x: 54, y: 0 }, 'kept on the canvas');
    assert.deepEqual(pastePosition({ x: null, y: null, w: 100, h: 10 }, 64, 48, centre), { x: 0, y: 15 }, 'too wide');
    assert.deepEqual(pastePosition({ x: -10, y: 0, w: 100, h: 60 }, 64, 48, centre), { x: -10, y: 0 }, 'oversize keeps its place');
  });
});
