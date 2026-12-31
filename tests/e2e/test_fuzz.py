"""Property-based fuzzer: seeded random operation sequences against the real editor in Firefox.

Operations go through the entry points the UI uses: shortcuts.run(id) or synthetic key events
through the shortcut dispatcher; timeline commands (ui/timeline-actions.js) and pointer / mouse
gestures on the timeline's own elements (drag to hold a drawing, drag frame numbers and layers,
double-click, rename, the layer buttons, the opacity slider); proposal layers (add and delete,
clicks on the proposal row so strokes paint the proposal, merge, clear, its eye and In game, the
Proposals toggle, the Propose fill hook writeProposal); tool strokes as pointer events on the
canvas (synthetic, a share as real W3C pointer actions; Esc or other shortcuts mid-stroke); the
Canvas size dialog; file-flow save / open, recovery posts and a closed tab restored from its
recovery copy, all against the real server; and the "Save .aseprite copy" round trip.
Docs: 'small' (24x16, 3 layers incl. a reference layer, 4 frames, 2 tags), 'room' (96x54, locked,
hidden, non-exported and reference layers, export mode layers) and 'screen1' (the real room,
imported from sprites/screen1.aseprite; slow, soak only). After every operation:

  1. invariants: cels per layer == frames; current frame, layer and frame range in range; tags in
     range with unique trimmed names; integer durations 1..60000; selection mask and floating
     buffers sized right and floating pixels on the cel (and side) that shows their drawing;
     drawings and proposals W*H; normal layers and their proposals hold only 0 or opaque palette
     colors; the proposal side only on a layer with a proposal layer; no stroke, group, preview
     or dialog left;
  2. history: a history position always shows the same document and selection (undo / redo /
     Esc land on what was first seen there), undo / redo move exactly one entry and record
     nothing, undo-all / redo-all walks, Esc mid-stroke changes nothing, undoing a pixel edit
     shows its drawing;
  3. save: GET /api/open equals docToJson of the editor (pixels compared decoded), saving the
     reopened doc again leaves the file byte-identical, reopening in the editor gives the same
     doc; the recovery copy holds what a save would write; a restored tab equals the closed one;
     the .aseprite copy imports back to the same layers, frames, tags and pixels;
  4. dirty flag (and the title dot): clean right after save; dirty whenever the doc differs from
     the saved file; clean again when back at the saved state; selection-only changes stay clean;
  5. no console errors; 6. the view's composite buffers equal a fresh composite (no stale view).

Runs (one test, both docs, about a minute):
    python3 tests/run_browser_tests.py --e2e -k fuzz
    TUMERIC_SPRITE_FUZZ_LONG=1 (120 x 400 small + 30 x 300 room), TUMERIC_SPRITE_FUZZ_SEEDS=N, TUMERIC_SPRITE_FUZZ_STEPS=N,
    TUMERIC_SPRITE_FUZZ_SEED=N (one seed), TUMERIC_SPRITE_FUZZ_MINIMIZE=1
Soak, single seeds and minimising, standalone:
    python3 tests/e2e/test_fuzz.py --seeds 200 --steps 400 [--doc small|room|screen1]
    python3 tests/e2e/test_fuzz.py --seed 17 --steps 300 --minimize
A failing run is saved as JSON (TUMERIC_SPRITE_FUZZ_OUT, default <tmp>/tumeric-sprite-fuzz-failures/) for
    python3 tests/e2e/test_fuzz.py --replay FILE [--minimize]
Minimising is delta debugging over the op list: ops pick layers, frames and points as fractions
resolved when they run, so every subsequence is still a valid run.
"""
import argparse
import base64
import json
import os
import random
import sys
import tempfile
import time
import zlib

TESTS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

READY = ('!!(window.__editor && window.__editor.doc && window.__editor.palette && window.__editor.view'
         ' && window.__editor.view.comp && window.__editor.palette.size > 200'
         ' && document.querySelector("#palette-panel .sw"))')

# ------------------------------------------------------------------------------------------------
# The in-page engine. Loaded as a module script, so its imports share the app's module instances.

