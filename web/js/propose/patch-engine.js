// Patch synthesis: fills the mask with pieces copied verbatim from the sources. No DOM.
//
// Exemplar-based inpainting in the order of Criminisi, Pérez and Toyama (2004): the pixel on the
// fill front with the highest priority goes next, the source window that best matches the pixels
// already known around it is found, and every still empty mask pixel of that window is copied
// from it. Priority = confidence (how much around the pixel is known, and how sure) times a
// structure term (edges that run into the hole go first, so colour bands and outlines are carried
// across before flat areas close over them). Where nothing around the mask is known, the fill
// starts from a random window and grows from there.
//
// Pixel art specifics:
// - Values are only ever copied, never mixed, so the fill stays in palette and keeps dithering.
//   Matching compares colour classes through a table: any difference costs at least BASE, so an
//   exact continuation (dither phase, cluster shape) always beats a "nearly the same colour" one.
// - The structure term looks at luminance blurred with [1 2 2 2 1], which cancels 2- and 4-pixel
//   dither patterns exactly, so a dithered gradient reads as a gradient and not as edges.
// - Coherence (Ashikhmin 2001): the windows that continue the copies next to the pixel are tried
//   first, and one of them wins when it is as good as the best. Copies grow into coherent chunks.
// - Among equally good windows (within EPS of the best), one at about the same height wins: a
//   source the size of the canvas is assumed to share its layout (sky above, floor below); other
//   sizes are scaled to the canvas. A seeded random pick decides between those, and the seed also
//   varies the fill order a little; that is what another seed changes.
// - The search scans every source position with early termination; for big fills it scans a
//   seeded stride and refines around the best hits, within a budget that depends on counts only,
//   so results never depend on the machine.
// - A last refinement re-picks each proposed pixel from the continuations of its neighbours'
//   copies, judged by its surroundings without itself, and only among values its neighbours
//   already have; that smooths the seams where fronts meet without bringing anything new in.
// - A source that is the target layer itself (canvas-sized, equal to the context outside the
//   mask, with something drawn there) is never copied from under the mask: that is the area
//   being replaced. Without this, "transparency is part of the pattern" would copy a cleared
//   hole back as more nothing, and an uncleared one would come back as it was.

import { registerEngine, resolveParams } from './engine.js';

export const PATCH_PARAMS = [
  {
    id: 'detail', label: 'Detail size', type: 'int', min: 3, max: 15, step: 2, default: 7,
    tip: 'Width in pixels of the pieces that are compared and copied. Larger keeps bigger shapes together; smaller follows the surroundings more closely.',
  },
  {
    id: 'seed', label: 'Seed', type: 'seed', min: 0, max: 999999, step: 1, default: 1,
    tip: 'Another seed gives another proposal where the sources allow more than one.',
  },
  {
    id: 'transparent', label: 'Transparency is part of the pattern', type: 'bool', default: false,
    tip: 'Off: only drawn pixels are copied and the fill is solid. On: empty pixels count as a colour, for sparse layers such as stars or clouds on nothing.',
  },
];

const BASE = 20000; // least cost of two different colours
const COLOR_MAX = 9 * 65025; // weighted RGB distance of black and white
const MAX_COST = BASE + COLOR_MAX; // colour against nothing, or a known pixel against no source
const COPY_COST = BASE >> 2; // a pixel the window would copy but cannot (outside its source)
const EPS = 0.25; // windows within 25% of the best count as equally good
const ALPHA = 0.2; // priority of a flat front relative to a strong edge
const JITTER = 0.05; // seeded priority noise
const KERN = [1, 2, 2, 2, 1]; // structure blur, separable
const MAX_CLASSES = 1024;
const RESERVOIR = 48; // equally good windows kept per search
const REFINE = 8; // best hits whose neighbours a strided search also tries
const WORK_BUDGET = 4e8; // window pixels compared per run before the search starts to stride
const MIN_EVALS = 30000; // candidates per search, however big the fill
const REFINE_PASSES = 2;
const FILL_SHARE = 0.9; // of the progress bar; refinement takes the rest
const REPORT_MS = 50;
const YIELD_MS = 40;

