import { describe, it, assert } from './runner.js';
import * as px from '../pixels.js';

const collect = (fn) => {
  const set = new Set();
  fn((x, y) => set.add(`${x},${y}`));
  return set;
};

describe('pixels: lines', () => {
  it('linePoints is gap-free between both endpoints, either direction', () => {
    const pts = px.linePoints(0, 0, 7, 3);
    assert.deepEqual(pts[0], [0, 0]);
    assert.deepEqual(pts.at(-1), [7, 3]);
    assert.equal(pts.length, 8);
    for (let i = 1; i < pts.length; i++) {
      assert.ok(Math.abs(pts[i][0] - pts[i - 1][0]) <= 1 && Math.abs(pts[i][1] - pts[i - 1][1]) <= 1, 'adjacent');
    }
    assert.deepEqual(px.linePoints(3, 3, 3, 3), [[3, 3]]);
    assert.equal(px.linePoints(5, 9, 0, 0).length, 10);
  });
  it('snapLine (Shift) snaps to 0/45/90 degrees and 2:1', () => {
    assert.deepEqual(px.snapLine(0, 0, 10, 1), { x: 10, y: 0 });
    assert.deepEqual(px.snapLine(0, 0, 1, -9), { x: 0, y: -9 });
    assert.deepEqual(px.snapLine(0, 0, 7, 8), { x: 8, y: 8 });
    assert.deepEqual(px.snapLine(0, 0, -10, 5), { x: -10, y: 5 });
    assert.deepEqual(px.snapLine(0, 0, 7, 2), { x: 6, y: 3 }, 'closer to 2:1 than to flat');
    assert.deepEqual(px.snapLine(5, 5, 6, 9), { x: 7, y: 9 });
    assert.deepEqual(px.snapLine(5, 5, 1, 0), { x: 0, y: 0 }, '45 degrees up-left');
  });
  it('snapAngle (Shift+Alt) reaches every 15 degree step and keeps 0/45/90 lines exact', () => {
    assert.deepEqual(px.snapAngle(3, 3, 3, 3), { x: 3, y: 3, angle: 0 });
    assert.deepEqual(px.snapAngle(2, 10, 12, 5), { x: 12, y: 4, angle: 30 }, '26.6 degrees snaps to 30');
    for (let k = 0; k < 24; k++) {
      const a = k * 15 * Math.PI / 180;
      const p = px.snapAngle(0, 0, Math.round(20 * Math.cos(a)), -Math.round(20 * Math.sin(a)));
      assert.equal(p.angle, k * 15);
    }
    for (let dy = -40; dy <= 40; dy++) {
      for (let dx = -40; dx <= 40; dx++) {
        const p = px.snapAngle(0, 0, dx, dy);
        const at = `${dx}, ${dy} -> ${p.x}, ${p.y} at ${p.angle}`;
        if (p.angle % 90 === 45) assert.equal(Math.abs(p.x), Math.abs(p.y), at);
        if (p.angle % 90 === 0) assert.ok(!p.x || !p.y, at);
      }
    }
  });
});

describe('pixels: brushes and shapes', () => {
  it('brush footprints; stamp centres odd brushes on the pixel', () => {
    assert.equal(px.brush(1).points.length / 2, 1);
    assert.equal(px.brush(2, 'round').points.length / 2, 4);
    assert.equal(px.brush(3, 'round').points.length / 2, 5, 'size 3 round is a plus');
    assert.equal(px.brush(5, 'round').points.length / 2, 21);
    const s = collect((plot) => px.stamp(10, 10, px.brush(3, 'square'), plot));
    assert.ok(s.has('9,9') && s.has('11,11') && s.has('10,10'));
    assert.equal(s.size, 9);
  });
  it('ellipse stays inside its box, touches every side and is symmetric', () => {
    for (const [w, h] of [[8, 5], [7, 7], [12, 4], [2, 2], [1, 6]]) {
      const s = collect((p) => px.ellipse(0, 0, w - 1, h - 1, false, p));
      const pts = [...s].map((k) => k.split(',').map(Number));
      assert.ok(pts.every(([x, y]) => x >= 0 && y >= 0 && x < w && y < h), `inside ${w}x${h}`);
      assert.ok(pts.some(([x]) => x === 0) && pts.some(([x]) => x === w - 1), `spans x ${w}x${h}`);
      assert.ok(pts.some(([, y]) => y === 0) && pts.some(([, y]) => y === h - 1), `spans y ${w}x${h}`);
      assert.ok(pts.every(([x, y]) => s.has(`${w - 1 - x},${y}`) && s.has(`${x},${h - 1 - y}`)), `symmetric ${w}x${h}`);
    }
  });
});

