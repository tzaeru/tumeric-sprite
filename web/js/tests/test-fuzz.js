// Model-level fuzz: seeded random timeline, layer, tag and pixel operations on a small Doc, each
// recorded the way ui/timeline-actions.js records them (one history.change per command, pixel
// edits through beginPixels / endPixels), with random undo / redo in between. After every step:
// structural invariants, and every history position always shows the same document. Every few
// steps the codec round trip (docToJson -> docFromJson) gives the same document and the same JSON.
// The UI-level fuzzer is tests/e2e/test_fuzz.py.

import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import * as D from '../doc.js';
import * as F from '../frames.js';
import { docToJson, docFromJson } from '../codec.js';
import { rgba } from '../pixels.js';

const W = 6;
const H = 5;
const COLORS = [rgba(255, 0, 0), rgba(0, 0, 255), rgba(10, 200, 30), rgba(240, 240, 0)];
const NAMES = ['idle', 'walk', 'talk', ' run ', '', 'idle2'];

// mulberry32
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function snap(doc) {
  return JSON.stringify({
    size: [doc.width, doc.height],
    frames: doc.frames.map((f) => f.duration),
    tags: doc.tags.map((t) => [t.name, t.from, t.to, t.direction, !!t.loop, t.color ?? null]),
    layers: doc.layers.map((l) => {
      const list = D.layerDrawings(l);
      const idx = new Map(list.map((d, i) => [d, i]));
      return [l.name, l.visible, l.locked, l.exported, l.reference, l.opacity, l.cels.map((d) => (d ? idx.get(d) : null)),
        list.map((d) => Array.from(d.pixels, (p) => (p >>> 24 ? p : 0)).join(','))];
    }),
  });
}

function problems(doc, ed) {
  const out = [];
  const n = doc.frames.length;
  if (!n) out.push('no frames');
  if (!doc.layers.length) out.push('no layers');
  doc.frames.forEach((f, i) => { if (!Number.isInteger(f.duration) || f.duration < 1) out.push(`frame ${i} duration ${f.duration}`); });
  const names = new Set();
  for (const t of doc.tags) {
    if (!(t.from >= 0 && t.from <= t.to && t.to < n)) out.push(`tag "${t.name}" ${t.from}..${t.to} of ${n}`);
    if (!t.name || t.name !== t.name.trim() || names.has(t.name)) out.push(`tag name ${JSON.stringify(t.name)}`);
    names.add(t.name);
  }
  const owner = new Map();
  doc.layers.forEach((l, i) => {
    if (l.cels.length !== n) out.push(`layer ${i} has ${l.cels.length} cels for ${n} frames`);
    for (const d of D.layerDrawings(l)) {
      if (owner.has(d) && owner.get(d) !== l) out.push(`drawing shared by layers ${doc.layers.indexOf(owner.get(d))} and ${i}`);
      owner.set(d, l);
      if (d.pixels.length !== doc.width * doc.height) out.push(`layer ${i}: drawing with ${d.pixels.length} pixels`);
    }
  });
  if (ed.frame < 0 || ed.frame >= n) out.push(`current frame ${ed.frame} of ${n}`);
  if (ed.layer < 0 || ed.layer >= doc.layers.length) out.push(`current layer ${ed.layer} of ${doc.layers.length}`);
  return out;
}

function fixture() {
  const doc = D.createDoc(W, H, { frames: 4, layers: 3 });
  const [a, b] = doc.layers;
  const da = D.newDrawing(doc, a);
  da.pixels.fill(COLORS[0], 0, W);
  const db = D.newDrawing(doc, a);
  db.pixels[W + 2] = COLORS[1];
  a.cels = [da, da, db, null];
  const dc = D.newDrawing(doc, b);
  dc.pixels[2 * W + 3] = COLORS[2];
  b.cels = [dc, null, dc, dc];
  doc.tags = [{ name: 'idle', from: 0, to: 1, direction: 'forward', loop: true, color: '#e0a458' },
    { name: 'walk', from: 1, to: 3, direction: 'pingpong', loop: false, color: '#6ca0dc' }];
  return doc;
}