export async function patchFill(request, hooks = {}) {
  const { W, H, mask, context, sources } = checkRequest(request);
  const params = resolveParams(PATCH_PARAMS, request.params ?? {});
  const R = (params.detail - 1) >> 1;
  const SIDE = 2 * R + 1;
  const AREA = SIDE * SIDE;
  const transparent = params.transparent;
  const rng = mulberry32(params.seed >>> 0);
  const { progress, signal } = hooks;

  // ---- the mask ----
  let mx0 = W, my0 = H, mx1 = -1, my1 = -1, total = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0, i = y * W; x < W; x++, i++) {
      if (!mask[i]) continue;
      total++;
      if (x < mx0) mx0 = x;
      if (x > mx1) mx1 = x;
      if (y < my0) my0 = y;
      if (y > my1) my1 = y;
    }
  }
  if (!total) return { rect: { x: 0, y: 0, w: 0, h: 0 }, pixels: new Uint32Array(0) };
  if (!sources.length) throw new Error('Choose at least one source to copy from.');
  // Everything the fill can look at: windows reach R, the structure term R + 3 further.
  const M = R + 4;
  const wx0 = Math.max(0, mx0 - M), wy0 = Math.max(0, my0 - M);
  const wx1 = Math.min(W - 1, mx1 + M), wy1 = Math.min(H - 1, my1 + M);

  // ---- colour classes: 0 = empty, 1.. = colours, K = missing ----
  const classes = makeClasses();
  const N = W * H;
  const tcl = new Int16Array(N).fill(-1); // class of a known target pixel, -1 = unknown
  const conf = new Float32Array(N);
  for (let y = wy0; y <= wy1; y++) {
    for (let x = wx0, i = y * W + x; x <= wx1; x++, i++) {
      if (mask[i]) continue;
      const v = context[i];
      if (v >>> 24) tcl[i] = classes.of(v);
      else if (transparent) tcl[i] = 0;
      else continue;
      conf[i] = 1;
    }
  }

  // ---- sources in one padded atlas of classes (AC) and values (AV) ----
  // A source the size of the canvas that equals the context outside the mask, where the context
  // has drawn something, is the target layer itself: what lies under the mask there is what the
  // fill replaces, never something to copy (whether the caller cleared it or not, and also when
  // empty pixels count).
  const isTarget = (s) => {
    if (s.width !== W || s.height !== H) return false;
    const px = s.pixels;
    let drawnOutside = false;
    for (let i = 0; i < N; i++) {
      if (mask[i]) continue;
      const v = context[i] >>> 24 ? context[i] : 0;
      if ((px[i] >>> 24 ? px[i] : 0) !== v) return false;
      if (v) drawnOutside = true;
    }
    return drawnOutside;
  };
  const PAD = R;
  let maxW = 0;
  for (const s of sources) maxW = Math.max(maxW, s.width);
  const AW = maxW + 2 * PAD;
  let AH = PAD;
  const tops = sources.map((s) => { const t = AH; AH += s.height + PAD; return t; });
  const atlasClass = new Int32Array(AW * AH);
  const AV = new Uint32Array(AW * AH);
  const rowY = new Float32Array(AH); // atlas row -> row on the canvas, for the height preference
  let nCand = 0;
  let drawn = 0; // pixels with a colour that may be copied
  sources.forEach((s, si) => {
    const { width: sw, height: sh, pixels: px } = s;
    const hole = isTarget(s) ? mask : null;
    for (let y = 0; y < sh; y++) {
      rowY[tops[si] + y] = sh === H ? y : (y + 0.5) * (H / sh) - 0.5;
      let a = (tops[si] + y) * AW + PAD;
      for (let x = 0, i = y * sw; x < sw; x++, i++, a++) {
        const v = px[i];
        if (hole && hole[i]) continue;
        if (v >>> 24) {
          atlasClass[a] = classes.of(v) + 1;
          AV[a] = v;
          nCand++;
          drawn++;
        } else if (transparent) {
          atlasClass[a] = 1; // class 0, stored +1
          nCand++;
        }
      }
    }
  });
  if (!drawn) {
    throw new Error(sources.length === 1
      ? `The source "${sources[0].label ?? 'source'}" is empty: there is nothing to copy from.`
      : 'The sources are empty: there is nothing to copy from.');
  }
  const K = classes.size;
  const MISSING = K;
  const NC = K + 1;
  const UROW = K * NC;
  const AC = new Uint16Array(AW * AH);
  const cands = new Int32Array(nCand);
  for (let a = 0, n = 0; a < AC.length; a++) {
    const c = atlasClass[a];
    if (c) { AC[a] = c - 1; cands[n++] = a; } else AC[a] = MISSING;
  }

  // ---- cost table T[target class * NC + source class]; row K is "to be copied" ----
  const T = new Int32Array(NC * NC);
  const vals = classes.values;
  for (let t = 0; t < K; t++) {
    for (let s = 0; s < K; s++) T[t * NC + s] = t === s ? 0 : (t && s ? colorCost(vals[t], vals[s]) : MAX_COST);
    T[t * NC + MISSING] = MAX_COST;
  }
  T[UROW + MISSING] = COPY_COST;
  const lum = new Float32Array(K);
  for (let c = 1; c < K; c++) {
    const v = vals[c];
    lum[c] = 0.299 * (v & 255) + 0.587 * ((v >>> 8) & 255) + 0.114 * ((v >>> 16) & 255);
  }

  // ---- window offsets, nearest first (early termination meets the telling pixels first) ----
  const win = [];
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) win.push([dx, dy]);
  win.sort((a, b) => (a[0] * a[0] + a[1] * a[1]) - (b[0] * b[0] + b[1] * b[1]) || a[1] - b[1] || a[0] - b[0]);
  const WDX = Int32Array.from(win, (w) => w[0]);
  const WDY = Int32Array.from(win, (w) => w[1]);
  const WT = Int32Array.from(win, (w) => w[1] * W + w[0]);
  const WA = Int32Array.from(win, (w) => w[1] * AW + w[0]);

  // ---- structure: luminance of the known pixels blurred with KERN (which cancels 2- and 4-pixel
  // dithers) and its gradient; D = how much an edge runs across the front ----
  const BL = new Float32Array(N);
  const BW = new Float32Array(N);
  const GX = new Float32Array(N);
  const GY = new Float32Array(N);
  const GV = new Uint8Array(N);
  const blur = (x0, y0, x1, y1) => {
    x0 = Math.max(x0, 0); y0 = Math.max(y0, 0); x1 = Math.min(x1, W - 1); y1 = Math.min(y1, H - 1);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        let s = 0;
        let w = 0;
        for (let j = -2; j <= 2; j++) {
          const yy = y + j;
          if (yy < 0 || yy >= H) continue;
          for (let i = -2; i <= 2; i++) {
            const xx = x + i;
            if (xx < 0 || xx >= W) continue;
            const c = tcl[yy * W + xx];
            if (c < 0) continue;
            const k = KERN[i + 2] * KERN[j + 2];
            s += k * lum[c];
            w += k;
          }
        }
        BL[y * W + x] = w ? s / w : 0;
        BW[y * W + x] = w;
      }
    }
  };
  const gradients = (x0, y0, x1, y1) => {
    x0 = Math.max(x0, 1); y0 = Math.max(y0, 1); x1 = Math.min(x1, W - 2); y1 = Math.min(y1, H - 2);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0, i = y * W + x; x <= x1; x++, i++) {
        if (tcl[i] < 0 || !BW[i - 1] || !BW[i + 1] || !BW[i - W] || !BW[i + W]) { GV[i] = 0; continue; }
        GX[i] = BL[i + 1] - BL[i - 1];
        GY[i] = BL[i + W] - BL[i - W];
        GV[i] = 1;
      }
    }
  };
  blur(wx0, wy0, wx1, wy1);
  gradients(wx0, wy0, wx1, wy1);
  let gmax = 0;
  for (let y = wy0; y <= wy1; y++) {
    for (let x = wx0, i = y * W + x; x <= wx1; x++, i++) {
      if (GV[i]) gmax = Math.max(gmax, Math.hypot(GX[i], GY[i]));
    }
  }
  const prioSalt = rng();
  const known = (x, y) => x >= 0 && y >= 0 && x < W && y < H && tcl[y * W + x] >= 0;

  const priority = (p) => {
    const px = p % W;
    const py = (p - px) / W;
    let nx = 0;
    let ny = 0;
    for (let d = -1; d <= 1; d++) {
      nx += known(px + 1, py + d) - known(px - 1, py + d);
      ny += known(px + d, py + 1) - known(px + d, py - 1);
    }
    const len = Math.hypot(nx, ny);
    if (len) { nx /= len; ny /= len; }
    let cs = 0;
    let dmax = 0;
    for (let k = 0; k < AREA; k++) {
      const qx = px + WDX[k];
      const qy = py + WDY[k];
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
      const q = p + WT[k];
      if (tcl[q] < 0) continue;
      cs += conf[q];
      if (GV[q] && gmax) {
        // isophote (-gy, gx) against the front normal; without a normal, the edge strength
        const v = len ? Math.abs(-GY[q] * nx + GX[q] * ny) : Math.hypot(GX[q], GY[q]);
        if (v > dmax) dmax = v;
      }
    }
    const D = gmax ? Math.min(1, dmax / gmax) : 0;
    return (cs / AREA) * (ALPHA + D) * (1 + JITTER * hash01(p, prioSalt));
  };

  // ---- the front: a lazy max-heap of (priority, pixel, stamp) ----
  const stamp = new Int32Array(N);
  let hp = new Float64Array(1024);
  let hi = new Int32Array(1024);
  let hs = new Int32Array(1024);
  let hn = 0;
  const heapPush = (prio, p) => {
    if (hn === hp.length) {
      const grow = (a) => { const b = new a.constructor(a.length * 2); b.set(a); return b; };
      hp = grow(hp); hi = grow(hi); hs = grow(hs);
    }
    let i = hn++;
    const st = ++stamp[p];
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (hp[parent] >= prio) break;
      hp[i] = hp[parent]; hi[i] = hi[parent]; hs[i] = hs[parent];
      i = parent;
    }
    hp[i] = prio; hi[i] = p; hs[i] = st;
  };
  const heapPop = () => { // -> pixel, or -1 when the front is empty
    while (hn > 0) {
      const p = hi[0];
      const st = hs[0];
      hn--;
      if (hn > 0) {
        const prio = hp[hn], q = hi[hn], qs = hs[hn];
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= hn) break;
          if (c + 1 < hn && hp[c + 1] > hp[c]) c++;
          if (hp[c] <= prio) break;
          hp[i] = hp[c]; hi[i] = hi[c]; hs[i] = hs[c];
          i = c;
        }
        hp[i] = prio; hi[i] = q; hs[i] = qs;
      }
      if (st === stamp[p] && tcl[p] < 0) return p;
    }
    return -1;
  };
  const isFront = (q) => {
    const x = q % W;
    const y = (q - x) / W;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && known(x + dx, y + dy)) return true;
    }
    return false;
  };
  for (let y = my0; y <= my1; y++) {
    for (let x = mx0, i = y * W + x; x <= mx1; x++, i++) {
      if (mask[i] && isFront(i)) heapPush(priority(i), i);
    }
  }

  // ---- search state ----
  const out = new Uint32Array(N);
  const srcPos = new Int32Array(N).fill(-1);
  const offs = new Int32Array(AREA);
  const rows = new Int32Array(AREA);
  const uoffs = new Int32Array(AREA);
  const cohA = new Int32Array(AREA);
  const cohD = new Float64Array(AREA);
  const rsCi = new Int32Array(RESERVOIR);
  const rsA = new Int32Array(RESERVOIR);
  const rsD = new Float64Array(RESERVOIR);
  const rsK = new Float64Array(RESERVOIR);
  let n = 0; // pairs in the current window: known ones first, then those to copy
  let nk = 0;
  let nCoh = 0;
  let py = 0;
  let salt = 0;
  let best = Infinity;
  let thr = Infinity;
  let rsN = 0;
  let rsMax = 0; // index of the largest key in the reservoir
  let steps = 0;
  let globalSteps = 0;
  let filled = 0;
  let work = 0; // window pixels compared so far
  let scanned = 0; // candidates scanned so far
  let remaining = total;

  // The pairs to compare around p, and the continuations of the copies there (cohA). Without
  // the centre (refinement), the window judges what p should be from its surroundings only.
  const buildWindow = (p, withCentre = true) => {
    const px = p % W;
    py = (p - px) / W;
    nk = 0;
    nCoh = 0;
    let nu = 0;
    for (let k = 0; k < AREA; k++) {
      const qx = px + WDX[k];
      const qy = py + WDY[k];
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
      const q = p + WT[k];
      const c = tcl[q];
      if (c >= 0) {
        if (withCentre || k) {
          offs[nk] = WA[k];
          rows[nk] = c * NC;
          nk++;
        }
        const s = srcPos[q];
        if (s >= 0) {
          const a = s - WA[k];
          if (AC[a] !== MISSING) {
            let j = 0;
            while (j < nCoh && cohA[j] !== a) j++;
            if (j === nCoh) cohA[nCoh++] = a;
          }
        }
      } else if (mask[q]) uoffs[nu++] = WA[k];
    }
    for (let j = 0; j < nu; j++) { offs[nk + j] = uoffs[j]; rows[nk + j] = UROW; }
    n = nk + nu;
  };
  const cost = (a, limit) => {
    let d = 0;
    let k = 0;
    while (k < n) {
      d += T[rows[k] + AC[a + offs[k]]];
      k++;
      if (d > limit) break;
    }
    work += k;
    return d;
  };
  // Lower is preferred among equally good windows: about the same height, then seeded chance.
  const key = (a) => Math.abs(rowY[(a / AW) | 0] - py) / (R + 1) + hash01(a, salt);
  const setBest = (d) => {
    best = d;
    thr = Math.floor(d * (1 + EPS));
    let j = 0;
    for (let i = 0; i < rsN; i++) {
      if (rsD[i] <= thr) { rsCi[j] = rsCi[i]; rsA[j] = rsA[i]; rsD[j] = rsD[i]; rsK[j] = rsK[i]; j++; }
    }
    rsN = j;
    rsMax = 0;
    for (let i = 1; i < rsN; i++) if (rsK[i] > rsK[rsMax]) rsMax = i;
  };
  const consider = (ci, a, d) => { // d <= thr
    if (d < best) setBest(d);
    const k = key(a);
    let i;
    if (rsN < RESERVOIR) {
      i = rsN++;
    } else {
      if (k >= rsK[rsMax]) return;
      i = rsMax;
    }
    rsCi[i] = ci; rsA[i] = a; rsD[i] = d; rsK[i] = k;
    rsMax = 0;
    for (let j = 1; j < rsN; j++) if (rsK[j] > rsK[rsMax]) rsMax = j;
  };
  // Every n-th candidate, so that the searches still to come fit the work budget. It depends on
  // counts only, never on time, so a request always gives the same result.
  const stride = () => {
    const perStep = steps ? filled / steps : 0.4 * AREA;
    const searchesLeft = Math.max(1, (remaining / Math.max(1, perStep)) * (globalSteps / (steps + 1)));
    const pairsPerCandidate = scanned ? work / scanned : 4;
    const budget = Math.max(MIN_EVALS, (WORK_BUDGET - work) / searchesLeft / pairsPerCandidate);
    return Math.max(1, Math.ceil(nCand / budget));
  };

  const search = () => { // -> atlas index of the window to copy
    salt = rng();
    best = Infinity;
    thr = Infinity;
    rsN = 0;
    let cohBest = Infinity;
    for (let j = 0; j < nCoh; j++) {
      cohD[j] = cost(cohA[j], Infinity);
      if (cohD[j] < cohBest) cohBest = cohD[j];
    }
    if (cohBest > 0) {
      globalSteps++;
      if (nCoh) setBest(cohBest);
      const step = stride();
      const phase = step > 1 ? rng() % step : 0;
      let pairs = 0;
      for (let ci = phase; ci < nCand; ci += step) {
        const a = cands[ci];
        let d = 0;
        let k = 0;
        while (k < n) {
          d += T[rows[k] + AC[a + offs[k]]];
          k++;
          if (d > thr) break;
        }
        pairs += k;
        if (d <= thr) consider(ci, a, d);
      }
      work += pairs;
      scanned += Math.ceil((nCand - phase) / step);
      if (step > 1 && rsN) {
        // the stride may have stepped over the best; look at the neighbours of the best hits
        const order = Array.from({ length: rsN }, (_, i) => i).sort((i, j) => rsD[i] - rsD[j] || rsCi[i] - rsCi[j]);
        const around = order.slice(0, REFINE).map((i) => rsCi[i]);
        for (const c0 of around) {
          const lo = Math.max(0, c0 - step + 1);
          const hi = Math.min(nCand - 1, c0 + step - 1);
          for (let ci = lo; ci <= hi; ci++) {
            if (ci === c0) continue;
            const a = cands[ci];
            const d = cost(a, thr);
            if (d <= thr) consider(ci, a, d);
          }
        }
      }
    }
    // a continuation that is as good as the best wins
    const limit = cohBest === 0 ? 0 : thr;
    let pick = -1;
    let pickK = Infinity;
    for (let j = 0; j < nCoh; j++) {
      if (cohD[j] > limit) continue;
      const k = key(cohA[j]);
      if (k < pickK) { pickK = k; pick = cohA[j]; }
    }
    if (pick >= 0) return pick;
    for (let i = 0; i < rsN; i++) {
      if (rsD[i] <= thr && rsK[i] < pickK) { pickK = rsK[i]; pick = rsA[i]; }
    }
    return pick >= 0 ? pick : cands[rng() % nCand];
  };

  // No pixel around is known: a window from a few random ones, whole and at about the same
  // height if possible.
  const anyWindow = () => {
    salt = rng();
    let pick = -1;
    let pickD = Infinity;
    let pickK = Infinity;
    for (let t = 0; t < 256; t++) {
      const a = cands[rng() % nCand];
      const d = cost(a, pickD);
      const k = key(a);
      if (d < pickD || (d === pickD && k < pickK)) { pick = a; pickD = d; pickK = k; }
    }
    return pick;
  };

  const maskList = new Int32Array(total);
  for (let i = 0, j = 0; i < N; i++) if (mask[i]) maskList[j++] = i;
  const seedPixel = () => {
    const start = rng() % total;
    for (let j = 0; j < total; j++) {
      const p = maskList[(start + j) % total];
      if (tcl[p] < 0) return p;
    }
    return -1;
  };

  const copy = (p, a, c) => {
    for (let k = 0; k < AREA; k++) {
      const qx = (p % W) + WDX[k];
      const qy = py + WDY[k];
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
      const q = p + WT[k];
      if (!mask[q] || tcl[q] >= 0) continue;
      const s = a + WA[k];
      const cls = AC[s];
      if (cls === MISSING) continue;
      tcl[q] = cls;
      out[q] = AV[s];
      srcPos[q] = s;
      conf[q] = c;
      remaining--;
      filled++;
    }
  };
  const confidence = (p) => {
    const px = p % W;
    let cs = 0;
    for (let k = 0; k < AREA; k++) {
      const qx = px + WDX[k];
      const qy = py + WDY[k];
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
      cs += conf[p + WT[k]];
    }
    return cs / AREA;
  };
  const update = (p) => {
    const px = p % W;
    blur(px - R - 2, py - R - 2, px + R + 2, py + R + 2);
    gradients(px - R - 3, py - R - 3, px + R + 3, py + R + 3);
    const reach = 2 * R + 3;
    const x0 = Math.max(mx0, px - reach), x1 = Math.min(mx1, px + reach);
    const y0 = Math.max(my0, py - reach), y1 = Math.min(my1, py + reach);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0, q = y * W + x; x <= x1; x++, q++) {
        if (mask[q] && tcl[q] < 0 && isFront(q)) heapPush(priority(q), q);
      }
    }
  };

  // Progress, cancellation and a breath for the event loop, every few dozen milliseconds.
  let lastReport = now();
  let lastYield = lastReport;
  const tick = async (fraction) => {
    if (signal?.aborted) throw abortError();
    const t = now();
    if (progress && t - lastReport >= REPORT_MS) { progress(fraction); lastReport = t; }
    if (t - lastYield >= YIELD_MS) {
      await yieldToEventLoop();
      if (signal?.aborted) throw abortError();
      lastYield = now();
    }
  };

  // ---- fill ----
  while (remaining > 0) {
    if ((steps & 7) === 0) await tick(FILL_SHARE * (1 - remaining / total));
    let p = heapPop();
    if (p < 0) p = seedPixel();
    buildWindow(p);
    const c = confidence(p);
    const a = nk ? search() : anyWindow();
    copy(p, a, c);
    update(p);
    steps++;
  }

  // ---- refinement: where the copies of two fronts meet, a pixel may fit its surroundings
  // better as the continuation of a neighbour's copy. It only ever takes a value one of its
  // eight neighbours has: refinement smooths seams, it never brings in anything new. ----
  const nearValue = (p, c) => {
    const x = p % W;
    const y = (p - x) / W;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if ((dx || dy) && known(x + dx, y + dy) && tcl[(y + dy) * W + x + dx] === c) return true;
      }
    }
    return false;
  };
  for (let pass = 0; pass < REFINE_PASSES; pass++) {
    let changed = 0;
    for (let j = 0; j < total; j++) {
      if ((j & 255) === 0) await tick(FILL_SHARE + (1 - FILL_SHARE) * (pass + j / total) / REFINE_PASSES);
      const p = maskList[j];
      buildWindow(p, false);
      if (nCoh < 2) continue;
      const cur = srcPos[p];
      let pick = cur;
      let pickD = cost(cur, Infinity);
      for (let i = 0; i < nCoh && pickD > 0; i++) {
        const a = cohA[i];
        if (a === cur || (AC[a] !== AC[cur] && !nearValue(p, AC[a]))) continue;
        const d = cost(a, pickD - 1);
        if (d < pickD) { pickD = d; pick = a; }
      }
      if (pick !== cur) {
        tcl[p] = AC[pick];
        out[p] = AV[pick];
        srcPos[p] = pick;
        changed++;
      }
    }
    if (!changed) break;
  }
  if (progress) progress(1);

  const rect = { x: mx0, y: my0, w: mx1 - mx0 + 1, h: my1 - my0 + 1 };
  const pixels = new Uint32Array(rect.w * rect.h);
  for (let y = my0; y <= my1; y++) {
    for (let x = mx0, i = y * W + x; x <= mx1; x++, i++) if (mask[i]) pixels[(y - my0) * rect.w + (x - mx0)] = out[i];
  }
  return { rect, pixels };
}

