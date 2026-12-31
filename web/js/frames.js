// Timeline operations on a Doc: frames, cels, layers, tags (animations) and playback sequences.
// Pure and DOM-free; the timeline wraps each call in history.change() so it is one undo step.
// Operations that cannot apply return false (or null) and change nothing.
//
// How tags (animations) follow frame edits:
// - Inserting a frame after frame f grows every tag that contains f, including a tag whose last
//   frame is f ("add a frame to this animation"; the timeline offers to keep it outside, see
//   keepOutside); tags after f shift right.
// - Deleting frames shrinks the tags that contain them; a tag left without frames is removed.
// - Moving frames: a tag whose frames all end up next to each other again follows them (moving a
//   whole animation, or reordering inside one); otherwise the tag stays on its frame numbers.
// - appendAnimation adds frames at the very end, outside every other tag.

import {
  insertFrame, deleteFrames, newDrawing, copyDrawing, drawingLetters,
  addLayer, uniqueLayerName, createLayer, blendRect, layerHasProposalPixels, DEFAULT_DURATION,
} from './doc.js';
import { clamp, range, intProblem } from './util.js';
import { isHalf } from './pixels.js';
import { NONE, pasted } from './specials.js';

export const MAX_DURATION = 60000;
export const MAX_NEW_FRAMES = 64; // frames one "New animation" may add
export const TAG_COLORS = ['#e0a458', '#6ca0dc', '#7fb069', '#c97b9c', '#5fb3a8', '#b48ead', '#d9655a', '#e0c158'];

const clampFrame = (doc, f) => clamp(f, 0, doc.frames.length - 1);

// ---------- frames ----------

// Inserts a frame right after `frame`. mode: 'hold' (same drawings), 'copy' (new drawings with
// the same pixels) or 'empty'. The new frame takes `frame`'s duration and joins the tags that
// contain `frame` (tagsEndingAt(frame) are the ones it extends). Returns the new frame's index.
export function addFrameAfter(doc, frame, mode = 'hold') {
  const at = frame + 1;
  const ending = tagsEndingAt(doc, frame);
  const duration = doc.frames[frame]?.duration ?? DEFAULT_DURATION;
  insertFrame(doc, at, { source: frame, mode, duration });
  for (const t of ending) t.to = at;
  return at;
}

// Tags whose last frame is `frame`: a frame added right after it grows them.
export const tagsEndingAt = (doc, frame) => doc.tags.filter((t) => t.to === frame);

// Takes frame `frame` out of the tags named in `names` that end on it (a frame just added after
// their last frame, which the user wants outside them). Returns the names it changed.
export function keepOutside(doc, frame, names) {
  const changed = [];
  for (const t of doc.tags) {
    if (names.includes(t.name) && t.to === frame && t.from < frame) {
      t.to = frame - 1;
      changed.push(t.name);
    }
  }
  return changed;
}

// Deletes frames from..to; refuses to delete every frame.
export function deleteFrameRange(doc, from, to) {
  [from, to] = [Math.min(from, to), Math.max(from, to)];
  if (from < 0 || to >= doc.frames.length || to - from + 1 >= doc.frames.length) return false;
  deleteFrames(doc, from, to);
  return true;
}

// Reorders frames: order[newIndex] = oldIndex. Cels and durations move with their frames;
// tags follow their frames when those stay contiguous, else keep their position.
function permuteFrames(doc, order) {
  const n = doc.frames.length;
  if (order.length !== n) throw new Error('permuteFrames: order has the wrong length');
  const newIndex = new Array(n);
  order.forEach((old, i) => { newIndex[old] = i; });
  doc.frames = order.map((old) => doc.frames[old]);
  for (const layer of doc.layers) {
    const cels = layer.cels;
    layer.cels = order.map((old) => cels[old]);
  }
  for (const t of doc.tags) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let f = t.from; f <= t.to; f++) {
      lo = Math.min(lo, newIndex[f]);
      hi = Math.max(hi, newIndex[f]);
    }
    if (hi - lo === t.to - t.from) {
      t.from = lo;
      t.to = hi;
    }
  }
}

// Moves frames from..to one step left (delta -1) or right (+1). Returns false at the edges.
export function moveFrameRange(doc, from, to, delta) {
  [from, to] = [Math.min(from, to), Math.max(from, to)];
  const n = doc.frames.length;
  if (delta !== -1 && delta !== 1) throw new Error('moveFrameRange: delta must be -1 or 1');
  if (from + delta < 0 || to + delta >= n) return false;
  const order = [...Array(n).keys()];
  if (delta < 0) order.splice(from - 1, to - from + 2, ...range(from, to), from - 1);
  else order.splice(from, to - from + 2, to + 1, ...range(from, to));
  permuteFrames(doc, order);
  return true;
}

