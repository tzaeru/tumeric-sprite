import { describe, it, assert } from './runner.js';
import { rgba } from '../pixels.js';
import { listEngines, getEngine, registerEngine, unregisterEngine, defaultParams, resolveParams } from '../propose/engine.js';
import { runEngine } from '../propose/run.js';
import { patchFill } from '../propose/patch-engine.js';

// Synthetic fixtures only: flat colours, stripes, checkerboards, seeded noise, two-colour bands.
const C = [
  rgba(38, 43, 68), rgba(90, 105, 136), rgba(192, 203, 220), rgba(255, 255, 255),
  rgba(38, 92, 66), rgba(99, 199, 77), rgba(180, 82, 82), rgba(234, 212, 170),
];
const img = (w, h, f) => {
  const p = new Uint32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p[y * w + x] = f(x, y);
  return p;
};
const rectMask = (w, h, rx, ry, rw, rh, m = new Uint8Array(w * h)) => {
  for (let y = ry; y < ry + rh; y++) for (let x = rx; x < rx + rw; x++) m[y * w + x] = 1;
  return m;
};
const without = (pixels, mask) => pixels.map((v, i) => (mask[i] ? 0 : v));
const lcg = (seed) => {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
};
const noise = (w, h, seed, colours) => {
  const r = lcg(seed);
  return img(w, h, () => colours[Math.floor(r() * colours.length)]);
};
const request = (w, h, context, mask, sources, params = {}) => ({
  width: w, height: h, mask, context, composite: context, sources, palette: Uint32Array.from(C), prompt: '', params,
});
const self = (w, h, pic, mask) => [{ label: 'self', width: w, height: h, pixels: without(pic, mask) }];
// The proposal over the whole canvas (0 outside the mask), for comparing with a picture.
const placed = (w, h, res) => {
  const out = new Uint32Array(w * h);
  const { x, y, w: rw, h: rh } = res.rect;
  for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++) out[(y + j) * w + x + i] = res.pixels[j * rw + i];
  return out;
};
const masked = (pixels, mask) => pixels.filter((_, i) => mask[i]);
const valuesOf = (sources) => new Set(sources.flatMap((s) => Array.from(s.pixels)));
const rejection = async (promise) => {
  try { await promise; } catch (e) { return e; }
  throw new Error('expected a rejection');
};

// 480x270 like a room: two-colour dithered bands with seeded speckles.
const room = (k, seed) => {
  const r = lcg(seed);
  return img(480, 270, (x, y) => {
    const band = Math.floor(y / 30);
    if (r() < 0.15) return C[(band + 3) % 8];
    return (x + y + k) % 2 ? C[band % 8] : C[(band + 1) % 8];
  });
};

describe('propose: engine registry', () => {
  it('the patch engine is registered with its few params', () => {
    const e = getEngine('patch');
    assert.ok(e, 'registered');
    assert.ok(listEngines().includes(e));
    assert.equal(e.worker, true);
    assert.equal(e.usesPrompt, false);
    assert.ok(e.label && e.about);
    assert.deepEqual(e.params.map((p) => [p.id, p.type]), [['detail', 'int'], ['seed', 'seed'], ['transparent', 'bool']]);
    assert.deepEqual(defaultParams(e), { detail: 7, seed: 1, transparent: false });
  });
  it('resolveParams fills defaults, snaps to the step and clamps', () => {
    const e = getEngine('patch');
    assert.deepEqual(resolveParams(e, {}), { detail: 7, seed: 1, transparent: false });
    assert.equal(resolveParams(e, { detail: 8 }).detail, 9, 'odd sizes only');
    assert.equal(resolveParams(e, { detail: 99 }).detail, 15);
    assert.equal(resolveParams(e, { detail: 'big' }).detail, 7);
    assert.equal(resolveParams(e, { seed: -4 }).seed, 0);
    assert.equal(resolveParams(e, { seed: '42' }).seed, 42);
    assert.equal(resolveParams(e, { transparent: 'true' }).transparent, true);
  });
  it('refuses a second engine with the same id or one without run()', () => {
    assert.throws(() => registerEngine({ id: 'patch', run() {} }));
    assert.throws(() => registerEngine({ id: 'no-run' }));
    assert.throws(() => registerEngine({ id: 'bad-param', run() {}, params: [{ id: 'x', type: 'colour' }] }));
    registerEngine({ id: 'test-throwaway', run() {} });
    assert.ok(getEngine('test-throwaway'));
    assert.ok(unregisterEngine('test-throwaway'));
    assert.equal(getEngine('test-throwaway'), null);
  });
});