// ---------- helpers ----------

function checkRequest(req) {
  const W = req?.width;
  const H = req?.height;
  if (!Number.isInteger(W) || !Number.isInteger(H) || W <= 0 || H <= 0) {
    throw new Error('The fill request needs a canvas size.');
  }
  const N = W * H;
  const mask = req.mask;
  if (!mask || mask.length !== N) throw new Error(`The fill mask must have ${W}x${H} cells.`);
  const context = req.context ?? new Uint32Array(N);
  if (context.length !== N) throw new Error(`The fill context must have ${W}x${H} pixels.`);
  const sources = req.sources ?? [];
  if (!Array.isArray(sources)) throw new Error('The fill sources must be a list.');
  sources.forEach((s, i) => {
    const name = s?.label ?? `source ${i + 1}`;
    if (!Number.isInteger(s?.width) || !Number.isInteger(s?.height) || s.width <= 0 || s.height <= 0
      || !s.pixels || s.pixels.length !== s.width * s.height) {
      throw new Error(`The source "${name}" is not a whole image.`);
    }
  });
  return { W, H, mask, context, sources };
}

// Distinct colours -> small class numbers (class 0 is empty). Past MAX_CLASSES, a colour shares
// the class of the nearest one (for matching only: copies always take the source's own value).
function makeClasses() {
  const map = new Map();
  const values = [0];
  const coarse = new Map();
  let lastV = -1;
  let lastC = 0;
  const nearest = (v) => {
    const key = ((v >>> 4) & 0xf) | ((v >>> 8) & 0xf0) | ((v >>> 12) & 0xf00);
    let c = coarse.get(key);
    if (c !== undefined) return c;
    let bestD = Infinity;
    for (let i = 1; i < values.length; i++) {
      const d = colorCost(v, values[i]);
      if (d < bestD) { bestD = d; c = i; }
    }
    coarse.set(key, c);
    return c;
  };
  return {
    values,
    get size() { return values.length; },
    of(v) {
      if (!(v >>> 24)) return 0;
      if (v === lastV) return lastC;
      let c = map.get(v);
      if (c === undefined) {
        if (values.length < MAX_CLASSES) { c = values.length; values.push(v >>> 0); } else c = nearest(v);
        map.set(v, c);
      }
      lastV = v;
      lastC = c;
      return c;
    },
  };
}