ENGINE_JS = r"""
import { editor as ed } from './js/editor.js';
import * as shortcuts from './js/shortcuts.js';
import * as A from './js/ui/timeline-actions.js';
import * as fileFlow from './js/ui/file-flow.js';
import * as api from './js/api.js';
import { layerDrawings, compositeFrame, letterFor, sideDrawing, findDrawing, hasPixels } from './js/doc.js';
import * as P from './js/proposal.js';
import { docToJson, docFromJson, base64ToBytes, inflate } from './js/codec.js';
import { strokeActive } from './js/tools/index.js';
import { pasteRect } from './js/pixels.js';
import { applyOpacity } from './js/edit-ops.js';
import { put as putSpecial } from './js/ui/specials.js';
import { specialsWithFloating } from './js/selection.js';
import { ordered, equal } from './js/specials.js';
import { layerProblem } from './js/tools/index.js';

const ANCHORS = ['nw', 'n', 'ne', 'w', 'c', 'e', 'sw', 's', 'se'];
const TOOL_KEYS = { pencil: 'B', eraser: 'E', line: 'L', rect: 'U', ellipse: 'Shift+U', fill: 'G', eyedropper: 'I',
  shade: 'D', opacity: 'A', select: 'M', lasso: 'Q', wand: 'W', move: 'V' };
const ACTION_KEYS = {
  'edit.undo': 'Ctrl+Z', 'edit.redo': 'Ctrl+Shift+Z', 'edit.copy': 'Ctrl+C', 'edit.cut': 'Ctrl+X',
  'edit.paste': 'Ctrl+V', 'edit.clear': 'Delete', 'edit.flip-h': 'Shift+H', 'edit.flip-v': 'Shift+V',
  'edit.rotate': 'Ctrl+R', 'select.all': 'Ctrl+A', 'select.none': 'Ctrl+D', 'select.invert': 'Ctrl+I',
  cancel: 'Escape', 'cel.toggle': 'T', 'cel.unique': 'Shift+T', 'frame.new': 'N', 'frame.duplicate': 'Shift+N',
  'layer.new': 'Shift+L', 'frame.prev': ',', 'frame.next': '.',
};
// Operations allowed to copy off-palette pixels that a normal layer already holds (a file can
// come with them, see resetTracking).
const MAY_TAINT = new Set(['layer:duplicate', 'layer:merge', 'cel:unique', 'action:cel.unique',
  'frame:copy', 'action:frame.duplicate', 'undo', 'redo', 'walk', 'proposal:merge']);

// ---------- console errors ----------
const errors = [];
const fmt = (a) => {
  if (a instanceof Error) return `${a.message} ${(a.stack || '').split('\n').slice(0, 3).join(' < ')}`;
  if (typeof a === 'string') return a;
  try { return JSON.stringify(a); } catch { return String(a); }
};
const origError = console.error.bind(console);
console.error = (...args) => { errors.push(args.map(fmt).join(' ')); origError(...args); };
window.addEventListener('error', (e) => errors.push(`uncaught ${e.message} (${e.filename}:${e.lineno})`));
window.addEventListener('unhandledrejection', (e) => errors.push(`unhandled rejection ${fmt(e.reason)}`));

let statusCount = 0;
let lastStatus = null;
ed.on('status', (s) => { statusCount++; lastStatus = s; });

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(cond, ms = 3000) {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) return false;
    await tick();
  }
  return true;
}

// ---------- snapshots ----------
function hashPixels(px) {
  let a = 0x811c9dc5;
  let b = 0x2545f491;
  let n = 0;
  for (let i = 0; i < px.length; i++) {
    let p = px[i];
    if (px instanceof Uint32Array && !(p >>> 24)) p = 0;
    if (!p) continue;
    n++;
    a = Math.imul(a ^ p, 16777619) ^ i;
    b = Math.imul(b ^ (i * 31 + p), 0x9e3779b1) + n;
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}:${n}`;
}

const exportJson = (doc) => {
  const e = doc.exportSettings ?? {};
  return [e.mode, e.name, e.dir, !!e.scene, !!e.auto];
};

function snapDoc(doc) {
  return JSON.stringify({
    w: doc.width, h: doc.height, palette: doc.palettePath, frames: doc.frames.map((f) => f.duration),
    layers: doc.layers.map((l) => {
      const list = layerDrawings(l);
      const idx = new Map(list.map((d, i) => [d, i]));
      return {
        name: l.name, visible: !!l.visible, locked: !!l.locked, export: !!l.exported, reference: !!l.reference,
        opacity: l.opacity, cels: l.cels.map((d) => (d ? idx.get(d) : null)), drawings: list.map((d) => hashPixels(d.pixels)),
        specials: list.map((d) => d.specials.map((e) => e.join(' '))),
        // The proposal layer and its pixels (an empty proposal is the same as none: it is not saved).
        proposal: l.proposal ? [!!l.proposal.visible, !!l.proposal.inGame] : null,
        proposals: l.proposal ? list.map((d) => (hasPixels(d.proposal) ? hashPixels(d.proposal.pixels) : null)) : [],
      };
    }),
    tags: doc.tags.map((t) => [t.name, t.from, t.to, t.direction, !!t.loop, t.color || null]),
    export: exportJson(doc),
  });
}

// What an .aseprite file keeps of a doc.
function asepriteView(doc) {
  return {
    size: [doc.width, doc.height],
    durations: doc.frames.map((f) => f.duration),
    tags: doc.tags.map((t) => [t.name, t.from, t.to, t.direction, !!t.loop, (t.color || '#000000').toLowerCase()]),
    // A proposal layer is a layer of its own, "<name> (proposal)", right above its layer.
    layers: doc.layers.flatMap((l) => {
      const row = [l.name, !!l.visible, !!l.locked, !!l.reference, l.reference ? l.opacity : 255];
      return l.proposal ? [row, [`${l.name} (proposal)`, !!l.visible && !!l.proposal.visible, ...row.slice(2)]] : [row];
    }),
    // Normal layers with off-palette pixels (a former reference layer) get snapped on import.
    cels: doc.layers.flatMap((l) => {
      const cel = (d) => (d && hasPixels(d) ? (!l.reference && T.tainted.has(d) ? 'off-palette' : hashPixels(d.pixels)) : null);
      const row = l.cels.map(cel);
      return l.proposal ? [row, l.cels.map((d) => cel(d?.proposal ?? null))] : [row];
    }),
  };
}

// snapDoc of the doc as saving would write it: floating pixels dropped into their drawing.
function snapCommitted() {
  const doc = ed.doc;
  const fl = ed.selection?.floating;
  if (!fl?.drawing) return snapDoc(doc);
  const px = fl.drawing.pixels.slice();
  pasteRect(px, doc.width, doc.height, fl.pixels, fl.w, fl.h, fl.x, fl.y, { mask: fl.mask });
  // One stand-in per drawing (linked cels stay linked): the floating pixels dropped into it, or
  // into its proposal.
  const swap = new Map();
  for (const l of doc.layers) {
    for (const d of layerDrawings(l)) {
      if (d === fl.drawing) swap.set(d, { ...d, pixels: px, specials: specialsWithFloating(d) });
      else if (d.proposal === fl.drawing) swap.set(d, { ...d, proposal: { pixels: px } });
    }
  }
  return snapDoc({
    ...doc, exportSettings: doc.exportSettings, palettePath: doc.palettePath, width: doc.width, height: doc.height,
    frames: doc.frames, tags: doc.tags,
    layers: doc.layers.map((l) => ({ ...l, cels: l.cels.map((d) => swap.get(d) ?? d) })),
  });
}

function selSnap() {
  const s = ed.selection;
  if (!s) return 'none';
  const parts = [];
  if (s.mask) parts.push(`mask ${s.bounds ? `${s.bounds.w}x${s.bounds.h}@${s.bounds.x},${s.bounds.y}` : '?'} ${hashPixels(s.mask)}`);
  const f = s.floating;
  if (f) parts.push(`floating ${f.w}x${f.h}@${f.x},${f.y} ${hashPixels(f.pixels)} mask ${f.mask ? hashPixels(f.mask) : '-'} layer ${ed.doc.layers.indexOf(f.layer)} ${f.side ?? 'drawing'}${f.specials?.length ? ` specials ${JSON.stringify(f.specials)}` : ''}`);
  return parts.join(' + ') || 'empty';
}

// Readable differences between two snapDoc strings.
function diffSnap(a, b) {
  if (a === b) return 'no difference';
  const x = JSON.parse(a);
  const y = JSON.parse(b);
  const out = [];
  const cmp = (what, u, v) => { if (JSON.stringify(u) !== JSON.stringify(v)) out.push(`${what}: ${JSON.stringify(u)} -> ${JSON.stringify(v)}`); };
  cmp('size', [x.w, x.h], [y.w, y.h]);
  cmp('durations', x.frames, y.frames);
  cmp('tags', x.tags, y.tags);
  cmp('export', x.export, y.export);
  cmp('layer names', x.layers.map((l) => l.name), y.layers.map((l) => l.name));
  const n = Math.min(x.layers.length, y.layers.length);
  for (let i = 0; i < n; i++) {
    const [p, q] = [x.layers[i], y.layers[i]];
    for (const k of ['visible', 'locked', 'export', 'reference', 'opacity', 'cels', 'specials', 'proposal', 'proposals']) cmp(`layer ${i} "${q.name}" ${k}`, p[k], q[k]);
    if (JSON.stringify(p.drawings) !== JSON.stringify(q.drawings)) {
      const changed = q.drawings.map((d, j) => (d !== p.drawings[j] ? letterFor(j) : null)).filter(Boolean);
      out.push(`layer ${i} "${q.name}" pixels of drawing(s) ${changed.join(',') || '(count)'} (${p.drawings.length} -> ${q.drawings.length} drawings)`);
    }
  }
  return out.slice(0, 6).join('; ') || 'differs';
}

// ---------- tracking ----------
const T = {
  asepriteCount: 0,
  stats: {}, // history labels recorded by forward ops (to see what a run exercised)
  snaps: new Map(), // history position -> snapDoc first seen there (on the current branch)
  sels: new Map(), // history position -> selSnap
  savedSnap: null,
  origin: null, // {pos, snap} where this document's history starts
  tainted: new WeakSet(),
  before: null,
  descs: [],
};

function resetTracking() {
  const p = ed.history.position;
  const s = snapDoc(ed.doc);
  T.snaps = new Map([[p, s]]);
  T.sels = new Map([[p, selSnap()]]);
  T.savedSnap = ed.history.dirty ? null : s;
  T.savedStack = ed.history.dirty ? null : ed.history.undoStack.slice();
  T.origin = { pos: p, snap: s };
  // Off-palette pixels already in the file (e.g. a reference layer turned into a normal one
  // before saving) are allowed; new ones are not.
  for (const l of ed.doc.layers) {
    for (const d of layerDrawings(l)) {
      if (!l.reference && badPixel(d.pixels, ed.doc.width, ed.palette)) T.tainted.add(d);
      if (!l.reference && l.proposal && d.proposal && badPixel(d.proposal.pixels, ed.doc.width, ed.palette)) T.tainted.add(d.proposal);
    }
  }
}

function stubCapture(on) {
  const cv = ed.view.canvas;
  if (on) {
    cv.setPointerCapture = () => {};
    cv.releasePointerCapture = () => {};
  } else {
    delete cv.setPointerCapture;
    delete cv.releasePointerCapture;
  }
}

// ---------- checks ----------
const isInt = Number.isInteger;

function badPixel(px, W, palette) {
  for (let i = 0; i < px.length; i++) {
    const p = px[i];
    const a = p >>> 24;
    if (a === 0 ? p !== 0 : palette.indexOf(p) < 0) {
      return `(${i % W},${Math.floor(i / W)}) = 0x${p.toString(16).padStart(8, '0')}`;
    }
  }
  return null;
}

function invariants(kindKey) {
  const out = [];
  const doc = ed.doc;
  const W = doc.width;
  const H = doc.height;
  const n = doc.frames.length;
  if (!(isInt(W) && W > 0 && isInt(H) && H > 0)) out.push(`canvas size ${W}x${H}`);
  if (n < 1) out.push('no frames');
  doc.frames.forEach((f, i) => {
    if (!isInt(f.duration) || f.duration < 1 || f.duration > 60000) out.push(`frame ${i + 1} duration ${f.duration}`);
  });
  if (!doc.layers.length) out.push('no layers');
  const names = new Set();
  doc.tags.forEach((t, i) => {
    if (!(isInt(t.from) && isInt(t.to) && t.from >= 0 && t.from <= t.to && t.to < n)) out.push(`tag "${t.name}" range ${t.from}..${t.to} with ${n} frames`);
    if (typeof t.name !== 'string' || !t.name.trim() || t.name !== t.name.trim()) out.push(`tag ${i} name ${JSON.stringify(t.name)}`);
    if (names.has(t.name)) out.push(`two tags named "${t.name}"`);
    names.add(t.name);
    if (!['forward', 'reverse', 'pingpong'].includes(t.direction)) out.push(`tag "${t.name}" direction ${t.direction}`);
    if (typeof t.loop !== 'boolean') out.push(`tag "${t.name}" loop ${t.loop}`);
  });
  if (!(isInt(ed.frame) && ed.frame >= 0 && ed.frame < n)) out.push(`current frame ${ed.frame} with ${n} frames`);
  if (!(isInt(ed.layer) && ed.layer >= 0 && ed.layer < doc.layers.length)) out.push(`current layer ${ed.layer} with ${doc.layers.length} layers`);
  const fs = ed.frameSel;
  if (!(isInt(fs.from) && isInt(fs.to) && fs.from >= 0 && fs.from <= fs.to && fs.to < n)) out.push(`frame selection ${fs.from}..${fs.to} with ${n} frames`);
  const owner = new Map();
  const mayTaint = MAY_TAINT.has(kindKey);
  doc.layers.forEach((l, li) => {
    if (!Array.isArray(l.cels) || l.cels.length !== n) out.push(`layer ${li} "${l.name}" has ${l.cels?.length} cels for ${n} frames`);
    if (l.cels.some((c) => c === undefined)) out.push(`layer ${li} "${l.name}" has undefined cels`);
    if (typeof l.name !== 'string' || !l.name.trim()) out.push(`layer ${li} name ${JSON.stringify(l.name)}`);
    if (!(isInt(l.opacity) && l.opacity >= 0 && l.opacity <= 255)) out.push(`layer ${li} "${l.name}" opacity ${l.opacity}`);
    layerDrawings(l).forEach((dr, di) => {
      if (owner.has(dr) && owner.get(dr) !== l) out.push(`drawing shared by layers "${owner.get(dr).name}" and "${l.name}"`);
      owner.set(dr, l);
      if (!equal(dr.specials, ordered(dr.specials)) || dr.specials.some(([x, y]) => x < 0 || y < 0 || x >= W || y >= H)) {
        out.push(`layer ${li} "${l.name}" drawing ${letterFor(di)}: special values out of order or off the canvas: ${JSON.stringify(dr.specials)}`);
      }
      if (dr.proposal?.specials?.length) out.push(`layer ${li} "${l.name}" drawing ${letterFor(di)}: its proposal has special values`);
      const items = [[dr, `drawing ${letterFor(di)}`]];
      if (l.proposal && dr.proposal) {
        if (owner.has(dr.proposal)) out.push(`the proposal of layer ${li} "${l.name}" drawing ${letterFor(di)} is shared`);
        owner.set(dr.proposal, l);
        items.push([dr.proposal, `drawing ${letterFor(di)} proposal`]);
      }
      for (const [d, what] of items) {
        if (!(d.pixels instanceof Uint32Array) || d.pixels.length !== W * H) {
          out.push(`layer ${li} "${l.name}" ${what} has ${d.pixels?.length} pixels for ${W}x${H}`);
          continue;
        }
        if (l.reference) continue; // any RGBA
        if (T.tainted.has(d)) continue;
        const bad = badPixel(d.pixels, W, ed.palette);
        if (!bad) continue;
        if (mayTaint) T.tainted.add(d);
        else out.push(`layer ${li} "${l.name}" ${what}: pixel ${bad} is not a palette color or 0`);
      }
    });
  });
  const s = ed.selection;
  if (s) {
    if (!s.mask && !s.floating) out.push('selection object with neither mask nor floating pixels');
    if (s.mask && s.mask.length !== W * H) out.push(`selection mask has ${s.mask.length} cells for ${W}x${H}`);
    if (s.mask && !s.bounds) out.push('selection mask without bounds');
    const f = s.floating;
    if (f) {
      if (f.pixels.length !== f.w * f.h) out.push(`floating pixels ${f.pixels.length} for ${f.w}x${f.h}`);
      if (f.mask && f.mask.length !== f.w * f.h) out.push(`floating mask ${f.mask.length} for ${f.w}x${f.h}`);
      if (!doc.layers.includes(f.layer)) out.push('floating pixels belong to a layer that is not in the doc');
      else if (f.layer !== ed.currentLayer() || ed.side !== (f.side ?? 'drawing') || sideDrawing(f.layer, ed.frame, f.side ?? 'drawing') !== f.drawing) {
        out.push(`floating pixels of layer ${doc.layers.indexOf(f.layer)} / drawing in frames [${f.layer.cels.map((c, i) => (c === f.drawing ? i : -1)).filter((i) => i >= 0)}] shown on layer ${ed.layer} frame ${ed.frame}`);
      }
    }
  }
  if (ed.side !== 'drawing' && ed.side !== 'proposal') out.push(`side ${JSON.stringify(ed.side)}`);
  if (ed.side === 'proposal' && !ed.currentLayer()?.proposal) out.push(`on the proposal side of layer ${ed.layer}, which has no proposal layer`);
  if (strokeActive()) out.push('a stroke is still active');
  if (ed.history.pending) out.push('history has pending pixels');
  if (ed.history.groups.length) out.push(`history has ${ed.history.groups.length} open group(s)`);
  if (ed.playing) out.push('still playing');
  const dlg = document.querySelector('#dialog-root > *');
  if (dlg) out.push(`a dialog is open: ${dlg.querySelector('h2')?.textContent}`);
  if (ed.view.previewRect) out.push('tool preview left on the canvas');
  return out;
}

function viewProblems() {
  const v = ed.view;
  const doc = ed.doc;
  if (!v.comp) return ['view has no buffers'];
  if (v.width !== doc.width || v.height !== doc.height) return [`[view] buffers are ${v.width}x${v.height} for a ${doc.width}x${doc.height} doc`];
  v.recomposite();
  const r = { x: 0, y: 0, w: doc.width, h: doc.height };
  const proposals = P.viewProposals(ed);
  const below = compositeFrame(doc, ed.frame, { filter: (l, i) => i < ed.layer && l.visible, proposals });
  const comp = compositeFrame(doc, ed.frame, { filter: (l, i) => i >= ed.layer && l.visible, proposals, ...v.replacing(r) });
  const out = [];
  for (const [name, want, got] of [['below', below, v.below.data], ['current+above', comp, v.comp.data]]) {
    for (let i = 0; i < want.length; i++) {
      if (want[i] !== got[i]) {
        out.push(`[view] stale ${name} buffer at (${i % doc.width},${Math.floor(i / doc.width)}): shows 0x${got[i].toString(16)} instead of 0x${want[i].toString(16)} (frame ${ed.frame}, layer ${ed.layer})`);
        break;
      }
    }
  }
  return out;
}

// A history position must always show the same document (and selection). Positions not seen
// yet (several entries pushed by one op, or amended) are learned on their first visit.
function expectAt(p, s, sl) {
  const out = [];
  const want = T.snaps.get(p);
  if (want === undefined) T.snaps.set(p, s);
  else if (want !== s) out.push(`[history] position ${p} shows a different document than before: ${diffSnap(want, s)}`);
  const wsel = T.sels.get(p);
  if (wsel === undefined) T.sels.set(p, sl);
  else if (wsel !== sl) out.push(`[selection] position ${p} has selection "${sl}", was "${wsel}"`);
  return out;
}

function dirtyProblems(s) {
  const out = [];
  const h = ed.history;
  if (T.savedSnap != null && T.savedStack && s === T.savedSnap && h.dirty
      && h.undoStack.length === T.savedStack.length && h.undoStack.every((e, i) => e === T.savedStack[i])) {
    out.push('[dirty] back at the saved state (same history entries, same doc) but marked dirty');
  }
  if (T.savedSnap != null) {
    if (h.position === h.savedPos && s !== T.savedSnap) out.push(`[dirty] history is back at the saved position ${h.savedPos} but the doc differs from the saved file: ${diffSnap(T.savedSnap, s)}`);
    if (s !== T.savedSnap && !h.dirty) out.push(`[dirty] doc differs from the saved file but is not marked dirty: ${diffSnap(T.savedSnap, s)}`);
  }
  const dot = document.title.startsWith('●');
  if (dot !== h.dirty) out.push(`[dirty] title dot ${dot} but history.dirty ${h.dirty}`);
  return out;
}

const HIST_OPS = new Set(['undo', 'redo', 'walk']);

function beginStep() {
  const h = ed.history;
  errors.length = 0;
  return { pos: h.position, redo: h.redoStack.length, dirty: h.dirty, snap: snapDoc(ed.doc), sel: selSnap(), fl: ed.selection?.floating ?? null, at: `L${ed.layer}/F${ed.frame}` };
}

function finishStep(o, before, extra = []) {
  const problems = [...extra];
  const h = ed.history;
  const s = snapDoc(ed.doc);
  const sl = selSnap();
  const p = h.position;
  const redo = h.redoStack.length;
  problems.push(...invariants(kindKey(o)));
  // Pressing with a paint or select tool drops floating pixels first; Esc only undoes the stroke.
  if (o.cancel && !floatingPart(before.sel)) {
    if (s !== before.snap) problems.push(`[cancel] Esc in the middle of the stroke left the doc changed: ${diffSnap(before.snap, s)}`);
    if (p !== before.pos) problems.push(`[cancel] Esc in the middle of the stroke moved history ${before.pos} -> ${p}`);
  }
  if (!HIST_OPS.has(o.op)) {
    if (p < before.pos && redo === before.redo) {
      // Esc on a fresh paste / move: the entry is undone and forgotten (no redo).
      problems.push(...expectAt(p, s, sl));
      for (const k of [...T.snaps.keys()]) if (k > p) { T.snaps.delete(k); T.sels.delete(k); }
    } else if (p === before.pos && redo === before.redo) {
      if (s !== before.snap && redo > 0) problems.push(`[history] doc changed but nothing was recorded (redo entries pending): ${diffSnap(before.snap, s)}`);
      if (s !== before.snap || sl !== before.sel) {
        T.snaps.set(p, s); // the newest entry was updated in place (floating selection session)
        T.sels.set(p, sl);
      }
    } else if (redo === 0) {
      const pushed = p > before.pos ? h.undoStack.slice(-(p - before.pos)) : [];
      if (!before.dirty && h.dirty && s === before.snap && pushed.length && pushed.every((e) => e.content === false)) {
        problems.push(`[dirty] selection-only entries (${pushed.map((e) => e.label).join(', ')}) made a saved doc dirty`);
      }
      for (const e of pushed) {
        const k = e.label.replace(/\d+×\d+/, 'W×H');
        T.stats[k] = (T.stats[k] ?? 0) + 1;
      }
      // Dropping floating pixels folds the drop into their (newest) session entry, so the
      // position the op started from may have been amended too: learn it again on the next visit.
      const from = before.fl && ed.selection?.floating !== before.fl ? before.pos - 1 : before.pos;
      for (const k of [...T.snaps.keys()]) if (k > Math.min(from, p)) { T.snaps.delete(k); T.sels.delete(k); }
      T.snaps.set(p, s);
      T.sels.set(p, sl);
    } else {
      problems.push(...expectAt(p, s, sl));
    }
  }
  problems.push(...dirtyProblems(s));
  problems.push(...viewProblems());
  if (errors.length) problems.push(`[console] ${errors.splice(0).join(' | ')}`);
  return problems;
}

const floatingPart = (sel) => sel.split(' + ').find((x) => x.startsWith('floating')) ?? '';

function kindKey(o) {
  if (o.op === 'play') return kindKey(o.inner);
  if (o.op === 'layer' || o.op === 'cel' || o.op === 'tag' || o.op === 'proposal') return `${o.op}:${o.kind}`;
  if (o.op === 'tl') return o.kind === 'button' && o.act === 'guide' ? 'layer:prop' : `tl:${o.kind}`;
  if (o.op === 'frame') return `frame:${o.kind === 'new' ? o.mode : o.kind}`;
  if (o.op === 'action') return `action:${o.id}`;
  return o.op;
}

// ---------- input ----------
function pressKey(combo) {
  const parts = combo.split('+');
  let k = parts.pop();
  if (k === '' && parts.length) k = '+';
  const mods = new Set(parts);
  let key = k;
  let code = '';
  if (/^[A-Za-z]$/.test(k)) {
    key = mods.has('Shift') ? k.toUpperCase() : k.toLowerCase();
    code = `Key${k.toUpperCase()}`;
  }
  const init = { key, code, ctrlKey: mods.has('Ctrl'), shiftKey: mods.has('Shift'), altKey: mods.has('Alt'), bubbles: true, cancelable: true };
  document.body.dispatchEvent(new KeyboardEvent('keydown', init));
  document.body.dispatchEvent(new KeyboardEvent('keyup', init));
}

const R = (r, n) => Math.max(0, Math.min(n - 1, Math.floor(r * n)));
const color = (i) => (i < 0 ? 0 : ed.palette.colors[i % ed.palette.size]);
const toPt = ([fx, fy]) => [Math.floor(fx * ed.doc.width), Math.floor(fy * ed.doc.height)];

// Each tool has its own options, so the tool is picked first ('lasso' = Q: the Select tool with
// the Freehand shape; M picks it with Rectangle).
function prepStroke(o) {
  if (o.color != null) ed.setColor('primary', color(o.color));
  if (o.color2 != null) ed.setColor('secondary', color(o.color2));
  if (o.alpha != null) ed.setPaintAlpha(o.alpha);
  if (o.via === 'key') pressKey(TOOL_KEYS[o.tool]);
  else shortcuts.run(`tool.${o.tool}`);
  for (const [k, v] of Object.entries(o.opts ?? {})) if (ed.toolOpts[k] !== v) ed.setToolOpt(k, v);
  return o.pts.map(toPt);
}

const DEFAULT_OPTS = { size: 1, shape: 'square', pixelPerfect: false, filled: false, contiguous: true, sampleMerged: false,
  mirror: false, dither: false, selMode: 'replace', selShape: 'rect', wandContiguous: true, pickLayer: false };

function strokeDesc(o, pts) {
  const opts = Object.entries(o.opts ?? {}).filter(([k, v]) => DEFAULT_OPTS[k] !== v)
    .map(([k, v]) => (v === true ? k : v === false ? `no ${k}` : `${k}=${v}`));
  const mods = ['shift', 'alt', 'ctrl'].filter((m) => o[m]);
  const col = o.tool === 'eraser' || ['select', 'lasso', 'wand', 'move', 'eyedropper'].includes(o.tool) ? '' : ` color ${o.button === 2 ? o.color2 : o.color}${o.alpha < 255 ? ` alpha ${o.alpha}` : ''}`;
  return `${o.tool}${o.button === 2 ? ' right-button' : ''}${mods.length ? ` +${mods.join('+')}` : ''} ${pts.map((p) => `(${p})`).join('->')}${col}${opts.length ? ` [${opts.join(' ')}]` : ''}${o.midKeys?.length ? ` pressing ${o.midKeys.join(', ')} mid-stroke` : ''}${o.cancel ? ' + Esc before release' : ''}`;
}

// ---------- operations ----------
const L = () => ed.doc.layers.length;
const N = () => ed.doc.frames.length;

const OPS = {
  nav(o) {
    const l = R(o.l, L());
    const f = R(o.f, N());
    ed.setLayer(l);
    ed.setFrame(f);
    ed.setFrameSel(f);
    return `click cell layer ${l} frame ${f}`;
  },
  fsel(o) {
    const a = ed.frame;
    const f = R(o.f, N());
    ed.setFrame(f);
    ed.setFrameSel(a, f);
    return `shift-click frame ${f} (frames ${Math.min(a, f)}-${Math.max(a, f)} selected)`;
  },
  key(o) {
    pressKey(o.k);
    return `key ${o.k}`;
  },
  stroke(o) {
    const pts = prepStroke(o);
    const cv = ed.view.canvas;
    const button = o.button ?? 0;
    const desc = strokeDesc(o, pts);
    const fire = (type, [x, y]) => {
      const c = ed.view.toClient(x + 0.5, y + 0.5);
      cv.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true, clientX: c.x, clientY: c.y, pointerId: 7,
        pointerType: 'mouse', isPrimary: true, button: type === 'pointermove' ? -1 : button,
        buttons: type === 'pointerup' ? 0 : button === 2 ? 2 : 1, shiftKey: !!o.shift, altKey: !!o.alt, ctrlKey: !!o.ctrl,
      }));
    };
    fire('pointerdown', pts[0]);
    pts.slice(1).forEach((p, k) => {
      fire('pointermove', p);
      if (k === 0) for (const key of o.midKeys ?? []) pressKey(key); // shortcuts while the button is down
    });
    if (o.cancel) {
      if (o.via === 'key') pressKey('Escape');
      else shortcuts.run('cancel');
    }
    fire('pointerup', pts.at(-1));
    return desc;
  },
  async action(o) {
    const n = statusCount;
    const key = o.via === 'key' ? ACTION_KEYS[o.id] : null;
    if (key) pressKey(key);
    else shortcuts.run(o.id);
    if (o.id === 'edit.paste') await settle(() => statusCount > n);
    if (o.id === 'edit.copy' || o.id === 'edit.cut') { await tick(); await tick(); }
    return `${key ? `key ${key}` : 'run'} ${o.id}`;
  },
  nudge(o) {
    pressKey(`${o.big ? 'Shift+' : ''}${o.dir}`);
    return `key ${o.big ? 'Shift+' : ''}${o.dir}`;
  },
  layer(o) {
    const i = R(o.l, L());
    const layer = ed.doc.layers[i];
    switch (o.kind) {
      case 'new': if (o.via === 'key') pressKey('Shift+L'); else A.addLayer(); return 'new layer';
      case 'duplicate': A.duplicateLayer(i); return `duplicate layer ${i}`;
      case 'delete': A.deleteLayer(i); return `delete layer ${i}`;
      case 'merge': A.mergeDown(i); return `merge layer ${i} down`;
      case 'rename': A.renameLayer(i, o.name); return `rename layer ${i} to ${JSON.stringify(o.name)}`;
      case 'move': { const to = R(o.to, L()); A.moveLayer(i, to); return `move layer ${i} to ${to}`; }
      case 'prop': {
        // Pick among the layers the toggle changes, so locks and hidden layers do not pile up.
        const cand = ed.doc.layers.map((x, k) => k).filter((k) => !!ed.doc.layers[k][o.prop] !== o.set);
        if (!cand.length) return `toggle ${o.prop}: every layer already ${o.set}`;
        const k = cand[R(o.l, cand.length)];
        A.toggleLayerProp(k, o.prop);
        return `toggle ${o.prop} of layer ${k} to ${o.set}`;
      }
      case 'opacity': {
        // The slider shows live values while dragging and records once on 'change'.
        const from = layer.opacity;
        layer.opacity = Math.round(o.mid * 255);
        ed.view.invalidate();
        A.setOpacity(i, o.value * 255, from);
        return `opacity slider of layer ${i}: ${from} -> ${Math.round(o.mid * 255)} -> ${Math.round(o.value * 255)}`;
      }
      default: throw new Error(`layer op ${o.kind}`);
    }
  },
  frame(o) {
    switch (o.kind) {
      case 'new': A.newFrame(o.mode); return `new frame (${o.mode}) after ${ed.frame - 1}`;
      case 'delete': { const r = A.frameRange(); A.deleteFrames(); return `delete frames ${r.from}-${r.to}`; }
      case 'move': { const r = A.frameRange(); A.moveFrames(o.delta); return `move frames ${r.from}-${r.to} by ${o.delta}`; }
      case 'duration': { const r = A.frameRange(); A.setDuration(r.from, r.to, o.ms); return `duration of frames ${r.from}-${r.to} = ${o.ms}`; }
      default: throw new Error(`frame op ${o.kind}`);
    }
  },
  cel(o) {
    const l = R(o.l, L());
    const f = R(o.f, N());
    const layer = ed.doc.layers[l];
    switch (o.kind) {
      case 'toggle': A.toggleCel(l, f); return `toggle cel layer ${l} frame ${f}`;
      case 'empty': A.emptyCel(l, f); return `empty cel layer ${l} frame ${f}`;
      case 'show': {
        const list = layerDrawings(layer);
        if (!list.length) return 'show drawing: layer has none';
        const k = R(o.d, list.length);
        A.showDrawing(l, f, list[k]);
        return `show drawing ${letterFor(k)} in layer ${l} frame ${f}`;
      }
      case 'expose': {
        const d = layer.cels[f];
        const to = R(o.f2, N());
        if (!d || to === f) return 'expose: nothing to drag';
        A.expose(l, f, to, d);
        return `drag drawing of layer ${l} frame ${f} to frame ${to}`;
      }
      case 'unique': A.makeUnique(l, f); return `make unique layer ${l} frame ${f}`;
      case 'blank': A.newBlankDrawing(l, f); return `new blank drawing layer ${l} frame ${f}`;
      case 'previous': A.sameAsPrevious(l, f); return `same as previous layer ${l} frame ${f}`;
      default: throw new Error(`cel op ${o.kind}`);
    }
  },
  tag(o) {
    const tags = ed.doc.tags;
    const i = tags.length ? R(o.i, tags.length) : -1;
    switch (o.kind) {
      case 'new': { const r = A.frameRange(); const res = A.newTag(r.from, r.to, o.name); return `new animation ${JSON.stringify(o.name)} frames ${r.from}-${r.to}${res ? ` (refused: ${res})` : ''}`; }
      case 'update': {
        if (i < 0) return 'update animation: none';
        let patch = o.patch;
        if (patch.useSelection) { const r = A.frameRange(); patch = { from: r.from, to: r.to }; }
        const res = A.updateTag(i, { ...patch });
        return `edit animation ${i} ${JSON.stringify(patch)}${res ? ` (refused: ${res})` : ''}`;
      }
      case 'delete': if (i >= 0) A.deleteTag(i); return `delete animation ${i}`;
      case 'select': if (i >= 0) A.selectTag(i); return `click animation ${i}`;
      default: throw new Error(`tag op ${o.kind}`);
    }
  },
  // Proposal layers. Rows are picked among the layers that have one.
  proposal(o) {
    const doc = ed.doc;
    const rows = doc.layers.map((l, k) => k).filter((k) => doc.layers[k].proposal);
    const i = rows.length ? rows[R(o.l, rows.length)] : -1;
    const f = R(o.f, N());
    const none = (what) => `${what}: no layer has a proposal layer`;
    switch (o.kind) {
      case 'add': {
        const k = R(o.l, L());
        if (o.via === 'key') { ed.setLayer(k); shortcuts.run('proposal.add'); } else A.addProposalLayer(k);
        return `add a proposal layer to layer ${k}${o.via === 'key' ? ' (action)' : ''}`;
      }
      case 'delete': if (i < 0) return none('delete proposal layer'); A.deleteProposalLayer(i); return `delete the proposal layer of layer ${i}`;
      case 'side': {
        if (i < 0) return none('click a proposal cell');
        // A click on the cell, as the timeline gets it (its drags listen on the window).
        const el = document.querySelector(`#timeline .tl-pcell[data-l="${i}"][data-f="${f}"]`);
        if (!el) throw new Error(`no proposal cell for layer ${i} frame ${f}`);
        const r = el.getBoundingClientRect();
        const at = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 9, pointerType: 'mouse', isPrimary: true, button: 0 };
        el.dispatchEvent(new PointerEvent('pointerdown', { ...at, buttons: 1 }));
        window.dispatchEvent(new PointerEvent('pointerup', { ...at, buttons: 0 }));
        return `click the proposal cell of layer ${i} frame ${f}`;
      }
      case 'drawing': ed.setSide('drawing'); return 'back to the drawing row';
      case 'merge': if (i < 0) return none('merge proposal'); A.mergeProposal(i, f); return `merge the proposal of layer ${i} frame ${f} into its drawing`;
      case 'clear': if (i < 0) return none('clear proposal'); A.clearProposal(i, f); return `clear the proposal of layer ${i} frame ${f}`;
      case 'eye': case 'game': {
        if (i < 0) return none(`proposal ${o.kind}`);
        const act = o.kind === 'eye' ? 'proposal-visible' : 'proposal-game';
        const el = document.querySelector(`#timeline .tl-phead[data-l="${i}"] button[data-act="${act}"]`);
        if (el) el.click(); else A.toggleProposalProp(i, o.kind === 'eye' ? 'visible' : 'inGame');
        return `click the ${o.kind === 'eye' ? 'eye' : 'In game switch'} of the proposal of layer ${i}${el ? '' : ' (no button: a guide layer)'}`;
      }
      case 'all': A.toggleShowProposals(); return `Proposals toggle -> ${ed.showProposals ? 'shown' : 'hidden'}`;
      case 'write': {
        // The Propose fill hook: a checkerboard of one palette colour and transparent cells.
        const k = R(o.l, L());
        const [fx, fy, fw, fh] = o.rect;
        const rect = { x: Math.floor(fx * doc.width), y: Math.floor(fy * doc.height), w: Math.max(1, Math.floor(fw * doc.width)), h: Math.max(1, Math.floor(fh * doc.height)) };
        const px = Uint32Array.from({ length: rect.w * rect.h }, (_, n) => ((n % rect.w) + Math.floor(n / rect.w)) % 2 ? color(o.color) : 0);
        const mask = o.masked ? Uint8Array.from({ length: rect.w * rect.h }, (_, n) => (Math.floor(n / rect.w) % 2 ? 0 : 1)) : null;
        const res = P.writeProposal(ed, k, f, rect, px, { mask, reveal: !!o.reveal });
        return `writeProposal layer ${k} frame ${f} ${rect.w}x${rect.h}@${rect.x},${rect.y}${mask ? ' masked' : ''}${o.reveal ? ' reveal' : ''}${res.problem ? ` (refused: ${res.problem})` : ''}`;
      }
      default: throw new Error(`proposal op ${o.kind}`);
    }
  },
  special(o) {
    const [x, y] = toPt(o.at);
    const why = layerProblem(ed.currentLayer());
    if (!why) putSpecial(ed, x, y, o.key, o.value);
    return `special value ${o.key} = ${o.value === undefined ? 'taken off' : JSON.stringify(o.value)} at (${x},${y})${why ? ` (refused: ${why})` : ''}`;
  },
  opacity(o) {
    const res = applyOpacity(ed, { alpha: o.alpha });
    return `Transparency… ${o.alpha ?? 'solid or empty'}${res.problem ? ` (refused: ${res.problem})` : `: ${res.changed} pixels of ${res.what}`}`;
  },
  play(o) {
    A.play();
    const desc = OPS[o.inner.op](o.inner);
    A.stop();
    return `while playing: ${desc}`;
  },
  async resize(o) {
    const [w0, h0] = [ed.doc.width, ed.doc.height];
    shortcuts.run('sprite.canvas-size');
    const dlg = document.querySelector('#dialog-root .dlg-canvas');
    if (!dlg) throw new Error('the Canvas size dialog did not open');
    const [wIn, hIn] = dlg.querySelectorAll('input.num');
    wIn.value = String(o.w);
    wIn.dispatchEvent(new Event('input', { bubbles: true }));
    hIn.value = String(o.h);
    hIn.dispatchEvent(new Event('input', { bubbles: true }));
    dlg.querySelectorAll('.anchor-grid .anchor')[ANCHORS.indexOf(o.anchor)].click();
    const apply = dlg.querySelector('button[data-value="apply"]');
    if (apply.disabled) dlg.querySelector('.dlg-x').click();
    else apply.click();
    await settle(() => !document.querySelector('#dialog-root > *'));
    return `canvas size ${w0}x${h0} -> ${o.w}x${o.h} anchor ${o.anchor}`;
  },
  // Timeline gestures as pointer / mouse events on the timeline's own elements (its drags listen
  // on the window without pointer capture).
  tl(o) {
    const l = R(o.l, L());
    const f = R(o.f, N());
    const f2 = R(o.f2, N());
    const q = (sel) => document.querySelector(`#timeline ${sel}`);
    const mid = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
    const pev = (type, target, x, y, extra = {}) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, pointerId: 9, pointerType: 'mouse',
      isPrimary: true, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1, ...extra,
    }));
    const drag = (from, a, b) => {
      pev('pointerdown', from, a.x, a.y);
      pev('pointermove', window, a.x + Math.sign(b.x - a.x || 1) * 6, a.y + Math.sign(b.y - a.y) * 6);
      pev('pointermove', window, b.x, b.y);
      pev('pointerup', window, b.x, b.y);
    };
    switch (o.kind) {
      case 'expose': case 'frames': {
        const sel = (ff) => (o.kind === 'expose' ? `.tl-cell[data-l="${l}"][data-f="${ff}"]` : `.tl-fhead[data-f="${ff}"]`);
        const [a, b] = [q(sel(f)), q(sel(f2))];
        if (!a || !b) throw new Error(`timeline has no ${sel(f)} / ${sel(f2)}`);
        drag(a, mid(a), mid(b));
        return `timeline: drag ${o.kind === 'expose' ? `cell of layer ${l}` : 'frame number'} ${f} -> ${f2}`;
      }
      case 'shift': {
        const el = q(`.tl-fhead[data-f="${f2}"]`);
        const c = mid(el);
        pev('pointerdown', el, c.x, c.y, { shiftKey: true });
        pev('pointerup', window, c.x, c.y, { shiftKey: true });
        return `timeline: shift-click frame number ${f2}`;
      }
      case 'layer': {
        const l2 = R(o.f2, L());
        const [a, b] = [q(`.tl-lhead[data-l="${l}"] .tl-lname`), q(`.tl-lhead[data-l="${l2}"]`)];
        if (!a || !b) throw new Error('timeline has no layer heads');
        const rb = b.getBoundingClientRect();
        drag(a, mid(a), { x: mid(a).x, y: rb.top + rb.height * (o.d < 0.5 ? 0.25 : 0.75) });
        return `timeline: drag layer ${l} to the ${o.d < 0.5 ? 'top' : 'bottom'} half of layer ${l2}`;
      }
      case 'dblcell': {
        const el = q(`.tl-cell[data-l="${l}"][data-f="${f}"]`);
        const c = mid(el);
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: c.x, clientY: c.y, detail: 2 }));
        return `timeline: double-click cell of layer ${l} frame ${f}`;
      }
      case 'rename': {
        const name = q(`.tl-lhead[data-l="${l}"] .tl-lname`);
        name.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
        const input = q('.tl-rename');
        if (!input) throw new Error('double-clicking the layer name opened no field');
        input.value = o.name;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        const kept = !!q('.tl-rename');
        if (kept) q('.tl-rename').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return `timeline: rename layer ${l} to ${JSON.stringify(o.name)} + Enter${kept ? ' (refused, Esc)' : ''}`;
      }
      case 'button': {
        const el = q(`.tl-lhead[data-l="${l}"] button[data-act="${o.act}"]`);
        if (!el) return `timeline: layer ${l} has no ${o.act} button`;
        el.click();
        return `timeline: click the ${o.act} button of layer ${l}`;
      }
      case 'opacity': {
        const el = q(`.tl-opacity[data-l="${l}"]`) ?? q('.tl-opacity');
        if (!el) return 'timeline: no opacity slider (no reference layer)';
        for (const v of [o.mid, o.value]) {
          el.value = String(Math.round(v * 255));
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return `timeline: drag the opacity slider of layer ${el.dataset.l} to ${Math.round(o.mid * 255)} then ${Math.round(o.value * 255)}`;
      }
      default: throw new Error(`timeline gesture ${o.kind}`);
    }
  },
  // The unsaved-work copy (posted every 20 s and when the tab is hidden) must hold what a save
  // would write right now.
  async recovery(o, extra) {
    if (!ed.history.dirty) return 'recovery copy: nothing unsaved';
    if (o.hide) document.dispatchEvent(new Event('visibilitychange')); // visibilityState stays visible in tests
    await fileFlow.postRecovery();
    if (o.check === false) return 'post the recovery copy';
    const json = await api.getRecovery(ed.doc.path);
    const d = await docFromJson(json);
    const want = snapCommitted();
    const got = snapDoc(d);
    if (got !== want) extra.push(`[recovery] the recovery copy differs from what saving would write: ${diffSnap(want, got)}${ed.selection?.floating ? ' (pixels are floating)' : ''}`);
    return 'post the recovery copy and read it back';
  },
  // "Save .aseprite copy" (the dialog's path: before-save, docToJson, POST), then import that copy
  // again: everything the format keeps must come back (per-frame pixels; drawing identity, the
  // export toggle and export settings are not part of an .aseprite file).
  async aseprite(o, extra) {
    ed.emit('before-save');
    const path = `sprites/fuzz-copy-${Date.now().toString(36)}-${++T.asepriteCount}.aseprite`;
    const res = await api.saveAseprite(path, await docToJson(ed.doc));
    const back = await api.openFile(path);
    const d = await docFromJson(back.doc);
    const a = asepriteView(ed.doc);
    const b = asepriteView(d);
    b.cels = b.cels.map((row, li) => row.map((c, f) => (a.cels[li]?.[f] === 'off-palette' ? 'off-palette' : c)));
    for (const k of Object.keys(a)) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) extra.push(`[aseprite] ${k} differs after the .aseprite round trip: ${JSON.stringify(a[k]).slice(0, 300)} -> ${JSON.stringify(b[k]).slice(0, 300)}`);
    }
    return `save .aseprite copy ${path} and import it again${res.warnings?.length ? ` (warnings: ${res.warnings.join('; ')})` : ''}`;
  },
  // undo / redo / walk check every step themselves (returned as problems).
  undo(o, extra) { return historySteps('undo', o.n, o.via, extra); },
  redo(o, extra) { return historySteps('redo', o.n, o.via, extra); },
  walk(o, extra) {
    const h = ed.history;
    const top = { pos: h.position, snap: snapDoc(ed.doc), sel: selSnap(), redo: h.redoStack.length };
    historySteps('undo', 100000, 'run', extra);
    if (h.position === T.origin.pos && snapDoc(ed.doc) !== T.origin.snap) {
      extra.push(`[history] undo all did not return to the opened document: ${diffSnap(T.origin.snap, snapDoc(ed.doc))}`);
    }
    historySteps('redo', 100000, 'run', extra);
    const s = snapDoc(ed.doc);
    if (extra.length || top.redo) { /* stopped early, or redo went past the start */ }
    else if (h.position !== top.pos) extra.push(`[history] redo all ended at ${h.position}, started at ${top.pos}`);
    else if (s !== top.snap) extra.push(`[history] redo all did not come back to the same document: ${diffSnap(top.snap, s)}`);
    return `undo all (to ${h.base}) and redo all (to ${top.pos})`;
  },
};

function historySteps(dir, n, via, extra) {
  const h = ed.history;
  let done = 0;
  for (; done < n; done++) {
    const p0 = h.position;
    const s0 = snapDoc(ed.doc);
    const stack = (dir === 'undo' ? h.undoStack : h.redoStack).slice();
    const other = (dir === 'undo' ? h.redoStack : h.undoStack).slice();
    ed.view.recomposite(); // separate key presses: a frame renders in between
    if (via === 'key') pressKey(dir === 'undo' ? 'Ctrl+Z' : (done % 2 ? 'Ctrl+Y' : 'Ctrl+Shift+Z'));
    else shortcuts.run(`edit.${dir}`);
    const p = h.position;
    const s = snapDoc(ed.doc);
    if (!stack.length) {
      if (s !== s0) extra.push(`[history] ${dir} with nothing to ${dir} changed the doc: ${diffSnap(s0, s)}`);
      break;
    }
    // One entry moves from one stack to the other; nothing may be recorded meanwhile.
    const from = dir === 'undo' ? h.undoStack : h.redoStack;
    const to = dir === 'undo' ? h.redoStack : h.undoStack;
    const moved = stack.at(-1);
    // Undo / redo go to the place of the change: a pixel edit shows its drawing.
    const drawn = moved.kind === 'pixels' ? moved.drawing : null;
    if (drawn && findDrawing(ed.doc, drawn) && ed.currentDrawing() !== drawn) {
      extra.push(`[goto] after ${dir} of "${moved.label}" the current cel (layer ${ed.layer}, frame ${ed.frame}) does not show the drawing that changed`);
    }
    const intact = from.length === stack.length - 1 && from.every((e, k) => e === stack[k])
      && to.length === other.length + 1 && to.at(-1) === moved && other.every((e, k) => e === to[k]);
    if (!intact && h.base === 0) {
      extra.push(`[history] ${dir} of "${moved.label}" rewrote the history: undo stack [${h.undoStack.map((e) => e.label).join(', ')}], redo stack [${h.redoStack.map((e) => e.label).join(', ')}] (was [${(dir === 'undo' ? stack : other).map((e) => e.label).join(', ')}] / [${(dir === 'undo' ? other : stack).map((e) => e.label).join(', ')}])`);
    }
    if (p !== p0 + (dir === 'undo' ? -1 : 1)) extra.push(`[history] ${dir} moved history ${p0} -> ${p}`);
    extra.push(...expectAt(p, s, selSnap()).map((m) => `${m} (after ${dir} #${done + 1})`));
    extra.push(...dirtyProblems(s).map((m) => `${m} (after ${dir} #${done + 1})`));
    if (extra.length) { done++; break; }
  }
  return `${dir} x${done}${via === 'key' ? ' (keys)' : ''}`;
}

async function step(o, i) {
  const before = beginStep();
  const extra = [];
  let desc;
  try {
    desc = await OPS[o.op](o, extra);
  } catch (e) {
    extra.push(`[exception] ${fmt(e)}`);
    desc = `${o.op} (threw)`;
  }
  await tick();
  desc = `${before.at} ${desc}`;
  T.descs.push(`${i}: ${desc}`);
  return { desc, problems: finishStep(o, before, extra) };
}

window.__fuzz = {
  async setup() {
    stubCapture(true);
    errors.length = 0;
    T.descs = [];
    resetTracking();
    const problems = [...invariants('setup'), ...viewProblems()];
    if (errors.length) problems.push(`[console] ${errors.splice(0).join(' | ')}`);
    return { problems, snap: T.origin.snap };
  },
  async run(ops, start) {
    for (let i = start; i < ops.length; i++) {
      const o = ops[i];
      if (o.op === 'save' || o.op === 'crash' || o.real) return { next: i };
      const { desc, problems } = await step(o, i);
      if (problems.length) return { next: i, fail: { step: i, desc, problems } };
    }
    return { next: ops.length };
  },
  // Real pointer strokes: prepare, the driver performs the W3C actions, then finish.
  prepareReal(o) {
    T.before = beginStep();
    stubCapture(false);
    const pts = prepStroke(o);
    T.realDesc = strokeDesc(o, pts);
    const r = ed.view.canvas.getBoundingClientRect();
    return pts.map(([x, y]) => {
      const c = ed.view.toClient(x + 0.5, y + 0.5);
      return [Math.round(Math.max(r.left + 1, Math.min(r.right - 2, c.x))), Math.round(Math.max(r.top + 1, Math.min(r.bottom - 2, c.y)))];
    });
  },
  async finishReal(o, i) {
    stubCapture(true);
    await settle(() => !strokeActive(), 1000);
    await tick();
    const desc = `${T.before.at} ${T.realDesc} (real pointer)`;
    T.descs.push(`${i}: ${desc}`);
    return { desc, problems: finishStep(o, T.before) };
  },
  async save(i) {
    const before = beginStep();
    const res = await fileFlow.save();
    const extra = [];
    if (!res) extra.push(`[save] save failed: ${lastStatus?.text}`);
    else {
      if (ed.history.dirty) extra.push('[dirty] still dirty right after saving');
      T.savedSnap = snapDoc(ed.doc);
      T.savedStack = ed.history.undoStack.slice();
    }
    const desc = `${before.at} save (Ctrl+S) -> ${res?.path}`;
    T.descs.push(`${i}: ${desc}`);
    return { desc, path: res?.path ?? ed.doc.path, problems: finishStep({ op: 'save' }, before, extra) };
  },
  // GET /api/open must equal docToJson of the editor's doc; then PUT the reopened doc again (the
  // driver compares the file bytes before and after).
  async roundtrip() {
    const problems = [];
    const path = ed.doc.path;
    const pre = await docToJson(ed.doc);
    const res = await api.openFile(path);
    problems.push(...(await compareJson(pre, res.doc)).map((m) => `[save] server copy differs from docToJson: ${m}`));
    const d2 = await docFromJson(res.doc);
    const s2 = snapDoc(d2);
    if (s2 !== snapDoc(ed.doc)) problems.push(`[save] the reopened file differs from the editor: ${diffSnap(snapDoc(ed.doc), s2)}`);
    if ((res.warnings ?? []).length || (d2.loadWarnings ?? []).length) problems.push(`[save] reopening warns: ${[...res.warnings, ...d2.loadWarnings].join('; ')}`);
    await api.saveSprite(path, await docToJson(d2));
    if (errors.length) problems.push(`[console] ${errors.splice(0).join(' | ')}`);
    return { problems };
  },
  async reopen(i) {
    const s0 = snapDoc(ed.doc);
    const path = ed.doc.path;
    errors.length = 0;
    await fileFlow.openFile(path);
    for (let k = 0; k < 5; k++) await tick();
    const problems = [];
    const s = snapDoc(ed.doc);
    if (s !== s0) problems.push(`[save] reopened in the editor, the doc differs: ${diffSnap(s0, s)}`);
    if (ed.history.dirty || ed.history.position !== 0) problems.push(`[dirty] freshly opened doc is dirty (${ed.history.position}/${ed.history.savedPos})`);
    resetTracking();
    problems.push(...invariants('reopen'), ...dirtyProblems(s), ...viewProblems());
    if (errors.length) problems.push(`[console] ${errors.splice(0).join(' | ')}`);
    T.descs.push(`${i}: reopen ${path}`);
    return { desc: `reopen ${path}`, problems };
  },
  // "Crash": post the recovery copy, the driver reloads the page and restores it.
  async prepareCrash(i) {
    if (!ed.history.dirty || !ed.doc.path) {
      T.descs.push(`${i}: reload: nothing unsaved, skipped`);
      return null;
    }
    const expected = snapCommitted();
    await fileFlow.postRecovery();
    return { path: ed.doc.path, expected, descs: T.descs.concat(`${i}: L${ed.layer}/F${ed.frame} close the tab (recovery copy posted), reopen, restore`) };
  },
  afterCrash(expected, descs) {
    T.descs = descs;
    const problems = [];
    const s = snapDoc(ed.doc);
    if (s !== expected) problems.push(`[recovery] the restored doc differs from the one the tab closed with: ${diffSnap(expected, s)}`);
    if (!ed.history.dirty) problems.push('[dirty] restored unsaved work is not marked dirty');
    return { desc: 'restore unsaved work', problems };
  },
  descs: () => T.descs,
  stats: () => T.stats,
  state() {
    return { frames: N(), layers: L(), w: ed.doc.width, h: ed.doc.height, pos: ed.history.position, base: ed.history.base, tags: ed.doc.tags.length };
  },
};

// Structural compare of two tqsprite JSON objects; drawings by decoded pixels.
async function compareJson(a, b, path = 'doc') {
  const out = [];
  const walk = async (x, y, p) => {
    if (out.length > 4) return;
    if (x && y && typeof x === 'object' && typeof y === 'object' && 'rgba' in x && 'rgba' in y) {
      for (const k of ['x', 'y', 'w', 'h']) if (x[k] !== y[k]) out.push(`${p}.${k}: ${x[k]} vs ${y[k]}`);
      if (out.length) return;
      const [u, v] = await Promise.all([x.rgba ? inflate(base64ToBytes(x.rgba)) : new Uint8Array(), y.rgba ? inflate(base64ToBytes(y.rgba)) : new Uint8Array()]);
      if (u.length !== v.length || u.some((c, i) => c !== v[i])) out.push(`${p}: pixels differ`);
      return;
    }
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) { out.push(`${p}: ${JSON.stringify(x)?.slice(0, 120)} vs ${JSON.stringify(y)?.slice(0, 120)}`); return; }
      for (let i = 0; i < x.length; i++) await walk(x[i], y[i], `${p}[${i}]`);
      return;
    }
    if (x && y && typeof x === 'object' && typeof y === 'object') {
      const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
      for (const k of keys) await walk(x[k], y[k], `${p}.${k}`);
      return;
    }
    if (x !== y) out.push(`${p}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`);
  };
  await walk(a, b, path);
  return out;
}

window.__fuzzReady = true;
"""