export function setDurations(doc, from, to, ms) {
  const d = clamp(Math.round(Number(ms)), 1, MAX_DURATION);
  if (!Number.isFinite(d)) return false;
  let changed = false;
  for (let f = Math.min(from, to); f <= Math.max(from, to); f++) {
    if (doc.frames[f] && doc.frames[f].duration !== d) {
      doc.frames[f].duration = d;
      changed = true;
    }
  }
  return changed;
}

// ---------- cels ----------

// The drawing that toggling an empty cel brings back: the nearest drawing to its left, else the
// nearest to its right, else `fallback` (e.g. the drawing the user hid last).
export function toggleTarget(layer, frame, fallback = null) {
  for (let f = frame - 1; f >= 0; f--) if (layer.cels[f]) return layer.cels[f];
  for (let f = frame + 1; f < layer.cels.length; f++) if (layer.cels[f]) return layer.cels[f];
  return fallback;
}

// Toggles cels from..to of a layer: when any shows a drawing they all become empty, otherwise
// they get back what the previous hide of exactly these frames removed (memory = {from, to,
// cels: Map(frame -> Drawing)}), else all show toggleTarget(from, memory.last). Returns
// {shown: Drawing|null, hidden: Map(frame -> Drawing)} or null when there is nothing to show.
export function toggleCels(layer, from, to, memory = null) {
  const hidden = new Map();
  for (let f = from; f <= to; f++) if (layer.cels[f]) hidden.set(f, layer.cels[f]);
  if (hidden.size) {
    for (let f = from; f <= to; f++) layer.cels[f] = null;
    return { shown: null, hidden };
  }
  if (memory?.cels?.size && memory.from === from && memory.to === to) {
    for (let f = from; f <= to; f++) layer.cels[f] = memory.cels.get(f) ?? null;
    return { shown: [...memory.cels.values()][0], hidden };
  }
  const d = toggleTarget(layer, from, memory?.last ?? null);
  if (!d) return null;
  for (let f = from; f <= to; f++) layer.cels[f] = d;
  return { shown: d, hidden };
}

// Shows `drawing` (or nothing, null) in frames from..to. Returns false when nothing changes.
export function setCels(layer, from, to, drawing) {
  let changed = false;
  for (let f = Math.min(from, to); f <= Math.max(from, to); f++) {
    if (layer.cels[f] !== drawing) {
      layer.cels[f] = drawing;
      changed = true;
    }
  }
  return changed;
}

export function newBlankDrawing(doc, layer, frame) {
  const d = newDrawing(doc, layer);
  layer.cels[frame] = d;
  return d;
}

// Gives the cel its own copy of the drawing it shows ("make unique"). Null when empty.
export function makeUnique(doc, layer, frame) {
  const src = layer.cels[frame];
  if (!src) return null;
  const d = copyDrawing(doc, layer, src);
  layer.cels[frame] = d;
  return d;
}

export function sameAsPrevious(layer, frame) {
  if (frame <= 0 || layer.cels[frame] === layer.cels[frame - 1]) return false;
  layer.cels[frame] = layer.cels[frame - 1];
  return true;
}

// Per-frame exposure-sheet info for a layer: [{drawing, letter, start, end}] where start/end
// mark the first/last frame of a run of the same (linked) drawing. Empty cels: drawing null.
export function celRuns(layer) {
  const letters = drawingLetters(layer);
  const cels = layer.cels;
  return cels.map((d, f) => ({
    drawing: d,
    letter: d ? letters.get(d) : '',
    start: !d || cels[f - 1] !== d,
    end: !d || cels[f + 1] !== d,
  }));
}

// ---------- layers ----------

// A guide layer is never in the game: a reference layer (faded, any colors) or a layer kept out
// of the export (older files and imports). The timeline shows both as one "Guide" toggle.
export const isGuide = (layer) => !!layer && (layer.reference || !layer.exported);

// Adds an empty layer at index (named "Layer N" unless props.name is given).
export function newLayer(doc, index, props = {}) {
  const name = uniqueLayerName(doc, props.name ?? `Layer ${doc.layers.length + 1}`);
  return addLayer(doc, { ...props, name }, index);
}

// Copies a layer (above it) with its own drawings and their proposals (and its proposal layer);
// linked cels stay linked in the copy.
export function duplicateLayer(doc, index) {
  const src = doc.layers[index];
  if (!src) return null;
  const layer = createLayer(doc, {
    name: uniqueLayerName(doc, `${src.name} copy`),
    visible: src.visible, locked: false, exported: src.exported, front: src.front,
    reference: src.reference, glow: src.glow, opacity: src.opacity, proposal: src.proposal,
  });
  const copies = new Map();
  layer.cels = src.cels.map((d) => {
    if (!d) return null;
    if (!copies.has(d)) copies.set(d, copyDrawing(doc, layer, d));
    return copies.get(d);
  });
  addLayer(doc, layer, index + 1);
  return layer;
}