// Two different colours: BASE plus a weighted RGB(A) distance.
function colorCost(a, b) {
  const dr = (a & 255) - (b & 255);
  const dg = ((a >>> 8) & 255) - ((b >>> 8) & 255);
  const db = ((a >>> 16) & 255) - ((b >>> 16) & 255);
  const da = (a >>> 24) - (b >>> 24);
  return BASE + Math.min(COLOR_MAX, 2 * dr * dr + 4 * dg * dg + 3 * db * db + 2 * da * da);
}

function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

// Deterministic noise in [0, 1) for an integer and a salt.
function hash01(x, salt) {
  let h = Math.imul(x ^ salt, 0x9e3779b1);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function abortError() {
  return typeof DOMException === 'function' ? new DOMException('The fill was cancelled.', 'AbortError')
    : Object.assign(new Error('The fill was cancelled.'), { name: 'AbortError' });
}

// Lets the event loop run (progress, cancellation) without the 4 ms clamp of nested timeouts.
function yieldToEventLoop() {
  if (typeof MessageChannel !== 'function') return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
    ch.port2.postMessage(null);
  });
}

registerEngine({
  id: 'patch',
  label: 'Patch synthesis',
  about: 'Fills the selection with pieces copied from the chosen sources, matched to what surrounds it. Every proposed pixel is one of your own, so colours, dithering and pixel clusters stay as you drew them.',
  usesPrompt: false,
  worker: true,
  params: PATCH_PARAMS,
  run: (request, hooks) => patchFill(request, hooks),
});
