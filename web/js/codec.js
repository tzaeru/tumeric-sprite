// .tqsprite JSON <-> Doc. Drawings are stored cropped as base64(zlib(RGBA bytes)).
// The browser only produces JSON for PUT bodies; Python writes the canonical file.

import { Doc, Layer, Drawing, DEFAULT_DURATION, TAG_DIRECTIONS, defaultExportSettings, layerDrawings, newProposalDrawing } from './doc.js';
import { bbox, copyRect, pasteRect } from './pixels.js';
import { project } from './project.js';
import * as specials from './specials.js';
import { clamp } from './util.js';

// ---------- bytes ----------
export function bytesToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function base64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function pipe(bytes, stream) {
  const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await res.arrayBuffer());
}

// zlib format (RFC 1950), the same as Python's zlib.compress / zlib.decompress.
export const deflate = (bytes) => pipe(bytes, new CompressionStream('deflate'));
export const inflate = (bytes) => pipe(bytes, new DecompressionStream('deflate'));

// ---------- JSON -> Doc ----------
const int = (v, d) => (Number.isInteger(v) ? v : d);

// Fully transparent pixels are stored as 0 (in place).
function transparentToZero(px) {
  for (let i = 0; i < px.length; i++) if (!(px[i] >>> 24)) px[i] = 0;
  return px;
}

// Returns a Doc; problems that do not prevent loading go to doc.loadWarnings.
export async function docFromJson(json) {
  if (!json || json.format !== 'tqsprite') throw new Error('Not a tqsprite document');
  if (json.version > 1) throw new Error(`tqsprite version ${json.version} is newer than this editor`);
  const W = int(json.width, 0);
  const H = int(json.height, 0);
  if (W < 1 || H < 1) throw new Error('Invalid canvas size');
  const doc = new Doc(W, H);
  const warnings = [];
  doc.palettePath = json.palette || project.palette;
  doc.frames = (json.frames?.length ? json.frames : [{}]).map((f) => ({ duration: Math.max(1, int(f.duration, DEFAULT_DURATION)) }));
  const n = doc.frames.length;

  doc.layers = await Promise.all((json.layers ?? []).map(async (l, li) => {
    // A cropped image -> full-canvas pixels.
    const decode = async (d, what) => {
      const pixels = new Uint32Array(W * H);
      const dw = int(d.w, 0);
      const dh = int(d.h, 0);
      if (dw > 0 && dh > 0 && d.rgba) {
        const bytes = await inflate(base64ToBytes(d.rgba));
        if (bytes.length !== dw * dh * 4) throw new Error(`Layer "${l.name}" ${what}: pixel data has the wrong size`);
        const src = transparentToZero(new Uint32Array(bytes.buffer, bytes.byteOffset, dw * dh));
        const x0 = int(d.x, 0);
        const y0 = int(d.y, 0);
        pasteRect(pixels, W, H, src, dw, dh, x0, y0);
        if (x0 < 0 || y0 < 0 || x0 + dw > W || y0 + dh > H) warnings.push(`Layer "${l.name}": ${what} was clipped to the canvas`);
      }
      return pixels;
    };
    // The proposal layer: {visible, game} in the file. Proposal pixels need one (Python adds it).
    const proposal = l.proposal && typeof l.proposal === 'object'
      ? { visible: l.proposal.visible !== false, inGame: l.proposal.game === true }
      : (l.drawings ?? []).some((d) => d?.proposal) ? { visible: true, inGame: false } : null;
    const drawings = await Promise.all((l.drawings ?? []).map(async (d, di) => {
      const drawing = new Drawing(di, await decode(d, `drawing ${di}`));
      drawing.specials = specials.fromJson(d.specials, W, H);
      if (proposal && d.proposal) drawing.proposal = newProposalDrawing({ width: W, height: H }, await decode(d.proposal, `drawing ${di} proposal`));
      return drawing;
    }));
    const cels = [];
    for (let f = 0; f < n; f++) {
      const ref = l.cels?.[f];
      if (ref == null) cels.push(null);
      else if (drawings[ref]) cels.push(drawings[ref]);
      else { cels.push(null); warnings.push(`Layer "${l.name}": frame ${f + 1} pointed at a missing drawing`); }
    }
    return new Layer({
      name: typeof l.name === 'string' ? l.name : `Layer ${li + 1}`,
      visible: l.visible ?? true,
      locked: l.locked ?? false,
      exported: l.export ?? true,
      front: l.front === true,
      reference: (l.reference ?? false) || l.light === true || l.glow === true,
      light: l.light === true,
      glow: l.glow === true,
      opacity: clamp(int(l.opacity, 255), 0, 255),
      proposal,
      cels,
      nextDrawingId: drawings.length,
    });
  }));

  doc.tags = (json.tags ?? []).map((t) => {
    const tag = {
      name: String(t.name ?? ''),
      from: clamp(int(t.from, 0), 0, n - 1),
      to: clamp(int(t.to, 0), 0, n - 1),
      direction: TAG_DIRECTIONS.includes(t.direction) ? t.direction : 'forward',
      loop: t.loop ?? true,
    };
    if (t.color) tag.color = t.color;
    return tag;
  });
  doc.exportSettings = { ...defaultExportSettings(), ...(json.export ?? {}) };
  // Color variants: the server has checked them; only well-formed entries are kept.
  doc.variants = (Array.isArray(json.variants) ? json.variants : []).filter((v) => typeof v?.name === 'string').map((v) => ({
    name: v.name,
    map: Object.fromEntries(Object.entries(v.map ?? {}).filter(([a, b]) => /^\d+$/.test(a) && Number.isInteger(b) && Number(a) !== b).map(([a, b]) => [Number(a), b])),
  }));
  doc.loadWarnings = warnings;
  return doc;
}