export function deleteLayer(doc, index) {
  if (doc.layers.length <= 1 || !doc.layers[index]) return null;
  return doc.layers.splice(index, 1)[0];
}

export function reorderLayer(doc, from, to) {
  to = clamp(to, 0, doc.layers.length - 1);
  if (from === to || !doc.layers[from]) return false;
  doc.layers.splice(to, 0, ...doc.layers.splice(from, 1));
  return true;
}

// Why a layer cannot be merged into the one below it, or '' when it can.
export function mergeDownProblem(doc, index) {
  const upper = doc.layers[index];
  const lower = doc.layers[index - 1];
  if (!upper) return 'There is no layer to merge';
  if (!lower) return `"${upper.name}" is the bottom layer — there is nothing below it to merge into`;
  if (upper.reference || lower.reference) return `Guide layers cannot be merged ("${upper.reference ? upper.name : lower.name}" is one)`;
  // Proposal pixels would end up mixed into hand-drawn ones (or lost with the upper layer).
  const proposed = [upper, lower].find(layerHasProposalPixels);
  if (proposed) return `Layers with proposal pixels cannot be merged ("${proposed.name}" has some) — merge them into its drawings or clear them first`;
  if (upper.locked || lower.locked) return `Unlock "${upper.locked ? upper.name : lower.name}" first — merging changes both layers`;
  return '';
}

// Merges layer `index` into the layer below, frame by frame. Each distinct (lower drawing,
// upper drawing) pair becomes one drawing, so linked cels stay linked; frames where the upper
// layer is empty keep the lower drawing itself. The result keeps the lower layer's name and
// settings. Where a half-transparent pixel mixes with the one under it the new color is the nearest
// one of `palette`; the special values of both stay (the upper's where both have one). Returns the
// lower layer, or null (see mergeDownProblem).
export function mergeDown(doc, index, palette = null) {
  if (mergeDownProblem(doc, index)) return null;
  const upper = doc.layers[index];
  const lower = doc.layers[index - 1];
  const W = doc.width;
  const full = { x: 0, y: 0, w: W, h: doc.height };
  const merged = new Map(); // lower drawing (or null) -> Map(upper drawing -> result)
  lower.cels = lower.cels.map((ld, f) => {
    const ud = upper.cels[f];
    if (!ud) return ld;
    if (!merged.has(ld)) merged.set(ld, new Map());
    const byUpper = merged.get(ld);
    if (!byUpper.has(ud)) {
      const px = ld ? ld.pixels.slice() : new Uint32Array(W * doc.height);
      blendRect(px, ud.pixels, W, full);
      if (palette && ld) ud.pixels.forEach((p, i) => { if (isHalf(p) && ld.pixels[i]) px[i] = palette.snap(px[i]); });
      const d = newDrawing(doc, lower, px);
      d.specials = pasted(ld?.specials ?? NONE, ud.specials, 0, 0, W, doc.height);
      byUpper.set(ud, d);
    }
    return byUpper.get(ud);
  });
  doc.layers.splice(index, 1);
  return lower;
}

// ---------- tags ----------

