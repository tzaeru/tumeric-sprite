// Rotation by any angle (rotate.js) and what floating pixels remember of it (selection.js).
import { describe, it, assert } from './runner.js';
import { rgba, rotate90, flipH } from '../pixels.js';
import { METHODS, DEFAULT_METHOD, rotatePixels, normalizeAngle, scale2x } from '../rotate.js';
import * as S from '../selection.js';

const K = rgba(20, 20, 30);
const R = rgba(200, 40, 40);
const Y = rgba(230, 190, 80);
const COLORS = { '.': 0, k: K, r: R, y: Y };

// A picture from rows of characters: {w, h, pixels, mask: null}.
function art(...rows) {
  const w = rows[0].length;
  const pixels = new Uint32Array(w * rows.length);
  rows.forEach((row, y) => [...row].forEach((ch, x) => { pixels[y * w + x] = COLORS[ch]; }));
  return { w, h: rows.length, pixels, mask: null };
}

// How many pixels of each color a buffer has (transparent left out), as a sorted list.
function counts(pixels) {
  const m = new Map();
  for (const p of pixels) if (p) m.set(p, (m.get(p) ?? 0) + 1);
  return [...m].sort((a, b) => a[0] - b[0]);
}

const MUG = art(
  '.kkkkkk...',
  'kyyyyyyk..',
  'kyyyyyykkk',
  'kyryyyyk.k',
  'kyyyyyykkk',
  '.kkkkkk...',
);
const ANGLES = [-170, -135, -90.5, -45, -30, -7, 3, 15, 22.5, 45, 60, 89, 120, 179];