PAGE_MODULE = (
    "window.__fuzzReady = false;"
    "const s = document.createElement('script'); s.type = 'module';"
    "s.textContent = arguments[0];"
    "document.body.append(s);"
)

# ------------------------------------------------------------------------------------------------
# Fixture documents (tqsprite JSON built here; the server normalizes them on PUT).


def load_palette(project):
    colors = []
    with open(os.path.join(project, 'tumeric-256.gpl'), encoding='utf-8') as f:
        for line in f:
            parts = line.split()
            if len(parts) >= 3 and all(p.isdigit() for p in parts[:3]):
                colors.append(tuple(int(p) for p in parts[:3]))
    return colors


def drawing_json(w, h, pixels):
    """pixels: {(x, y): (r, g, b, a)} -> cropped drawing JSON."""
    if not pixels:
        return {'x': 0, 'y': 0, 'w': 0, 'h': 0, 'rgba': ''}
    xs = [x for x, _ in pixels]
    ys = [y for _, y in pixels]
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    dw, dh = x1 - x0 + 1, y1 - y0 + 1
    raw = bytearray(dw * dh * 4)
    for (x, y), c in pixels.items():
        i = ((y - y0) * dw + (x - x0)) * 4
        raw[i:i + 4] = bytes(c)
    return {'x': x0, 'y': y0, 'w': dw, 'h': dh, 'rgba': base64.b64encode(zlib.compress(bytes(raw))).decode('ascii')}