describe('propose: patch engine', () => {
  it('every proposed pixel is copied from a source, none from the context', async () => {
    const w = 48;
    const h = 32;
    const pic = noise(w, h, 3, [C[6], C[7]]); // context colours that no source has
    const mask = rectMask(w, h, 12, 8, 20, 14);
    const sources = [
      { label: 'a', width: 30, height: 20, pixels: noise(30, 20, 4, [C[0], C[1], C[2]]) },
      { label: 'b', width: 9, height: 40, pixels: noise(9, 40, 5, [C[3], C[4]]) },
    ];
    const res = await patchFill(request(w, h, pic, mask, sources, { seed: 7 }));
    const allowed = valuesOf(sources);
    for (const v of masked(placed(w, h, res), mask)) assert.ok(allowed.has(v), `value ${v} is not in a source`);
  });
  it('proposes exactly the mask, solid inside, in the mask bounds', async () => {
    const w = 40;
    const h = 30;
    const pic = img(w, h, (x, y) => C[(x >> 2) % 3]);
    const mask = rectMask(w, h, 5, 4, 6, 6);
    rectMask(w, h, 20, 15, 9, 10, mask);
    mask[4 * w + 5] = 0; // a notch
    const res = await patchFill(request(w, h, pic, mask, self(w, h, pic, mask)));
    assert.deepEqual(res.rect, { x: 5, y: 4, w: 24, h: 21 });
    assert.equal(res.pixels.length, 24 * 21);
    const full = placed(w, h, res);
    for (let i = 0; i < w * h; i++) {
      if (mask[i]) assert.ok(full[i] >>> 24 === 255, `pixel ${i} is filled`);
      else assert.equal(full[i], 0, `pixel ${i} is outside the mask`);
    }
  });
  it('continues stripes and checkerboard dithers exactly in phase', async () => {
    const w = 40;
    const h = 24;
    const mask = rectMask(w, h, 10, 6, 15, 10);
    const patterns = {
      'vertical stripes': (x) => C[x % 3],
      'diagonal stripes': (x, y) => C[(x + 2 * y) % 5],
      checkerboard: (x, y) => C[(x + y) % 2 ? 0 : 2],
      '2x2 checks': (x, y) => C[((x >> 1) + (y >> 1)) % 2 ? 1 : 3],
    };
    for (const [name, f] of Object.entries(patterns)) {
      const pic = img(w, h, f);
      const res = await patchFill(request(w, h, pic, mask, self(w, h, pic, mask)));
      assert.deepEqual(masked(placed(w, h, res), mask), masked(pic, mask), name);
    }
    // the phase comes from the surroundings, not from where the source happens to start
    const pic = img(w, h, patterns.checkerboard);
    const tile = img(9, 7, (x, y) => C[(x + y + 1) % 2 ? 0 : 2]);
    const res = await patchFill(request(w, h, pic, mask, [{ label: 'tile', width: 9, height: 7, pixels: tile }]));
    assert.deepEqual(masked(placed(w, h, res), mask), masked(pic, mask), 'from a small tile in the other phase');
  });
  it('keeps two bands each on its side of the boundary', async () => {
    const w = 48;
    const h = 40;
    const top = (x, y) => C[(x + y) % 2 ? 6 : 7]; // dithered
    const bottom = (x) => C[x % 2 ? 4 : 5]; // stripes
    const pic = img(w, h, (x, y) => (y < 24 ? top(x, y) : bottom(x)));
    const mask = rectMask(w, h, 12, 8, 24, 26); // 16 rows above the boundary, 10 below
    const res = await patchFill(request(w, h, pic, mask, self(w, h, pic, mask)));
    assert.deepEqual(masked(placed(w, h, res), mask), masked(pic, mask), 'from the picture itself');
    // a source with the boundary elsewhere: the bands still follow the picture
    const other = img(30, 40, (x, y) => (y < 10 ? top(x, y) : bottom(x)));
    for (const seed of [1, 2, 3]) {
      const out = placed(w, h, await patchFill(request(w, h, pic, mask, [{ label: 'o', width: 30, height: 40, pixels: other }], { seed })));
      for (let i = 0; i < w * h; i++) {
        if (!mask[i]) continue;
        const above = Math.floor(i / w) < 24;
        const ok = above ? out[i] === C[6] || out[i] === C[7] : out[i] === C[4] || out[i] === C[5];
        assert.ok(ok, `seed ${seed}: pixel (${i % w}, ${Math.floor(i / w)}) crossed the boundary`);
      }
    }
  });
  it('the same seed gives the same proposal, another seed another one', async () => {
    const w = 48;
    const h = 32;
    const pic = noise(w, h, 5, C.slice(0, 4));
    const mask = rectMask(w, h, 14, 8, 20, 16);
    const run = (seed) => patchFill(request(w, h, pic, mask, self(w, h, pic, mask), { seed }));
    const a = await run(1);
    const b = await run(1);
    const c = await run(2);
    assert.deepEqual(a.pixels, b.pixels, 'deterministic');
    let differ = 0;
    for (let i = 0; i < a.pixels.length; i++) if (a.pixels[i] !== c.pixels[i]) differ++;
    assert.ok(differ > a.pixels.length / 5, `seed 2 differs in ${differ} of ${a.pixels.length} pixels`);
  });
  it('transparency off: copies only drawn pixels, the fill is solid', async () => {
    const w = 60;
    const h = 40;
    const r = lcg(9);
    const sky = img(w, h, () => (r() < 0.05 ? C[3] : r() < 0.02 ? C[2] : 0)); // stars on nothing
    const mask = rectMask(w, h, 15, 10, 30, 20);
    const res = await patchFill(request(w, h, sky, mask, self(w, h, sky, mask)));
    for (const v of masked(placed(w, h, res), mask)) assert.ok(v === C[3] || v === C[2], `got ${v}`);
  });
  it('transparency on: nothing is part of the pattern', async () => {
    const w = 60;
    const h = 40;
    const r = lcg(9);
    const sky = img(w, h, () => (r() < 0.05 ? C[3] : r() < 0.02 ? C[2] : 0));
    const mask = rectMask(w, h, 15, 10, 30, 20);
    const res = await patchFill(request(w, h, sky, mask, self(w, h, sky, mask), { transparent: true }));
    const inside = masked(placed(w, h, res), mask);
    const stars = inside.filter((v) => v).length;
    assert.ok(inside.every((v) => v === 0 || v === C[3] || v === C[2]));
    const density = stars / inside.length;
    assert.ok(density > 0.015 && density < 0.25, `star density ${density.toFixed(3)} (source about 0.07)`);
  });
  it('an empty mask proposes nothing; a whole-canvas mask is filled from the sources alone', async () => {
    const w = 40;
    const h = 30;
    const empty = await patchFill(request(w, h, new Uint32Array(w * h), new Uint8Array(w * h), []));
    assert.deepEqual(empty.rect, { x: 0, y: 0, w: 0, h: 0 });
    assert.equal(empty.pixels.length, 0);
    const sources = [{ label: 'n', width: 25, height: 17, pixels: noise(25, 17, 2, C.slice(2, 6)) }];
    const res = await patchFill(request(w, h, new Uint32Array(w * h), new Uint8Array(w * h).fill(1), sources));
    assert.deepEqual(res.rect, { x: 0, y: 0, w, h });
    const allowed = valuesOf(sources);
    assert.ok(Array.from(res.pixels).every((v) => allowed.has(v)), 'filled from the source');
  });
  it('copes with sources smaller than a window and of other sizes', async () => {
    const w = 30;
    const h = 20;
    const pic = img(w, h, (x, y) => C[(x + y) % 2]);
    const mask = rectMask(w, h, 8, 5, 12, 9);
    const sources = [
      { label: 'tiny', width: 2, height: 2, pixels: Uint32Array.from([C[0], C[1], C[1], C[0]]) },
      { label: 'strip', width: 5, height: 1, pixels: Uint32Array.from([C[1], 0, C[0], 0, C[1]]) },
    ];
    for (const detail of [3, 7, 15]) {
      for (const transparent of [false, true]) {
        const res = await patchFill(request(w, h, pic, mask, sources, { detail, transparent }));
        const out = masked(placed(w, h, res), mask);
        const ok = (v) => v === C[0] || v === C[1] || (transparent && v === 0);
        assert.ok(out.every(ok), `detail ${detail}, transparent ${transparent}`);
        if (!transparent) assert.ok(out.every((v) => v), 'solid');
      }
    }
  });
  it('never copies back what lies under the mask in the target layer itself', async () => {
    const w = 40;
    const h = 30;
    const mask = rectMask(w, h, 10, 8, 16, 12);
    const layer = noise(w, h, 6, C.slice(0, 3));
    rectMask(w, h, 12, 10, 6, 6).forEach((m, i) => { if (m) layer[i] = C[6]; }); // only under the mask
    for (const transparent of [false, true]) {
      const res = await patchFill(request(w, h, layer, mask, [{ label: 'layer', width: w, height: h, pixels: layer }], { transparent }));
      assert.ok(!res.pixels.includes(C[6]), `transparent ${transparent}`);
    }
    // the same spot in another source is fair game
    const other = img(w + 1, h, (x, y) => (x < w && mask[y * w + x] ? C[6] : 0));
    const res = await patchFill(request(w, h, layer, mask, [{ label: 'other', width: w + 1, height: h, pixels: other }]));
    assert.ok(masked(placed(w, h, res), mask).every((v) => v === C[6]), 'copied from under the mask of another source');
    // a layer with nothing outside the mask cannot be told from any other source: copied from
    const blank = img(w, h, (x, y) => (mask[y * w + x] ? C[2] : 0));
    const fromBlank = await patchFill(request(w, h, blank, mask, [{ label: 'layer', width: w, height: h, pixels: blank }]));
    assert.ok(masked(placed(w, h, fromBlank), mask).every((v) => v === C[2]));
  });
  it('fails with a message for the user when there is nothing to copy', async () => {
    const w = 10;
    const h = 10;
    const mask = rectMask(w, h, 2, 2, 4, 4);
    const pic = img(w, h, () => C[0]);
    let e = await rejection(patchFill(request(w, h, pic, mask, [])));
    assert.equal(e.message, 'Choose at least one source to copy from.');
    e = await rejection(patchFill(request(w, h, pic, mask, [{ label: 'Sky', width: 4, height: 4, pixels: new Uint32Array(16) }])));
    assert.equal(e.message, 'The source "Sky" is empty: there is nothing to copy from.');
    e = await rejection(patchFill(request(w, h, pic, mask, [
      { label: 'a', width: 2, height: 2, pixels: new Uint32Array(4) },
      { label: 'b', width: 1, height: 1, pixels: new Uint32Array(1) },
    ], { transparent: true })));
    assert.equal(e.message, 'The sources are empty: there is nothing to copy from.');
    e = await rejection(patchFill(request(w, h, pic, new Uint8Array(5), self(w, h, pic, mask))));
    assert.ok(/mask/.test(e.message), e.message);
    e = await rejection(patchFill(request(w, h, pic, mask, [{ label: 'Bad', width: 3, height: 3, pixels: new Uint32Array(4) }])));
    assert.ok(/Bad/.test(e.message), e.message);
  });
  it('reports progress up to 1 and stops when the signal is aborted', async () => {
    const w = 120;
    const h = 80;
    const pic = noise(w, h, 8, C.slice(0, 5));
    const mask = rectMask(w, h, 20, 15, 80, 50);
    const seen = [];
    await patchFill(request(w, h, pic, mask, self(w, h, pic, mask)), { progress: (f) => seen.push(f) });
    assert.equal(seen.at(-1), 1);
    assert.ok(seen.every((f, i) => f >= 0 && f <= 1 && (i === 0 || f >= seen[i - 1])), `progress ${seen}`);
    let e = await rejection(patchFill(request(w, h, pic, mask, self(w, h, pic, mask)), { signal: { aborted: true } }));
    assert.equal(e.name, 'AbortError');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    e = await rejection(patchFill(request(480, 270, room(0, 1), new Uint8Array(480 * 270).fill(1),
      [{ label: 'r', width: 480, height: 270, pixels: room(1, 2) }]), { signal: controller.signal }));
    assert.equal(e.name, 'AbortError', 'an AbortSignal stops a long run on the main thread');
  });
});