describe('rotate: any angle', () => {
  it('normalizeAngle keeps -180 < angle <= 180', () => {
    assert.deepEqual([0, 360, -360, 180, -180, 190, -190, 540, 22.5, -0].map(normalizeAngle), [0, 0, 0, 180, 180, -170, 170, 180, 22.5, 0]);
    assert.ok(Object.is(normalizeAngle(-0), 0), 'never -0');
    assert.equal(normalizeAngle('abc'), 0);
  });

  it('Scale2x keeps flat areas and cuts the corners of a diagonal', () => {
    const flat = scale2x(Uint32Array.from([R, R, R, R]), 2, 2);
    assert.deepEqual([...flat].filter((p) => p !== R && p !== 0).length, 0);
    assert.deepEqual([flat[5], flat[6], flat[9], flat[10]], [R, R, R, R], 'the middle stays filled');
    assert.equal(flat[0], 0, 'outside counts as transparent, so an outer corner is rounded');
    // A stair step: the corner between the two K pixels is filled in on the diagonal.
    const step = scale2x(Uint32Array.from([K, 0, 0, K]), 2, 2);
    assert.deepEqual([...step], [
      K, K, 0, 0,
      K, K, K, 0,
      0, K, K, K,
      0, 0, K, K]);
  });

  it('0 gives the pixels back and quarter turns are exact, with both methods', () => {
    for (const m of METHODS) {
      const same = rotatePixels(MUG, 0, m);
      assert.deepEqual([same.x, same.y, same.w, same.h], [0, 0, MUG.w, MUG.h]);
      assert.deepEqual(same.pixels, MUG.pixels);
      const q = rotatePixels(MUG, 90, m);
      const want = rotate90(MUG.pixels, MUG.w, MUG.h, true);
      assert.deepEqual([q.w, q.h], [MUG.h, MUG.w]);
      assert.deepEqual(q.pixels, want.pixels, `${m}: 90`);
      assert.deepEqual([q.x, q.y], [2, -2], 'placed like Rotate 90°: around the centre');
      assert.deepEqual(rotatePixels(MUG, -90, m).pixels, rotate90(MUG.pixels, MUG.w, MUG.h, false).pixels, `${m}: -90`);
      const half = rotatePixels(MUG, 180, m);
      assert.deepEqual([half.x, half.y, half.w, half.h], [0, 0, MUG.w, MUG.h]);
      assert.deepEqual(half.pixels, MUG.pixels.slice().reverse(), `${m}: 180`);
      assert.deepEqual(rotatePixels(MUG, 360, m).pixels, MUG.pixels);
    }
  });

  it('never makes a color up, and the result is cropped to its cells', () => {
    const allowed = new Set([0, K, R, Y]);
    for (const m of METHODS) {
      for (const a of ANGLES) {
        const r = rotatePixels(MUG, a, m);
        assert.equal(r.pixels.length, r.w * r.h);
        assert.ok(r.pixels.every((p) => allowed.has(p)), `${m} ${a}: only the source's colors`);
        const cell = (x, y) => (r.mask ? r.mask[y * r.w + x] : 1);
        const row = (y) => Array.from({ length: r.w }, (_, x) => cell(x, y)).some(Boolean);
        const col = (x) => Array.from({ length: r.h }, (_, y) => cell(x, y)).some(Boolean);
        assert.ok(row(0) && row(r.h - 1) && col(0) && col(r.w - 1), `${m} ${a}: no empty border`);
        assert.ok(r.pixels.every((p, i) => !p || !r.mask || r.mask[i]), `${m} ${a}: every pixel is in the mask`);
      }
    }
  });

  it('"shear" moves every pixel and loses or makes none', () => {
    const want = counts(MUG.pixels);
    for (const a of ANGLES) assert.deepEqual(counts(rotatePixels(MUG, a, 'shear').pixels), want, `angle ${a}`);
    // A lone pixel in a corner of a mask survives too.
    const dot = { w: 5, h: 4, pixels: new Uint32Array(20), mask: new Uint8Array(20).fill(1) };
    dot.pixels[0] = R;
    for (const a of ANGLES) assert.deepEqual(counts(rotatePixels(dot, a, 'shear').pixels), [[R, 1]], `dot at ${a}`);
  });

  it('"smooth" keeps a filled shape about as big and stays around the centre', () => {
    const block = { w: 12, h: 12, pixels: new Uint32Array(144).fill(R), mask: null };
    for (const a of ANGLES) {
      const r = rotatePixels(block, a, 'smooth');
      const n = r.pixels.filter(Boolean).length;
      assert.ok(Math.abs(n - 144) <= 14, `angle ${a}: ${n} pixels of 144`);
      const cx = r.x + r.w / 2;
      const cy = r.y + r.h / 2;
      assert.ok(Math.abs(cx - 6) <= 0.5 && Math.abs(cy - 6) <= 0.5, `angle ${a}: centre ${cx}, ${cy}`);
    }
    const r45 = rotatePixels(block, 45, 'smooth');
    assert.ok(r45.w === r45.h && r45.w >= 15 && r45.w <= 17, `a square on its corner is about as wide as its diagonal (${r45.w}×${r45.h})`);
    assert.equal(r45.pixels[0], 0, 'and its corners are empty');
    assert.equal(r45.pixels[(r45.h >> 1) * r45.w + (r45.w >> 1)], R);
  });

  it('a mirrored picture turned the other way is the mirror image (both methods)', () => {
    const mirrored = { ...MUG, pixels: flipH(MUG.pixels, MUG.w, MUG.h) };
    for (const m of METHODS) {
      for (const a of [7, 22.5, 30, 60, 120]) {
        const r = rotatePixels(MUG, a, m);
        const l = rotatePixels(mirrored, -a, m);
        assert.deepEqual([l.w, l.h], [r.w, r.h], `${m} ${a}`);
        assert.deepEqual(l.pixels, flipH(r.pixels, r.w, r.h), `${m} ${a}`);
        assert.equal(l.x, MUG.w - r.x - r.w, `${m} ${a}: mirrored place`);
      }
    }
  });

  it('cells outside the mask are not part of the picture; the mask turns with it', () => {
    const pixels = new Uint32Array(36).fill(R);
    const mask = new Uint8Array(36);
    for (let y = 1; y < 5; y++) for (let x = 0; x < 3; x++) mask[y * 6 + x] = 1; // the left half, 3x4
    for (const m of METHODS) {
      const r = rotatePixels({ w: 6, h: 6, pixels, mask }, 30, m);
      const n = r.pixels.filter(Boolean).length;
      assert.ok(Math.abs(n - 12) <= 3, `${m}: ${n} pixels of the 12 in the mask`);
      assert.ok(r.w < 6 && r.h < 7, `${m}: cropped to the turned half`);
    }
    // 'smooth' enlarges once per source when the caller keeps the cache.
    const cache = {};
    const a = rotatePixels(MUG, 20, 'smooth', cache);
    const big = cache.enlarged;
    assert.equal(big.k, 8);
    assert.deepEqual(rotatePixels(MUG, 20, 'smooth', cache).pixels, a.pixels);
    assert.equal(cache.enlarged, big);
    rotatePixels({ ...MUG, pixels: MUG.pixels.slice() }, 20, 'smooth', cache);
    assert.notEqual(cache.enlarged, big, 'another source gets its own');
    assert.equal(DEFAULT_METHOD, 'smooth');
  });
});