describe('pixels: fill, bbox, copy, transforms', () => {
  // 5x4: a wall of 9s splitting two regions of 0s
  const W = 5;
  const H = 4;
  const src = Uint32Array.from([
    0, 0, 9, 0, 0,
    0, 0, 9, 0, 0,
    0, 0, 9, 0, 0,
    0, 0, 9, 9, 9,
  ]);
  const sum = (m) => m.reduce((a, b) => a + b, 0);
  it('floodFill: 4-way contiguous (no diagonal leaks), global, inside a mask', () => {
    const r = px.floodFill(src, W, H, 0, 0);
    assert.equal(sum(r), 8);
    assert.equal(r[3], 0);
    assert.equal(sum(px.floodFill(Uint32Array.from([0, 9, 9, 0]), 2, 2, 0, 0)), 1, 'diagonal');
    assert.equal(sum(px.floodFill(src, W, H, 0, 0, { contiguous: false })), 14);
    const mask = new Uint8Array(W * H);
    mask[0] = mask[1] = mask[5] = 1;
    assert.equal(sum(px.floodFill(src, W, H, 0, 0, { mask })), 3);
    assert.equal(sum(px.floodFill(src, W, H, 4, 0, { mask })), 0, 'outside the mask');
  });
  it('bbox of opaque pixels, null when empty', () => {
    const b = new Uint32Array(6 * 5);
    assert.equal(px.bbox(b, 6, 5), null);
    b[1 * 6 + 2] = px.rgba(1, 2, 3);
    b[3 * 6 + 4] = px.rgba(1, 2, 3);
    b[4 * 6 + 0] = px.rgba(1, 2, 3, 0); // alpha 0 does not count
    assert.deepEqual(px.bbox(b, 6, 5), { x: 2, y: 1, w: 3, h: 3 });
  });
  it('copyRect / pasteRect clip at the canvas edges', () => {
    const c = px.copyRect(src, W, H, { x: 1, y: 2, w: 3, h: 2 });
    assert.deepEqual(c, Uint32Array.from([0, 9, 0, 0, 9, 9]));
    const off = px.copyRect(src, W, H, { x: 4, y: 3, w: 2, h: 2 });
    assert.deepEqual(off, Uint32Array.from([9, 0, 0, 0]));
    const dst = new Uint32Array(W * H);
    const r = px.pasteRect(dst, W, H, Uint32Array.from([7, 0, 7, 7]), 2, 2, 4, 3, {});
    assert.deepEqual(r, { x: 4, y: 3, w: 1, h: 1 });
    assert.equal(dst[19], 7);
  });
  it('flips and rotations', () => {
    const b = Uint32Array.from([1, 2, 3, 4, 5, 6]); // 3x2
    assert.deepEqual(px.flipH(b, 3, 2), Uint32Array.from([3, 2, 1, 6, 5, 4]));
    assert.deepEqual(px.flipV(b, 3, 2), Uint32Array.from([4, 5, 6, 1, 2, 3]));
    const r = px.rotate90(b, 3, 2);
    assert.equal(r.w, 2);
    assert.deepEqual(r.pixels, Uint32Array.from([4, 1, 5, 2, 6, 3]));
    assert.deepEqual(px.rotate90(r.pixels, 2, 3, false).pixels, b, 'counter-clockwise turns it back');
  });
});