export function uniqueTagName(doc, base = 'anim', except = null) {
  const names = new Set(doc.tags.filter((t) => t !== except).map((t) => t.name));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base}${i}`)) return `${base}${i}`;
}

// The first color of TAG_COLORS no tag uses yet (cycling when all are taken).
function nextTagColor(doc) {
  const used = new Set(doc.tags.map((t) => (t.color ?? '').toLowerCase()));
  return TAG_COLORS.find((c) => !used.has(c)) ?? TAG_COLORS[doc.tags.length % TAG_COLORS.length];
}

// Problem with a tag name ('' when fine): names must be non-empty and unique.
export function tagNameProblem(doc, name, except = null) {
  const n = String(name ?? '').trim();
  if (!n) return 'Give the animation a name';
  if (doc.tags.some((t) => t !== except && t.name === n)) return `There already is an animation called "${n}"`;
  return '';
}

export function addTag(doc, from, to, props = {}) {
  const tag = {
    name: String(props.name ?? uniqueTagName(doc)).trim(),
    from: clampFrame(doc, Math.min(from, to)),
    to: clampFrame(doc, Math.max(from, to)),
    direction: props.direction ?? 'forward',
    loop: props.loop ?? true,
    color: props.color ?? nextTagColor(doc),
  };
  if (tagNameProblem(doc, tag.name)) return null;
  doc.tags.push(tag);
  return tag;
}

export function removeTag(doc, tag) {
  const i = doc.tags.indexOf(tag);
  if (i < 0) return false;
  doc.tags.splice(i, 1);
  return true;
}

// Problem with an animation's frame range ('' when fine): from..to are 0-based frame indices
// typed as 1-based frame numbers, so the messages count from 1.
export function tagRangeProblem(doc, from, to) {
  const n = doc.frames.length;
  const bad = intProblem(String(from + 1), 1, n, 'The first frame') || intProblem(String(to + 1), 1, n, 'The last frame');
  if (bad) return bad;
  if (to < from) return 'The last frame comes before the first one';
  return '';
}

// Why "New animation" with these settings cannot be made ('' when it can).
export function newAnimationProblem(doc, { name, count, duration }) {
  return tagNameProblem(doc, name)
    || intProblem(String(count ?? ''), 1, MAX_NEW_FRAMES, 'The number of frames')
    || intProblem(String(duration ?? ''), 1, MAX_DURATION, 'The duration');
}

// A new animation of `count` frames added after the last frame, outside every other animation.
// The new frames start linked to the drawings of frame `source` (default: the last
// frame), so the character stays as it was until it is painted over. Returns the tag, or null
// (see newAnimationProblem).
export function appendAnimation(doc, { name, count = 2, duration = DEFAULT_DURATION, source = doc.frames.length - 1, direction, loop, color } = {}) {
  name = String(name ?? '').trim();
  if (newAnimationProblem(doc, { name, count, duration })) return null;
  const from = doc.frames.length;
  for (let i = 0; i < count; i++) insertFrame(doc, from + i, { source, mode: 'hold', duration });
  return addTag(doc, from, from + count - 1, { name, direction, loop, color });
}

// The animation to play for a frame: `preferred` if it contains the frame, else the shortest
// tag containing it, else null (= all frames).
export function tagAt(doc, frame, preferred = null) {
  if (preferred && doc.tags.includes(preferred) && preferred.from <= frame && frame <= preferred.to) return preferred;
  let best = null;
  for (const t of doc.tags) {
    if (t.from <= frame && frame <= t.to && (!best || t.to - t.from < best.to - best.from)) best = t;
  }
  return best;
}

// Stacks overlapping tags into lanes: returns [lane index per tag] and the lane count.
export function tagLanes(tags) {
  const order = tags.map((t, i) => i).sort((a, b) => tags[a].from - tags[b].from || tags[a].to - tags[b].to);
  const laneEnds = [];
  const lanes = new Array(tags.length);
  for (const i of order) {
    let lane = laneEnds.findIndex((end) => end < tags[i].from);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = tags[i].to;
    lanes[i] = lane;
  }
  return { lanes, count: laneEnds.length };
}

// ---------- playback ----------

// Frame order of one pass through a tag (null = every frame, forward, looping), matching the
// Godot export: reverse plays to..from, pingpong plays from..to then to-1..from+1.
export function playSequence(doc, tag = null) {
  if (!tag) return { frames: range(0, doc.frames.length - 1), loop: true };
  const from = clampFrame(doc, tag.from);
  const to = clampFrame(doc, tag.to);
  let frames = range(from, to);
  if (tag.direction === 'reverse') frames.reverse();
  else if (tag.direction === 'pingpong') frames = frames.concat(frames.slice(1, -1).reverse());
  return { frames, loop: tag.loop !== false };
}

// Steps through a play sequence by accumulated time (no drift): advance(ms) returns the frame to
// show. A sequence that does not loop stops on its last frame (done = true).
export class Player {
  constructor(frames, durations, startFrame = null) {
    this.frames = frames;
    this.durations = durations; // ms per frame index
    this.loop = true;
    const i = startFrame == null ? 0 : frames.indexOf(startFrame);
    this.pos = Math.max(0, i);
    this.acc = 0;
    this.done = false;
  }

  static for(doc, tag, startFrame = null) {
    const seq = playSequence(doc, tag);
    const p = new Player(seq.frames, doc.frames.map((f) => f.duration), startFrame);
    p.loop = seq.loop;
    return p;
  }

  get frame() { return this.frames[this.pos]; }

  advance(ms) {
    if (this.done || !this.frames.length) return this.frame;
    this.acc += ms;
    for (let guard = 0; guard < 10000; guard++) {
      const d = Math.max(1, this.durations[this.frame] ?? DEFAULT_DURATION);
      if (this.acc < d) break;
      if (this.pos + 1 >= this.frames.length && !this.loop) {
        this.done = true;
        this.acc = 0;
        break;
      }
      this.acc -= d;
      this.pos = (this.pos + 1) % this.frames.length;
    }
    return this.frame;
  }
}

// Total ms of one pass through a play sequence.
export function sequenceDuration(doc, frames) {
  return frames.reduce((s, f) => s + (doc.frames[f]?.duration ?? DEFAULT_DURATION), 0);
}