describe('rotate: floating pixels remember what they were', () => {
  const floating = () => ({ x: 20, y: 10, w: MUG.w, h: MUG.h, pixels: MUG.pixels, mask: null, keepMask: true });

  it('another angle turns the original pixels, and 0 gives them back where they were', () => {
    for (const m of METHODS) {
      const a = S.turnFloating(floating(), 30, m);
      assert.equal(a.turn.angle, 30);
      assert.equal(a.turn.method, m);
      assert.equal(a.turn.pixels, MUG.pixels);
      assert.deepEqual([a.x + a.turn.x, a.y + a.turn.y], [20, 10], 'the original place is known');
      const direct = S.turnFloating(floating(), 75, m);
      const twice = S.turnFloating(S.turnFloating(a, -120, m), 75, m);
      assert.deepEqual(twice.pixels, direct.pixels, `${m}: no wear from the angles in between`);
      assert.deepEqual([twice.x, twice.y, twice.w, twice.h], [direct.x, direct.y, direct.w, direct.h]);
      const back = S.turnFloating(twice, 0, m);
      assert.deepEqual([back.x, back.y, back.w, back.h], [20, 10, MUG.w, MUG.h]);
      assert.deepEqual(back.pixels, MUG.pixels);
      assert.equal(back.turn, null);
      assert.equal(back.keepMask, true, 'the rest of the floating selection is kept');
    }
  });

  it('moving turned pixels moves their original along', () => {
    const a = S.turnFloating(floating(), 40);
    const moved = { ...a, x: a.x + 7, y: a.y - 3 };
    const back = S.turnFloating(moved, 0);
    assert.deepEqual([back.x, back.y], [27, 7]);
  });

  it('flips and quarter turns turn the original too', () => {
    const a = S.turnFloating(floating(), 30);
    const flipped = S.transformFloating(a, 'flip-h');
    assert.deepEqual(flipped.pixels, flipH(a.pixels, a.w, a.h), 'what is seen is mirrored exactly');
    assert.equal(flipped.turn.angle, -30);
    const plain = S.turnFloating(flipped, 0);
    assert.deepEqual(plain.pixels, flipH(MUG.pixels, MUG.w, MUG.h), 'the original is mirrored');
    assert.deepEqual([plain.x, plain.y], [20, 10], 'in place');
    assert.equal(S.transformFloating(a, 'flip-v').turn.angle, -30);

    const q = S.transformFloating(a, 'rotate');
    assert.equal(q.turn.angle, 30);
    const upright = S.turnFloating(q, 0);
    assert.deepEqual(upright.pixels, rotate90(MUG.pixels, MUG.w, MUG.h, true).pixels, 'the original is a quarter turn on');
    assert.deepEqual([upright.w, upright.h], [MUG.h, MUG.w]);
    assert.ok(Math.abs(upright.x + upright.w / 2 - (q.x + q.w / 2)) <= 1 && Math.abs(upright.y + upright.h / 2 - (q.y + q.h / 2)) <= 1, 'around the same centre');
    let t = a;
    for (let i = 0; i < 4; i++) t = S.transformFloating(t, 'rotate');
    assert.deepEqual([t.x, t.y, t.turn.x, t.turn.y], [a.x, a.y, a.turn.x, a.turn.y], 'four quarter turns end where they started');
    assert.deepEqual(t.turn.pixels, MUG.pixels);
    assert.equal(S.transformFloating(floating(), 'flip-h').turn, null, 'pixels that were never turned remember nothing');
  });
});