def shape(w, h, fn):
    out = {}
    for y in range(h):
        for x in range(w):
            c = fn(x, y)
            if c is not None:
                out[(x, y)] = c
    return out


def layer_json(name, cels, drawings, **props):
    d = {'name': name, 'visible': True, 'locked': False, 'export': True, 'reference': False, 'opacity': 255,
         'cels': cels, 'drawings': drawings}
    d.update(props)
    return d


def small_doc(pal, auto=False):
    """24x16, 3 layers (one a reference layer with off-palette half-transparent pixels), 4 frames, 2 tags."""
    W, H = 24, 16
    c = lambda i: pal[i] + (255,)  # noqa: E731
    ground_a = drawing_json(W, H, shape(W, H, lambda x, y: c(100 + (x // 4) % 5) if y >= 12 else None))
    ground_b = drawing_json(W, H, shape(W, H, lambda x, y: c(120 + (x + y) % 5) if y >= 11 and x % 3 else None))
    body = drawing_json(W, H, shape(W, H, lambda x, y: c(40 + (x + y) % 5) if 8 <= x <= 13 and 3 <= y <= 11 else None))
    body_b = drawing_json(W, H, shape(W, H, lambda x, y: c(17) if 9 <= x <= 14 and 2 <= y <= 10 and (x + y) % 2 else None))
    ref = drawing_json(W, H, shape(W, H, lambda x, y: (200, 30 + 9 * x, 77, 60 + 7 * y) if (x * y) % 7 == 1 else None))
    return {
        'format': 'tqsprite', 'version': 1, 'width': W, 'height': H, 'palette': 'tumeric-256.gpl',
        'frames': [{'duration': 100}, {'duration': 150}, {'duration': 80}, {'duration': 200}],
        'layers': [
            layer_json('Ground', [0, 0, 1, None], [ground_a, ground_b]),
            layer_json('Body', [0, 0, 1, 0], [body, body_b]),
            layer_json('Sketch', [0, 0, 0, 0], [ref], reference=True, opacity=128),
        ],
        'tags': [{'name': 'idle', 'from': 0, 'to': 1, 'direction': 'forward', 'loop': True, 'color': '#e0a458'},
                 {'name': 'walk', 'from': 2, 'to': 3, 'direction': 'pingpong', 'loop': False, 'color': '#6ca0dc'}],
        'export': {'mode': 'sprite', 'name': 'fuzz', 'dir': 'sprites/sheets', 'scene': False, 'auto': auto},
    }


def room_doc(pal, auto=True):
    """96x54 room-like doc: locked sky, cycling clouds, hidden and non-exported layers, a reference layer."""
    W, H = 96, 54
    c = lambda i: pal[i] + (255,)  # noqa: E731
    sky = drawing_json(W, H, shape(W, H, lambda x, y: c(150 + y // 11)))
    clouds = [drawing_json(W, H, shape(W, H, lambda x, y, k=k: c(5 + (x + k) % 3) if 6 <= y <= 12 and (x + 8 * k) % 30 < 14 else None))
              for k in range(3)]
    terrain = drawing_json(W, H, shape(W, H, lambda x, y: c(60 + (x // 7) % 5) if y > 38 + (x % 13) // 4 else None))
    trees = [drawing_json(W, H, shape(W, H, lambda x, y, k=k: c(75 + (y + k) % 5) if 20 <= y <= 40 and (x + k) % 16 < 4 else None))
             for k in range(2)]
    sketch = drawing_json(W, H, shape(W, H, lambda x, y: c(251) if x == y or x == W - 1 - y else None))
    ref = drawing_json(W, H, shape(W, H, lambda x, y: (12, 200 - y, 3 * x % 256, 128) if (x + 2 * y) % 9 == 0 else None))
    return {
        'format': 'tqsprite', 'version': 1, 'width': W, 'height': H, 'palette': 'tumeric-256.gpl',
        'frames': [{'duration': 250}] * 6,
        'layers': [
            layer_json('Sky', [0] * 6, [sky], locked=True),
            layer_json('Clouds', [0, 1, 2, 0, 1, 2], clouds),
            layer_json('Terrain', [0] * 6, [terrain]),
            layer_json('Trees', [0, 0, 0, None, 1, 1], trees, visible=False),
            layer_json('Sketch', [0, None, None, None, None, None], [sketch], export=False),
            layer_json('Photo', [0] * 6, [ref], reference=True, opacity=90),
        ],
        'tags': [{'name': 'CloudShift', 'from': 0, 'to': 5, 'direction': 'forward', 'loop': True, 'color': '#e0a458'},
                 {'name': 'gust', 'from': 2, 'to': 3, 'direction': 'reverse', 'loop': False, 'color': '#7fb069'}],
        'export': {'mode': 'layers', 'name': 'fuzzroom', 'dir': 'sprites/sheets', 'scene': True, 'auto': auto},
    }


DOC_PATHS = {'small': 'sprites/fuzz-small.tqsprite', 'room': 'sprites/fuzz-room.tqsprite',
             'screen1': 'sprites/fuzz-screen1.tqsprite'}


def fixture_doc(kind, server, project, rng=None):
    pal = load_palette(project)
    if kind == 'small':
        return small_doc(pal, auto=bool(rng and rng.random() < 0.25))
    if kind == 'room':
        return room_doc(pal)
    if kind == 'screen1':  # the real room, imported from Aseprite by the server
        status, body = server.request('GET', '/api/open?path=sprites/screen1.aseprite')
        assert status == 200, (status, body)
        doc = body['doc']
        doc['export']['auto'] = False
        return doc
    raise ValueError(kind)


# ------------------------------------------------------------------------------------------------
# Operation generator. Indices are fractions resolved against the doc when the op runs, so any
# subsequence of a run is still a valid run (that is what makes minimising work).

NAMES = ['Body', 'body', 'Ground', 'Layer 2', '  Arms ', '', 'Sketch', 'Body copy', 'Metsä/2', 'x' * 70]
TAG_NAMES = ['idle', 'walk', 'talk', 'idle2', ' run ', '', 'walk ', 'anim']
DIRS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']
# Shortcuts pressed while a stroke is in progress (they must wait, or not disturb it).
MID_KEYS = ['Ctrl+Z', 'Ctrl+Shift+Z', 'T', 'Shift+T', 'N', 'Shift+N', 'Delete', 'Ctrl+A', 'Ctrl+D', 'Ctrl+I', 'Ctrl+C',
            'Ctrl+X', 'Ctrl+V', 'Shift+H', 'Ctrl+R', 'ArrowLeft', 'ArrowUp', 'ArrowDown', ',', '.', 'Shift+L', 'X',
            '[', ']', 'O', 'Ctrl+S', 'B', 'M', 'V', 'G']


def f3(rng, lo=0.0, hi=1.0):
    return round(rng.uniform(lo, hi), 3)


def pt(rng, spill=0.12):
    return [f3(rng, -spill, 1 + spill), f3(rng, -spill, 1 + spill)]


def gen_stroke(rng, tool):
    o = {'op': 'stroke', 'tool': tool, 'via': 'key' if rng.random() < 0.3 else 'run'}
    count = {'pencil': rng.randint(1, 6), 'eraser': rng.randint(1, 5), 'shade': rng.randint(1, 4), 'opacity': rng.randint(1, 4), 'fill': 1,
             'eyedropper': 1, 'wand': 1, 'lasso': rng.randint(3, 7), 'move': rng.randint(2, 4)}.get(tool, 2)
    o['pts'] = [pt(rng)]
    for _ in range(count - 1):  # mostly short hops so strokes look like strokes
        x, y = o['pts'][-1]
        o['pts'].append([round(min(1.1, max(-0.1, x + rng.uniform(-0.4, 0.4))), 3),
                         round(min(1.1, max(-0.1, y + rng.uniform(-0.4, 0.4))), 3)])
    if tool in ('pencil', 'eraser', 'line', 'rect', 'ellipse', 'fill', 'shade', 'opacity', 'eyedropper'):
        o['alpha'] = rng.choice([255, 255, 255, 153, 26])
        o['button'] = 2 if rng.random() < 0.2 else 0
        o['color'] = rng.randrange(256)
        o['color2'] = -1 if rng.random() < 0.5 else rng.randrange(256)
    opts = {}
    if tool in ('pencil', 'eraser', 'line', 'shade', 'opacity'):
        opts['size'] = rng.choice([1, 1, 1, 2, 3, 5])
        opts['shape'] = rng.choice(['square', 'round'])
    if tool in ('rect', 'ellipse'):
        opts['size'] = rng.choice([1, 1, 2, 3])
        opts['filled'] = rng.random() < 0.4
    if tool in ('pencil', 'eraser'):
        opts['pixelPerfect'] = rng.random() < 0.25
    if tool in ('pencil', 'eraser', 'line', 'rect', 'ellipse', 'shade'):
        opts['mirror'] = rng.random() < 0.15
    if tool in ('pencil', 'fill'):
        opts['dither'] = rng.random() < 0.15
    if tool == 'fill':
        opts['contiguous'] = rng.random() < 0.8
        opts['sampleMerged'] = rng.random() < 0.25
    if tool in ('select', 'lasso', 'wand'):
        opts['selMode'] = rng.choice(['replace'] * 5 + ['add', 'subtract', 'intersect'])
    if tool == 'wand':
        opts['wandContiguous'] = rng.random() < 0.8
    if tool == 'eyedropper':
        opts['pickLayer'] = rng.random() < 0.3
    o['opts'] = opts
    if tool in ('select', 'lasso', 'wand', 'rect', 'ellipse', 'line', 'move', 'pencil'):
        o['shift'] = rng.random() < 0.15
        o['alt'] = tool in ('select', 'lasso', 'wand', 'rect', 'ellipse') and rng.random() < 0.12
        o['ctrl'] = tool in ('wand', 'move') and rng.random() < 0.25
    if tool == 'pencil' and rng.random() < 0.04:
        o['alt'] = True  # Alt with a paint tool = eyedropper for the stroke
    o['cancel'] = len(o['pts']) > 1 and rng.random() < 0.06
    if len(o['pts']) > 1 and rng.random() < 0.08:
        o['midKeys'] = rng.sample(MID_KEYS, rng.randint(1, 2))
    return o


def gen_proposal_op(rng):
    k = rng.choice(['add', 'add', 'side', 'side', 'side', 'side', 'drawing', 'merge', 'clear', 'eye', 'game', 'all',
                    'write', 'write', 'delete'])
    o = {'op': 'proposal', 'kind': k, 'l': f3(rng), 'f': f3(rng)}
    if k == 'add':
        o['via'] = 'key' if rng.random() < 0.3 else 'run'
    elif k == 'write':
        o['rect'] = [f3(rng, -0.1, 0.9), f3(rng, -0.1, 0.9), f3(rng, 0.05, 0.6), f3(rng, 0.05, 0.6)]
        o['color'] = rng.randrange(256)
        o['masked'] = rng.random() < 0.5
        o['reveal'] = rng.random() < 0.5
    return o


def gen_op(rng, kind, real_share=0.0):
    if rng.random() < 0.07:
        return gen_proposal_op(rng)
    if rng.random() < 0.05:
        o = {'op': 'special', 'at': [f3(rng, 0, 0.999), f3(rng, 0, 0.999)], 'key': rng.choice(['spark', 'door', 'n'])}
        if rng.random() < 0.85:  # no value given: taken off
            o['value'] = rng.choice([None, 'cellar', 2.5])
        return o
    if rng.random() < 0.02:
        return {'op': 'opacity', 'alpha': rng.choice([None, 255, 128, 40])}
    w = rng.random() * 100
    if w < 24:
        o = gen_stroke(rng, rng.choice(['pencil'] * 4 + ['eraser', 'line', 'rect', 'ellipse', 'fill', 'fill', 'shade', 'opacity', 'eyedropper']))
        if rng.random() < real_share and not o['cancel']:
            o['real'] = True
        return o
    if w < 32:
        return gen_stroke(rng, rng.choice(['select', 'select', 'lasso', 'wand']))
    if w < 36:
        return gen_stroke(rng, 'move')
    if w < 44:
        ids = ['select.all', 'select.none', 'select.invert', 'select.commit', 'cancel', 'edit.flip-h', 'edit.flip-v', 'edit.rotate']
        if rng.random() < 0.3:
            return {'op': 'nudge', 'dir': rng.choice(DIRS), 'big': rng.random() < 0.2}
        return {'op': 'action', 'id': rng.choice(ids), 'via': 'key' if rng.random() < 0.5 else 'run'}
    if w < 51:
        return {'op': 'action', 'id': rng.choice(['edit.copy', 'edit.copy', 'edit.cut', 'edit.paste', 'edit.paste', 'edit.clear']),
                'via': 'key' if rng.random() < 0.5 else 'run'}
    if w < 58:
        r = rng.random()
        if r < 0.6:
            return {'op': 'nav', 'l': f3(rng), 'f': f3(rng)}
        if r < 0.8:
            return {'op': 'fsel', 'f': f3(rng)}
        return {'op': 'key', 'k': rng.choice([',', '.', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])}
    if w < 66:
        k = rng.choice(['new', 'duplicate', 'delete', 'merge', 'merge', 'rename', 'move', 'prop', 'prop', 'prop', 'opacity'])
        o = {'op': 'layer', 'kind': k, 'l': f3(rng), 'via': 'key' if rng.random() < 0.3 else 'run'}
        if k == 'rename':
            o['name'] = rng.choice(NAMES)
        elif k == 'move':
            o['to'] = f3(rng)
        elif k == 'prop':
            o['prop'] = rng.choice(['visible', 'locked', 'locked', 'exported', 'reference'])
            o['set'] = rng.random() < (0.6 if o['prop'] == 'visible' else 0.4)
        elif k == 'opacity':
            o['mid'] = f3(rng)
            o['value'] = f3(rng)
        return o
    if w < 73:
        k = rng.choice(['new', 'new', 'delete', 'move', 'duration'])
        o = {'op': 'frame', 'kind': k}
        if k == 'new':
            o['mode'] = rng.choice(['hold', 'copy', 'empty'])
        elif k == 'move':
            o['delta'] = rng.choice([-1, 1])
        elif k == 'duration':
            o['ms'] = rng.choice([1, 16, 100, 125, 250, 999, 60000, 70000])
        if rng.random() < 0.25:
            return {'op': 'play', 'inner': o}
        return o
    if w < 81:
        if rng.random() < 0.3:
            return {'op': 'action', 'id': rng.choice(['cel.toggle', 'cel.unique', 'cel.new', 'cel.previous', 'edit.clear']),
                    'via': 'key' if rng.random() < 0.6 else 'run'}
        k = rng.choice(['toggle', 'empty', 'show', 'expose', 'unique', 'blank', 'previous'])
        return {'op': 'cel', 'kind': k, 'l': f3(rng), 'f': f3(rng), 'f2': f3(rng), 'd': f3(rng)}
    if w < 86:
        k = rng.choice(['new', 'new', 'update', 'update', 'delete', 'select'])
        o = {'op': 'tag', 'kind': k, 'i': f3(rng)}
        if k == 'new':
            o['name'] = rng.choice(TAG_NAMES)
        elif k == 'update':
            o['patch'] = rng.choice([
                {'name': rng.choice(TAG_NAMES)}, {'direction': rng.choice(['forward', 'reverse', 'pingpong'])},
                {'loop': rng.random() < 0.5}, {'color': rng.choice(['#e0a458', '#6ca0dc', '#7fb069'])},
                {'useSelection': True}, {'name': rng.choice(TAG_NAMES), 'loop': False},
            ])
        if rng.random() < 0.15:
            return {'op': 'play', 'inner': o}
        return o
    if w < 87.2:
        if kind == 'small':
            return {'op': 'resize', 'w': rng.randint(1, 40), 'h': rng.randint(1, 28), 'anchor': rng.choice(['nw', 'n', 'ne', 'w', 'c', 'e', 'sw', 's', 'se'])}
        return {'op': 'resize', 'w': rng.randint(40, 140), 'h': rng.randint(20, 80), 'anchor': rng.choice(['nw', 'c', 'se', 'n', 'w'])}
    if w < 90.5:
        k = rng.choice(['expose', 'expose', 'frames', 'shift', 'layer', 'dblcell', 'rename', 'button', 'button', 'opacity'])
        o = {'op': 'tl', 'kind': k, 'l': f3(rng), 'f': f3(rng), 'f2': f3(rng), 'd': f3(rng)}
        if k == 'rename':
            o['name'] = rng.choice(NAMES)
        elif k == 'button':
            o['act'] = rng.choice(['visible', 'locked', 'guide', 'guide'])  # the Guide toggle: reference + export
        elif k == 'opacity':
            o['mid'] = f3(rng)
            o['value'] = f3(rng)
        return o
    if w < 97:
        return {'op': rng.choice(['undo', 'undo', 'redo']), 'n': rng.choice([1, 1, 1, 2, 3, 6]), 'via': 'key' if rng.random() < 0.4 else 'run'}
    if w < 97.3:
        return {'op': 'walk'}
    if w < 97.8:
        return {'op': 'aseprite'}
    if w < 98.5:
        return {'op': 'recovery', 'check': rng.random() < 0.6}
    if w < 98.8:
        return {'op': 'crash'}
    return {'op': 'save', 'reopen': rng.random() < 0.4}


def gen_ops(seed, steps, kind, real_share=0.0, exclude=()):
    rng = random.Random('%s:%s' % (kind, seed))
    ops = []
    while len(ops) < steps:
        o = gen_op(rng, kind, real_share)
        if o['op'] in exclude or o.get('tool') in exclude or o.get('id') in exclude:
            continue
        ops.append(o)
    ops.append({'op': 'walk'})
    ops.append({'op': 'save', 'reopen': True})
    return ops


# ------------------------------------------------------------------------------------------------
# Driver


def _kind(problem):
    return problem.split(']')[0] + ']' if problem.startswith('[') else 'invariant'


class Failure(Exception):
    def __init__(self, step, desc, problems, descs):
        self.step = step
        self.desc = desc
        self.problems = problems
        self.descs = descs
        super().__init__(self.text())

    def kinds(self):
        """Problem categories ('[history]', '[dirty]', ... or 'invariant')."""
        return {_kind(p) for p in self.problems}

    def primary(self):
        return _kind(self.problems[0]) if self.problems else None

    def text(self, tail=12):
        lines = ['step %d: %s' % (self.step, self.desc)]
        lines += ['  ! ' + p for p in self.problems]
        if self.descs:
            lines.append('  last operations:')
            lines += ['    ' + d for d in self.descs[-tail:]]
        return '\n'.join(lines)


def page(b, code):
    """Evaluate code in the page's own realm (dynamic imports share its module instances)."""
    return b.js('return window.eval(arguments[0])', code)


class Config:
    """What to fuzz: doc kind, steps per seed, real-pointer share, ops left out."""

    def __init__(self, kind='small', steps=250, real_share=0.0, exclude=()):
        self.kind = kind
        self.steps = steps
        self.real_share = real_share
        self.exclude = list(exclude)


class Fuzzer:
    def __init__(self, b, server, project, cfg):
        self.b = b
        self.server = server
        self.project = project
        self.cfg = cfg
        self.path = DOC_PATHS[cfg.kind]

    def call(self, fn, *args):
        return self.b.js('return window.__fuzz[arguments[0]](...arguments[1])', fn, list(args))

    def start(self, doc):
        """PUT the fixture, open it in a fresh page, install the engine."""
        # Leave the previous page first: hiding a dirty page posts a recovery copy, which the PUT
        # below deletes (otherwise the editor offers to restore it).
        self.b.goto('about:blank')
        self.server.request('DELETE', '/api/recovery?path=' + self.path)
        status, body = self.server.request('PUT', '/api/sprite?path=' + self.path, doc)
        assert status == 200, (status, body)
        self.open_page()
        self.b.wait_for('!document.querySelector("#dialog-root > *")', timeout=5, message='no dialog at start')
        # Another seed's copy would make the first paste depend on run order.
        self.b.js('localStorage.removeItem("tq-sprite-clipboard")')
        self.install()

    def open_page(self):
        self.b.goto('index.html?file=' + self.path)
        self.b.wait_for(READY + ' && window.__editor.doc.path === %s' % json.dumps(self.path), timeout=20)
        self.b.frames(1)

    def install(self):
        self.b.js(PAGE_MODULE, ENGINE_JS)
        self.b.wait_for('window.__fuzzReady === true', timeout=10, message='fuzz engine loaded')
        res = self.call('setup')
        if res['problems']:
            raise Failure(-1, 'setup', res['problems'], [])

    def crash(self, i):
        """Close the tab with unsaved work (recovery copy posted), reopen the file, restore it."""
        prep = self.call('prepareCrash', i)
        if not prep:
            return
        self.b.goto('about:blank')
        self.open_page()
        sel = '#dialog-root .dlg-recovery button[data-value="restore"]'
        try:
            self.b.wait_for('!!document.querySelector(arguments[0])', sel, timeout=5, message='the restore question')
        except AssertionError:
            raise Failure(i, 'reopen after closing the tab', ['[recovery] no "Restore unsaved work?" question'], prep['descs'])
        self.b.js('document.querySelector(arguments[0]).click()', sel)
        self.b.wait_for('!document.querySelector("#dialog-root > *") && window.__editor.history.dirty', timeout=5,
                        message='the restored doc')
        self.install()
        self.fail_on(self.call('afterCrash', prep['expected'], prep['descs']), i)

    def run(self, ops):
        """Run ops on the open doc; raises Failure at the first broken property."""
        i = 0
        while i < len(ops):
            res = self.call('run', ops, i)
            if res.get('fail'):
                f = res['fail']
                raise Failure(f['step'], f['desc'], f['problems'], self.call('descs'))
            i = res['next']
            if i >= len(ops):
                break
            o = ops[i]
            if o['op'] == 'save':
                self.save(o, i)
            elif o['op'] == 'crash':
                self.crash(i)
            elif o.get('real'):
                self.real_stroke(o, i)
            i += 1
        errs = self.b.errors()
        if errs:
            raise Failure(len(ops), 'end of run', ['[console] ' + ' | '.join(errs)], self.call('descs'))

    def fail_on(self, res, i):
        if res['problems']:
            raise Failure(i, res.get('desc', ''), res['problems'], self.call('descs'))

    def save(self, o, i):
        res = self.call('save', i)
        self.fail_on(res, i)
        full = os.path.join(self.project, res['path'])
        with open(full, 'rb') as f:
            first = f.read()
        res = self.call('roundtrip')
        if res['problems']:
            raise Failure(i, 'save round trip', res['problems'], self.call('descs'))
        with open(full, 'rb') as f:
            second = f.read()
        if first != second:
            a, b = first.decode('utf-8').splitlines(), second.decode('utf-8').splitlines()
            diff = next((k for k in range(min(len(a), len(b))) if a[k] != b[k]), min(len(a), len(b)))
            raise Failure(i, 'save round trip', [
                '[save] saving the reopened doc changed the file at line %d:\n      %s\n   vs %s'
                % (diff + 1, (a[diff] if diff < len(a) else '<eof>')[:200], (b[diff] if diff < len(b) else '<eof>')[:200])],
                self.call('descs'))
        if o.get('reopen'):
            self.fail_on(self.call('reopen', i), i)

    def real_stroke(self, o, i):
        pts = self.call('prepareReal', o)
        mods = '+'.join(m for m, k in (('Shift', 'shift'), ('Control', 'ctrl'), ('Alt', 'alt')) if o.get(k)) or None
        self.b.drag([tuple(p) for p in pts], button=o.get('button', 0), modifiers=mods, step_ms=0)
        self.fail_on(self.call('finishReal', o, i), i)


def run_ops(b, server, project, cfg, ops, seed=0, stats=None):
    """Fresh page with the fixture doc, then ops. Returns a Failure or None."""
    fz = Fuzzer(b, server, project, cfg)
    try:
        fz.start(fixture_doc(cfg.kind, server, project, random.Random('doc:%s:%s' % (cfg.kind, seed))))
        fz.run(ops)
    except Failure as f:
        return f
    finally:
        if stats is not None:
            try:
                for k, v in fz.call('stats').items():
                    stats[k] = stats.get(k, 0) + v
            except Exception:  # noqa: BLE001 - the page may be gone after a failure
                pass
    return None


def minimize(b, server, project, cfg, ops, failure, seed=0, log=print, budget=400):
    """Delta debugging: a short op list that still breaks the same property first."""
    want = failure.primary()
    calls = [0]

    def fails(candidate):
        calls[0] += 1
        f = run_ops(b, server, project, cfg, candidate, seed)
        return f is not None and want in f.kinds(), f

    ops = list(ops[:failure.step + 1]) if failure.step >= 0 else list(ops)
    ok, last = fails(ops)
    if not ok:
        log('    (the failure did not reproduce on replay; kept the full sequence)')
        return ops, failure
    n = 2
    while len(ops) >= 2 and calls[0] < budget:
        chunk = max(1, len(ops) // n)
        reduced = False
        for start in range(0, len(ops), chunk):
            candidate = ops[:start] + ops[start + chunk:]
            if not candidate:
                continue
            ok, f = fails(candidate)
            if ok:
                ops, last = candidate, f
                if 0 <= f.step < len(ops) - 1:  # it may fail earlier now
                    ops = ops[:f.step + 1]
                n = max(n - 1, 2)
                reduced = True
                break
        if not reduced:
            if chunk == 1:
                break
            n = min(len(ops), n * 2)
    log('    minimised to %d ops in %d replays' % (len(ops), calls[0]))
    return ops, last


def fuzz(b, server, project, cfg, seeds, minimize_failures=False, log=print, stop_after=None, verbose=False):
    """Run seeds; returns a list of (seed, ops, Failure)."""
    failures = []
    stats = {}
    t0 = time.monotonic()
    for seed in seeds:
        ops = gen_ops(seed, cfg.steps, cfg.kind, cfg.real_share, cfg.exclude)
        f = run_ops(b, server, project, cfg, ops, seed, stats)
        if f is None:
            continue
        log('FUZZ %s seed %s failed:\n%s' % (cfg.kind, seed, f.text()))
        saved = save_failure(cfg, seed, ops, f)
        log('    ops saved to %s (replay: test_fuzz.py --replay %s --minimize)' % (saved, saved))
        if minimize_failures:
            ops, f = minimize(b, server, project, cfg, ops, f, seed, log=log)
            log('    minimal repro (%s seed %s):' % (cfg.kind, seed))
            for d in f.descs:
                log('      ' + d)
            log('    problems:\n' + '\n'.join('      ! ' + p for p in f.problems))
            log('    ops = ' + json.dumps(ops))
        failures.append((seed, ops, f))
        if stop_after and len(failures) >= stop_after:
            break
    log('FUZZ %s: %d seeds x %d steps, %d failing (%.1f s)'
        % (cfg.kind, len(seeds), cfg.steps, len(failures), time.monotonic() - t0))
    if verbose:
        log('  recorded: ' + ', '.join('%s %d' % kv for kv in sorted(stats.items(), key=lambda kv: -kv[1])))
    return failures


FAILURE_DIR = os.environ.get('TUMERIC_SPRITE_FUZZ_OUT') or os.path.join(tempfile.gettempdir(), 'tumeric-sprite-fuzz-failures')


def save_failure(cfg, seed, ops, f):
    """Write the failing op list (with its config) as JSON for --replay; returns the path."""
    os.makedirs(FAILURE_DIR, exist_ok=True)
    path = os.path.join(FAILURE_DIR, '%s-seed%s-%d.json' % (cfg.kind, seed, int(time.time() * 1000)))
    with open(path, 'w', encoding='utf-8') as out:
        json.dump({'kind': cfg.kind, 'seed': seed, 'problems': f.problems, 'step': f.step,
                   'descs': f.descs, 'ops': ops}, out, indent=1)
    return path


def _env_int(name, default):
    v = os.environ.get(name)
    return int(v) if v else default


def _settings(kind, real_share):
    long = bool(os.environ.get('TUMERIC_SPRITE_FUZZ_LONG'))
    defaults = {'small': (12, 250, 120, 400), 'room': (3, 150, 30, 300)}[kind]
    seeds_n = _env_int('TUMERIC_SPRITE_FUZZ_SEEDS', defaults[2] if long else defaults[0])
    steps = _env_int('TUMERIC_SPRITE_FUZZ_STEPS', defaults[3] if long else defaults[1])
    one = os.environ.get('TUMERIC_SPRITE_FUZZ_SEED')
    seeds = [int(one)] if one else list(range(seeds_n))
    return Config(kind, steps, real_share), seeds, bool(os.environ.get('TUMERIC_SPRITE_FUZZ_MINIMIZE'))


def _check(failures):
    if failures:
        lines = ['%d seed(s) broke a property (TUMERIC_SPRITE_FUZZ_SEED=<seed> TUMERIC_SPRITE_FUZZ_MINIMIZE=1 to minimise):' % len(failures)]
        for seed, _, f in failures:
            lines.append('seed %s: %s' % (seed, f.text(tail=6)))
        raise AssertionError('\n'.join(lines))


# ------------------------------------------------------------------------------------------------
# Scenarios


def test_fuzz(browser, server, project):
    """The small doc (a reference layer, linked drawings, tags), then the room doc (locked, hidden,
    non-exported and reference layers, export mode layers)."""
    failures = []
    for kind, real_share in (('small', 0.08), ('room', 0.05)):
        cfg, seeds, mini = _settings(kind, real_share)
        failures += fuzz(browser, server, project, cfg, seeds, minimize_failures=mini)
    _check(failures)


# ------------------------------------------------------------------------------------------------
# Standalone soak


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--doc', default='small', choices=sorted(DOC_PATHS))
    ap.add_argument('--seeds', type=int, default=50)
    ap.add_argument('--first-seed', type=int, default=0)
    ap.add_argument('--seed', type=int, help='run only this seed')
    ap.add_argument('--steps', type=int, default=300)
    ap.add_argument('--real-share', type=float, default=0.08, help='share of paint strokes sent as real pointer actions')
    ap.add_argument('--minimize', action='store_true')
    ap.add_argument('--stop-after', type=int, help='stop after this many failing seeds')
    ap.add_argument('--exclude', default='', help='comma-separated op kinds, tools or action ids not to generate (e.g. resize,walk)')
    ap.add_argument('--replay', metavar='FILE', help='replay (and with --minimize, minimise) a saved failing run')
    ap.add_argument('--headed', action='store_true')
    args = ap.parse_args()
    from browser import Firefox
    from fixtures import Server, temp_project
    cfg = Config(args.doc, args.steps, args.real_share, [x for x in args.exclude.split(',') if x])
    seeds = [args.seed] if args.seed is not None else list(range(args.first_seed, args.first_seed + args.seeds))
    with temp_project() as project, Server(project) as server, Firefox(headless=not args.headed) as b:
        b.base_url = server.url
        if args.replay:
            with open(args.replay, encoding='utf-8') as fh:
                saved = json.load(fh)
            cfg = Config(saved['kind'])
            f = run_ops(b, server, project, cfg, saved['ops'], saved['seed'])
            print('PASS (does not reproduce)' if f is None else f.text())
            if f is not None and args.minimize:
                ops, f = minimize(b, server, project, cfg, saved['ops'], f, saved['seed'])
                print('minimal repro:\n' + '\n'.join('  ' + d for d in f.descs))
                print('problems:\n' + '\n'.join('  ! ' + p for p in f.problems))
                print('ops = ' + json.dumps(ops))
            sys.exit(0 if f is None else 1)
        failures = fuzz(b, server, project, cfg, seeds, args.minimize, stop_after=args.stop_after, verbose=True)
    sys.exit(1 if failures else 0)


if __name__ == '__main__':
    main()