// ---------- Doc -> JSON ----------
// Crops drawings to their opaque bbox, keeps only drawings a cel references, numbers them in
// order of first reference (frames 0..n-1) and emits the canonical key order.
//
// snapshotDoc copies everything synchronously (structure and the cropped pixels), so the doc may
// change while encodeSnapshot compresses: a save writes exactly the state it started from.
// opts.pixelsOf(drawing) gives the pixels to write for a drawing (default drawing.pixels), e.g.
// with floating pixels pasted in, and opts.specialsOf(drawing) its special values.
//
// A layer with a proposal layer gets "proposal": {visible, game} after "opacity", and each of
// its drawings whose proposal has pixels gets "proposal" (cropped the same way) as its last key.
// Nothing else changes, so a sprite without proposals gives exactly the JSON it always did.
// "specials" (a drawing's special values, [[x, y, key, value?]]) comes before its proposal, and
// "variants" (color variants, palette index -> palette index) likewise only when there are some.
export function snapshotDoc(doc, { pixelsOf = (d) => d.pixels, specialsOf = (d) => d.specials } = {}) {
  const W = doc.width;
  const H = doc.height;
  const crop = (d) => {
    const px = pixelsOf(d);
    const r = bbox(px, W, H);
    return r ? { ...r, pixels: transparentToZero(copyRect(px, W, H, r)) } : null;
  };
  const layers = doc.layers.map((layer) => {
    const list = layerDrawings(layer);
    const order = new Map(list.map((d, i) => [d, i]));
    const out = {
      name: layer.name,
      visible: !!layer.visible,
      locked: !!layer.locked,
      export: !!layer.exported,
      front: !!layer.front,
      reference: !!layer.reference,
    };
    if (layer.light) out.light = true; // only for the Light layer, as tqsprite.py writes it
    if (layer.glow) out.glow = true; // likewise
    out.opacity = layer.opacity;
    if (layer.proposal) out.proposal = { visible: !!layer.proposal.visible, game: !!layer.proposal.inGame };
    out.cels = layer.cels.map((d) => (d ? order.get(d) : null));
    out.drawings = list.map((d) => {
      const c = crop(d);
      const p = layer.proposal && d.proposal ? crop(d.proposal) : null;
      const s = specialsOf(d);
      if (!p && !s.length) return c;
      return { ...(c ?? { x: 0, y: 0, w: 0, h: 0, pixels: null }), ...(s.length ? { specials: specials.toJson(s) } : {}), ...(p ? { proposal: p } : {}) };
    });
    return out;
  });
  const ex = { ...defaultExportSettings(), ...doc.exportSettings };
  const variants = (doc.variants ?? []).map((v) => ({
    name: v.name,
    map: Object.fromEntries(Object.entries(v.map).map(([a, b]) => [String(a), b]).sort((x, y) => Number(x[0]) - Number(y[0]))),
  }));
  return {
    format: 'tqsprite',
    version: 1,
    width: W,
    height: H,
    palette: doc.palettePath || project.palette,
    frames: doc.frames.map((f) => ({ duration: f.duration })),
    layers,
    tags: doc.tags.map((t) => {
      const tag = { name: t.name, from: t.from, to: t.to, direction: t.direction, loop: !!t.loop };
      if (t.color) tag.color = t.color;
      return tag;
    }),
    ...(variants.length ? { variants } : {}),
    export: { mode: ex.mode, name: ex.name, dir: ex.dir, scene: !!ex.scene, auto: !!ex.auto },
  };
}

// The JSON of a snapshotDoc result (compresses the pixels).
export async function encodeSnapshot(snap) {
  const encode = async (d) => {
    if (!d?.pixels) return { x: 0, y: 0, w: 0, h: 0, rgba: '' };
    const z = await deflate(new Uint8Array(d.pixels.buffer, d.pixels.byteOffset, d.pixels.byteLength));
    return { x: d.x, y: d.y, w: d.w, h: d.h, rgba: bytesToBase64(z) };
  };
  const layers = await Promise.all(snap.layers.map(async (l) => ({
    ...l,
    drawings: await Promise.all(l.drawings.map(async (d) => {
      const out = await encode(d);
      if (d?.specials) out.specials = d.specials;
      if (d?.proposal) out.proposal = await encode(d.proposal);
      return out;
    })),
  })));
  return { ...snap, layers };
}

export const docToJson = (doc, opts) => encodeSnapshot(snapshotDoc(doc, opts));