// One random step. Returns a description; records history like the timeline commands do.
function step(ed, r) {
  const doc = ed.doc;
  const h = ed.history;
  const pick = (n) => Math.min(n - 1, Math.floor(r() * n));
  const n = doc.frames.length;
  const li = pick(doc.layers.length);
  const layer = doc.layers[li];
  const f = pick(n);
  const g = pick(n);
  const [lo, hi] = [Math.min(f, g), Math.max(f, g)];
  const change = (label, fn) => { h.change(label, () => (fn() === false ? false : undefined)); return label; };
  switch (pick(22)) {
    case 0: case 1: case 2: {
      let d = layer.cels[f];
      if (!d) h.change('New drawing', () => { d = F.newBlankDrawing(doc, layer, f); });
      h.beginPixels(d);
      for (let k = pick(4) + 1; k > 0; k--) d.pixels[pick(W * H)] = r() < 0.2 ? 0 : COLORS[pick(COLORS.length)];
      h.endPixels('Paint');
      return `paint layer ${li} frame ${f}`;
    }
    case 3: return change('New frame', () => { F.addFrameAfter(doc, f, ['hold', 'copy', 'empty'][pick(3)]); });
    case 4: return change('Delete frames', () => F.deleteFrameRange(doc, lo, hi));
    case 5: return change('Move frames', () => F.moveFrameRange(doc, lo, hi, r() < 0.5 ? -1 : 1));
    case 6: return change('Durations', () => F.setDurations(doc, lo, hi, [1, 50, 100, 70000][pick(4)]));
    case 7: return change('Toggle cels', () => !!F.toggleCels(layer, lo, hi));
    case 8: {
      const list = D.layerDrawings(layer);
      const d = r() < 0.3 || !list.length ? null : list[pick(list.length)];
      return change('Set cels', () => F.setCels(layer, lo, hi, d));
    }
    case 9: return change('New blank drawing', () => { F.newBlankDrawing(doc, layer, f); });
    case 10: return change('Make unique', () => !!F.makeUnique(doc, layer, f));
    case 11: return change('Same as previous', () => F.sameAsPrevious(layer, f));
    case 12: return change('New layer', () => { F.newLayer(doc, li + 1); });
    case 13: return change('Duplicate layer', () => !!F.duplicateLayer(doc, li));
    case 14: return change('Delete layer', () => !!F.deleteLayer(doc, li));
    case 15: return change('Move layer', () => F.reorderLayer(doc, li, pick(doc.layers.length)));
    case 16: return change('Merge down', () => !F.mergeDownProblem(doc, li) && !!F.mergeDown(doc, li));
    case 17: {
      const prop = ['visible', 'locked', 'exported', 'reference'][pick(4)];
      return change(`Toggle ${prop}`, () => { layer[prop] = !layer[prop]; });
    }
    case 18: {
      const name = NAMES[pick(NAMES.length)].trim();
      return change('New tag', () => (F.tagNameProblem(doc, name) ? false : !!F.addTag(doc, lo, hi, { name })));
    }
    case 19: {
      const t = doc.tags[pick(doc.tags.length)];
      if (!t) return 'no tag';
      if (r() < 0.4) return change('Delete tag', () => F.removeTag(doc, t));
      return change('Edit tag', () => { Object.assign(t, r() < 0.5 ? { from: lo, to: hi } : { direction: 'reverse', loop: !t.loop }); });
    }
    case 20: return h.undo() ? 'undo' : 'nothing to undo';
    default: return h.redo() ? 'redo' : 'nothing to redo';
  }
}

async function codecProblems(doc) {
  const j1 = await docToJson(doc);
  const d2 = await docFromJson(j1);
  const out = [];
  if (snap(d2) !== snap(doc)) out.push('docFromJson(docToJson(doc)) is a different document');
  const j2 = await docToJson(d2);
  if (JSON.stringify(j2) !== JSON.stringify(j1)) out.push('docToJson of the reloaded doc differs');
  j1.layers.forEach((l, i) => {
    const order = [];
    for (const c of l.cels) if (c != null && !order.includes(c)) order.push(c);
    if (order.some((c, k) => c !== k) || order.length !== l.drawings.length) out.push(`layer ${i}: drawings not numbered by first use (${JSON.stringify(l.cels)}, ${l.drawings.length} drawings)`);
    if (l.drawings.some((d) => d.x < 0 || d.y < 0 || d.x + d.w > j1.width || d.y + d.h > j1.height)) out.push(`layer ${i}: drawing outside the canvas`);
  });
  return out;
}

async function fuzzSeed(seed, steps) {
  const r = random(seed);
  const ed = createEditor();
  ed.setDoc(fixture());
  const seen = new Map([[ed.history.position, snap(ed.doc)]]);
  const log = [];
  for (let i = 0; i < steps; i++) {
    const p0 = ed.history.position;
    const desc = step(ed, r);
    log.push(desc);
    const h = ed.history;
    const p = h.position;
    const s = snap(ed.doc);
    const bad = problems(ed.doc, ed);
    if (desc === 'undo' || desc === 'redo') {
      if (!seen.has(p)) seen.set(p, s); // skipped over when one step recorded two entries
      else if (seen.get(p) !== s) bad.push(`position ${p} shows another document after ${desc}`);
    } else if (p !== p0) {
      for (const k of [...seen.keys()]) if (k > p0) seen.delete(k);
      seen.set(p, s);
    } else if (seen.has(p) && seen.get(p) !== s) {
      bad.push('the doc changed without a history entry');
    }
    if (!bad.length && i % 25 === 24) bad.push(...await codecProblems(ed.doc));
    if (bad.length) return `seed ${seed} step ${i}: ${bad.join('; ')}\n  ${log.slice(-8).join(' | ')}`;
  }
  while (ed.history.undo());
  if (snap(ed.doc) !== seen.get(ed.history.position)) return `seed ${seed}: undo all does not reach the first document`;
  return null;
}

describe('fuzz: model (frames, layers, tags, pixels, history, codec)', () => {
  it('40 seeded runs of 200 random steps keep every invariant', async () => {
    const failures = [];
    for (let seed = 1; seed <= 40 && failures.length < 3; seed++) {
      const f = await fuzzSeed(seed, 200);
      if (f) failures.push(f);
    }
    assert.ok(!failures.length, failures.join('\n'));
  });
});