describe('propose: running engines', () => {
  it('runs the patch engine in a worker, with progress, as a direct run would', async () => {
    const w = 64;
    const h = 48;
    const pic = noise(w, h, 11, C.slice(0, 4));
    const mask = rectMask(w, h, 16, 12, 30, 20);
    const req = request(w, h, pic, mask, self(w, h, pic, mask), { seed: 3 });
    const seen = [];
    const job = runEngine('patch', req, { onProgress: (f) => seen.push(f) });
    const viaWorker = await job.promise;
    const direct = await patchFill(req);
    assert.deepEqual(viaWorker.rect, direct.rect);
    assert.deepEqual(viaWorker.pixels, direct.pixels, 'same proposal in the worker');
    assert.ok(viaWorker.pixels instanceof Uint32Array);
    assert.equal(seen.at(-1), 1, 'progress reaches 1');
    assert.equal(req.mask.length, w * h, "the caller's arrays stay usable");
  });
  it('cancel() stops a worker run at once', async () => {
    const W = 480;
    const H = 270;
    const req = request(W, H, new Uint32Array(W * H), new Uint8Array(W * H).fill(1),
      [{ label: 'r', width: W, height: H, pixels: room(0, 4) }, { label: 's', width: W, height: H, pixels: room(1, 5) }]);
    let progressAfterCancel = false;
    let cancelled = false;
    let job;
    const started = new Promise((resolve) => {
      job = runEngine('patch', req, { onProgress: () => { if (cancelled) progressAfterCancel = true; resolve(); } });
    });
    const outcome = rejection(job.promise);
    await Promise.race([started, outcome, new Promise((resolve) => setTimeout(resolve, 3000))]);
    const t0 = performance.now();
    cancelled = true;
    job.cancel();
    const e = await outcome;
    const ms = performance.now() - t0;
    assert.equal(e.name, 'AbortError');
    assert.ok(ms < 200, `rejected after ${Math.round(ms)} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!progressAfterCancel, 'no progress after cancel()');
    job.cancel(); // twice is harmless
  });
  it('passes engine errors through with their message; unknown engines fail', async () => {
    const mask = rectMask(8, 8, 2, 2, 3, 3);
    let e = await rejection(runEngine('patch', request(8, 8, new Uint32Array(64), mask, [])).promise);
    assert.equal(e.message, 'Choose at least one source to copy from.');
    e = await rejection(runEngine('no-such-engine', {}).promise);
    assert.ok(/no-such-engine/.test(e.message));
  });
  it('runs main-thread engines with an abort signal', async () => {
    let signal = null;
    registerEngine({
      id: 'test-main-thread',
      worker: false,
      run: (req, hooks) => new Promise((resolve, reject) => {
        signal = hooks.signal;
        hooks.progress(0.5);
        if (req.finish) resolve({ rect: { x: 0, y: 0, w: 1, h: 1 }, pixels: Uint32Array.of(C[0]) });
        hooks.signal.addEventListener('abort', () => reject(new Error('engine noticed')));
      }),
    });
    try {
      const seen = [];
      const done = await runEngine('test-main-thread', { finish: true }, { onProgress: (f) => seen.push(f) }).promise;
      assert.deepEqual(seen, [0.5]);
      assert.deepEqual(done.pixels, Uint32Array.of(C[0]));
      const job = runEngine('test-main-thread', {});
      await new Promise((resolve) => setTimeout(resolve, 10));
      job.cancel();
      const e = await rejection(job.promise);
      assert.equal(e.name, 'AbortError');
      assert.ok(signal.aborted, 'the engine saw the abort');
    } finally {
      unregisterEngine('test-main-thread');
    }
  });
});

describe('propose: speed', () => {
  const W = 480;
  const H = 270;
  const pic = room(0, 21);
  const sources = (mask) => [
    { label: 'room', width: W, height: H, pixels: without(pic, mask) },
    { label: 'b', width: W, height: H, pixels: room(1, 22) },
    { label: 'c', width: W, height: H, pixels: room(0, 23) },
  ];
  it('a 100x60 hole against three 480x270 sources', async () => {
    const mask = rectMask(W, H, 190, 105, 100, 60);
    const t0 = performance.now();
    await patchFill(request(W, H, pic, mask, sources(mask)));
    const ms = performance.now() - t0;
    assert.ok(ms < 6000, `took ${Math.round(ms)} ms (about 1 s expected)`);
  });
  it('a whole 480x270 fill in the worker', async () => {
    const mask = new Uint8Array(W * H).fill(1);
    const t0 = performance.now();
    const res = await runEngine('patch', request(W, H, new Uint32Array(W * H), mask, sources(mask))).promise;
    const ms = performance.now() - t0;
    assert.equal(res.pixels.length, W * H);
    assert.ok(ms < 30000, `took ${Math.round(ms)} ms (a few seconds expected)`);
  });
});
