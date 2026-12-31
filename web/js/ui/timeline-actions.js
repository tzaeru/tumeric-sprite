// Timeline commands: every layer / frame / cel / animation operation as one undoable history
// step with a clear label and status message, the keyboard shortcuts that run them, and
// playback (Enter). The timeline view (timeline.js) and its menus call these; nothing here
// touches the DOM except requestAnimationFrame for playback and the toasts (ui/toast.js).
//
// Wording: the UI never says "cel" (internal name for one layer in one frame): it says "this
// frame", and drawings shown in several frames are "linked". A layer's proposal layer (machine-
// made pixels, see proposal.js) is "the proposal of <layer>"; merging mixes it into the drawing
// for good, while In game keeps the two apart and flattens them only in the exported image.
//
// Emits 'animation' (tag name, or null = all frames) on the editor when the user picks an
// animation (clicks its bar, creates it) or starts playing one: the preview panel follows it.

import * as shortcuts from '../shortcuts.js';
import * as F from '../frames.js';
import { drawingLetter, drawingUsage, formatFrameList, layerDrawings, layerProposals } from '../doc.js';
import * as P from '../proposal.js';
import { strokeActive, layerProblem } from '../tools/index.js';
import { hasSelection, drop as dropFloating } from '../selection.js';
import { toast } from './toast.js';
import { clamp, plural, capitalize } from '../util.js';

let ed = null;
let hooks = {}; // {layerAdded(index, historyEntry)}: the sheet opens the new layer's name field
// What the last hide removed per layer: {from, to, cels: Map(frame -> Drawing), last, w, h}, so
// T on the same frames restores exactly those drawings (and can refill an otherwise empty row).
// Forgotten when another doc loads or every drawing is rewritten (canvas size, whole-sprite
// flips and turns: 'all-pixels'): those change only the drawings some cel shows, so a remembered
// one would come back with the old size or orientation.
let lastHidden = new WeakMap();
const remember = (layer, from, to, cels) => {
  if (cels.size) lastHidden.set(layer, { from, to, cels, last: [...cels.values()].at(-1), w: ed.doc.width, h: ed.doc.height });
};
function hiddenMemory(layer) {
  const m = lastHidden.get(layer);
  return m && m.w === ed.doc.width && m.h === ed.doc.height ? m : null;
}

// Tag the user picked in the timeline (by name; history replaces tag objects on undo).
let preferredTag = null;

export const framesLabel = (from, to) => (from === to ? `frame ${from + 1}` : `frames ${from + 1}-${to + 1}`);

// ---------- helpers ----------

// The frames an operation applies to: the selected range when the current frame is in it.
export function frameRange() {
  const { from, to } = ed.frameSel;
  if (to > from && ed.frame >= from && ed.frame <= to) return { from, to };
  return { from: ed.frame, to: ed.frame };
}

function ready() {
  return !!ed?.doc && !strokeActive();
}

function change(label, fn, opts) {
  if (!ready()) return false;
  return ed.history.change(label, fn, opts);
}

function editable(layer) {
  if (!layer) return false;
  if (layer.locked) {
    ed.status(`Layer "${layer.name}" is locked — click its padlock to unlock it first`, 'warn');
    return false;
  }
  return true;
}

export function getPreferredTag() {
  return ed.doc?.tags.find((t) => t.name === preferredTag) ?? null;
}

function setPreferredTag(tag) {
  preferredTag = tag?.name ?? null;
}

// The history entry the change() in fn recorded, or null when it recorded nothing.
function recorded(fn) {
  const n = ed.history.position;
  fn();
  return ed.history.position > n ? ed.history.undoStack.at(-1) : null;
}

// Runs fn inside `entry` when that is still the newest undo step (a follow-up that belongs to
// the same edit: naming a new layer, keeping a new frame out of an animation), else as its own.
function changeOrAmend(entry, label, fn) {
  if (entry && ed.history.isNewest(entry)) {
    if (!ready()) return false;
    ed.history.amend(entry, fn);
    return true;
  }
  return change(label, fn);
}

// ---------- layers ----------

export function addLayer() {
  if (!ready()) return null;
  const at = ed.layer + 1;
  let layer;
  const entry = recorded(() => change('New layer', () => { layer = F.newLayer(ed.doc, at); }));
  ed.setLayer(at);
  ed.status(`New layer "${layer.name}" — type its name, Enter keeps it`);
  hooks.layerAdded?.(at, entry);
  return layer;
}

export function duplicateLayer(index = ed.layer) {
  const src = ed.doc?.layers[index];
  if (!src || !ready()) return;
  let layer;
  change('Duplicate layer', () => { layer = F.duplicateLayer(ed.doc, index); });
  if (!layer) return;
  ed.setLayer(index + 1);
  ed.status(`Duplicated "${src.name}" as "${layer.name}" (with its own drawings)`);
}

export function deleteLayer(index = ed.layer) {
  const layer = ed.doc?.layers[index];
  if (!layer || !ready()) return;
  if (!editable(layer)) return; // locked layers "cannot be changed": not deleted either
  if (ed.doc.layers.length <= 1) {
    ed.status('A sprite needs at least one layer', 'warn');
    return;
  }
  change('Delete layer', () => (F.deleteLayer(ed.doc, index) ? undefined : false));
  ed.setLayer(Math.max(0, index - 1));
  ed.status(`Deleted layer "${layer.name}" — Ctrl+Z brings it back`);
}

export function mergeDown(index = ed.layer) {
  if (!ready()) return;
  const problem = F.mergeDownProblem(ed.doc, index);
  if (problem) {
    ed.status(problem, 'warn');
    return;
  }
  const upper = ed.doc.layers[index];
  const lower = ed.doc.layers[index - 1];
  change('Merge down', () => { F.mergeDown(ed.doc, index, ed.palette); });
  ed.setLayer(index - 1);
  ed.status(`Merged "${upper.name}" into "${lower.name}"`);
}

// entry: the "New layer" step this name belongs to (naming a layer right after adding it is
// part of adding it: one undo removes both).
export function renameLayer(index, name, entry = null) {
  const layer = ed.doc?.layers[index];
  const n = String(name ?? '').trim();
  if (!layer || !n || n === layer.name || !ready()) return false;
  changeOrAmend(entry, 'Rename layer', () => { layer.name = n; });
  return true;
}

export function moveLayer(from, to) {
  const layer = ed.doc?.layers[from];
  if (!layer || !ready()) return;
  const done = change('Move layer', () => F.reorderLayer(ed.doc, from, to) || false);
  if (done === false) return;
  ed.setLayer(ed.doc.layers.indexOf(layer));
}

const PROP_LABELS = {
  visible: (v) => (v ? 'Show layer' : 'Hide layer'),
  locked: (v) => (v ? 'Lock layer' : 'Unlock layer'),
  exported: (v) => (v ? 'Export layer' : 'Keep layer out of the game'),
  reference: (v) => (v ? 'Make guide layer' : 'Make normal layer'),
};

// The eye: hiding only helps you see; a hidden layer is still in the game unless it is a guide.
export function visibilityNote(layer) {
  if (layer.glow && layer.exported) return 'it still shines in the game — hiding only helps you see';
  return F.isGuide(layer) ? 'a guide layer, never in the game' : 'still in the game — hiding only helps you see';
}

export function setLayerProp(index, prop, value) {
  const layer = ed.doc?.layers[index];
  if (!layer || layer[prop] === value || !ready()) return;
  if (prop === 'reference' && !value) {
    makeNormal(layer, false);
    return;
  }
  change(PROP_LABELS[prop]?.(value) ?? `Layer ${prop}`, () => { layer[prop] = value; });
  const msg = {
    visible: value ? `"${layer.name}" shown` : `"${layer.name}" hidden (${visibilityNote(layer)})`,
    locked: value ? `"${layer.name}" locked` : `"${layer.name}" unlocked — you can paint on it`,
    exported: value ? `"${layer.name}" is in the game again` : `"${layer.name}" is a guide layer now: never in the game`,
    reference: value ? `"${layer.name}" is a guide layer: shown faded, any colors, never in the game` : '',
  }[prop];
  if (msg) ed.status(msg);
}

// Guide on: the layer becomes a reference layer, shown faded (a fully opaque one drops to 50 %,
// as an imported guide does), with any colors, never in the game. Guide off: a normal layer in
// the game (see makeNormal). One undo step either way.
export function setGuide(index, on) {
  const layer = ed.doc?.layers[index];
  if (!layer || F.isGuide(layer) === on || !ready()) return;
  if (!on) {
    makeNormal(layer, true);
    return;
  }
  change('Make guide layer', () => {
    layer.reference = true;
    if (layer.opacity === 255) layer.opacity = 128;
  });
  ed.status(`"${layer.name}" is a guide layer: shown faded, any colors, never in the game`);
}

export const toggleGuide = (index) => setGuide(index, !F.isGuide(ed.doc?.layers[index]));

// The Light layer: a guide layer (at most one per sprite) whose opaque pixels are where a room keeps
// its colors in any mood. The export writes it as the room's light.png; Moods… previews it. Off: it
// stays a plain guide layer.
export function setLight(index, on) {
  const layer = ed.doc?.layers[index];
  if (!layer || !!layer.light === on || !ready()) return;
  change(on ? 'Make Light layer' : 'Light layer off', () => {
    for (const l of ed.doc.layers) l.light = false;
    layer.light = on;
    if (on) layer.glow = false;
    if (on && !layer.reference) {
      layer.reference = true;
      if (layer.opacity === 255) layer.opacity = 128;
    }
  });
  ed.status(on ? `"${layer.name}" is the Light layer: where it is drawn the room keeps its colors in a mood (never in the room's sheets)`
    : `"${layer.name}" is a plain guide layer again`);
}

// A Glow layer: a guide layer whose pixels shine by themselves in the game. The export writes them as
// a strip of their own beside the picture (name@4.glow.png). Off: it stays a plain guide layer.
export function setGlow(index, on) {
  const layer = ed.doc?.layers[index];
  if (!layer || !!layer.glow === on || !ready()) return;
  change(on ? 'Make Glow layer' : 'Glow layer off', () => {
    layer.glow = on;
    if (!on) return;
    layer.light = false;
    layer.exported = true;
    layer.reference = true;
    if (layer.opacity === 255) layer.opacity = 128;
  });
  ed.status(on ? `"${layer.name}" is a Glow layer: what is drawn on it shines by itself in the game`
    : `"${layer.name}" is a plain guide layer again`);
}

// A guide layer may hold any color; a normal layer only palette colors, at any opacity (what painting,
// pasting and importing into one give, and what the game export expects). So its drawings snap
// to the palette, as an image imported as a normal layer does: one undo step with the switch.
// toGame: also put it back into the game export (the Guide toggle; the old "reference" prop
// alone leaves the export flag as it is).
function makeNormal(layer, toGame) {
  const drawings = layer.reference ? [...layerDrawings(layer), ...layerProposals(layer)] : [];
  let n = 0;
  change('Make normal layer', () => {
    layer.reference = false;
    layer.light = false;
    layer.glow = false;
    if (toGame) layer.exported = true;
    for (const d of drawings) {
      const px = d.pixels;
      for (let i = 0; i < px.length; i++) {
        const p = px[i];
        if (!p) continue;
        const c = ed.palette.snap(p);
        if (c !== p) { px[i] = c; n++; }
      }
    }
  }, { pixels: drawings });
  lastHidden.delete(layer); // a remembered drawing would come back unsnapped
  const where = layer.exported ? 'a normal layer, in the game' : 'a normal layer (still kept out of the game)';
  ed.status(`"${layer.name}" is ${where}${n ? ` — ${plural(n, 'pixel')} snapped to the palette (Ctrl+Z undoes)` : ''}`);
}

export const toggleLayerProp = (index, prop) => {
  const layer = ed.doc?.layers[index];
  if (layer) setLayerProp(index, prop, !layer[prop]);
};

// Opacity of a guide layer; `from` is the value before a slider drag started.
export function setOpacity(index, value, from = null) {
  const layer = ed.doc?.layers[index];
  if (!layer) return;
  const v = clamp(Math.round(value), 0, 255);
  if (from != null) layer.opacity = from;
  if (layer.opacity === v) return;
  change('Layer opacity', () => { layer.opacity = v; });
}

// ---------- frames ----------

const MODE_LABELS = {
  hold: ['New frame', 'is linked to the previous one (same drawings)'],
  copy: ['Duplicate frame', 'has its own copies of the drawings — edit them freely'],
  empty: ['New empty frame', 'is empty'],
};

const quoteNames = (names) => names.map((n) => `"${n}"`).join(', ');
const tagsAt = (f) => ed.doc.tags.filter((t) => t.from <= f && f <= t.to).map((t) => t.name);

// A frame added right after an animation's last frame joins that animation (that is how one is
// built frame by frame); a toast says so and offers to keep the frame outside it instead.
export function newFrame(mode = 'hold') {
  if (!ready()) return;
  const [label, what] = MODE_LABELS[mode];
  const src = ed.frame;
  const grows = F.tagsEndingAt(ed.doc, src).map((t) => t.name);
  let at;
  const entry = recorded(() => change(label, () => { at = F.addFrameAfter(ed.doc, src, mode); }));
  if (at == null) return;
  ed.setFrame(at);
  ed.setFrameSel(at);
  const tags = tagsAt(at);
  ed.status(`Frame ${at + 1} ${what}${tags.length ? ` · part of ${quoteNames(tags)}` : ''}`);
  if (grows.length) {
    toast(`Frame ${at + 1} added to ${quoteNames(grows)}`, {
      id: 'frame-added',
      action: { label: 'Keep it outside', run: () => keepFrameOutside(at, grows, entry) },
    });
  }
}

// The toast's action: takes the new frame `at` back out of the animations it joined (part of the
// same undo step while nothing else happened in between).
function keepFrameOutside(at, names, entry = null) {
  if (!ed.doc || (entry && !ed.history.undoStack.includes(entry))) {
    ed.status('That new frame is gone already (undone)');
    return false;
  }
  let changed = [];
  const ok = changeOrAmend(entry, `Keep frame ${at + 1} outside the animation`, () => {
    changed = F.keepOutside(ed.doc, at, names);
    return changed.length ? undefined : false;
  });
  if (ok === false || !changed.length) {
    ed.status(`Frame ${at + 1} is not the last frame of ${quoteNames(names)} any more — nothing changed`);
    return false;
  }
  if (ed.playing) refreshPlayback();
  const still = tagsAt(at);
  ed.status(`Frame ${at + 1} is outside ${quoteNames(changed)}${still.length ? ` (still part of ${quoteNames(still)})` : ' — it is in no animation now'}`);
  return true;
}

export function deleteFrames() {
  if (!ready()) return;
  const { from, to } = frameRange();
  if (to - from + 1 >= ed.doc.frames.length) {
    ed.status('A sprite needs at least one frame', 'warn');
    return;
  }
  change(from === to ? 'Delete frame' : 'Delete frames', () => F.deleteFrameRange(ed.doc, from, to) || false);
  const f = Math.min(from, ed.doc.frames.length - 1);
  ed.setFrame(f);
  ed.setFrameSel(f);
  ed.status(`Deleted ${framesLabel(from, to)} — Ctrl+Z brings ${from === to ? 'it' : 'them'} back`);
}

export function moveFrames(delta) {
  if (!ready()) return;
  const { from, to } = frameRange();
  const ok = change(delta < 0 ? 'Move frames left' : 'Move frames right', () => F.moveFrameRange(ed.doc, from, to, delta) || false);
  if (ok === false) {
    ed.status(delta < 0 ? 'Already the first frame' : 'Already the last frame');
    return;
  }
  ed.setFrame(ed.frame + delta);
  ed.setFrameSel(from + delta, to + delta);
}

export function setDuration(from, to, ms) {
  const ok = change(from === to ? 'Frame duration' : 'Frame durations', () => F.setDurations(ed.doc, from, to, ms) || false);
  if (ok !== false) ed.status(`${capitalize(framesLabel(from, to))}: ${ed.doc.frames[from].duration} ms`);
}

// The duration the frames from..to share, or null when they differ.
export function sharedDuration(from, to) {
  const frames = ed.doc?.frames.slice(from, to + 1) ?? [];
  const d = frames[0]?.duration;
  return frames.length && frames.every((f) => f.duration === d) ? d : null;
}

// ---------- cels ----------

function celTarget(layerIndex, frame) {
  const layer = ed.doc?.layers[layerIndex ?? ed.layer];
  const f = frame ?? ed.frame;
  const sel = frameRange();
  const range = frame == null || (f >= sel.from && f <= sel.to) ? sel : { from: f, to: f };
  return { layer, ...range };
}

export function toggleCel(layerIndex, frame) {
  if (!ready()) return;
  const { layer, from, to } = celTarget(layerIndex, frame);
  if (!editable(layer)) return;
  let res = null;
  change('Layer in this frame on/off', () => {
    res = F.toggleCels(layer, from, to, hiddenMemory(layer));
    return res ? undefined : false;
  });
  if (!res) {
    ed.status(`"${layer.name}" has no drawing yet — paint in this frame to make one`, 'warn');
    return;
  }
  remember(layer, from, to, res.hidden);
  ed.status(res.shown
    ? `"${layer.name}" shows drawing ${drawingLetter(layer, res.shown)} in ${framesLabel(from, to)}`
    : `"${layer.name}" hidden in ${framesLabel(from, to)} (T shows it again)`);
}

export function emptyCel(layerIndex, frame) {
  if (!ready()) return false;
  const { layer, from, to } = celTarget(layerIndex, frame);
  if (!editable(layer)) return true;
  const shown = new Map();
  for (let f = from; f <= to; f++) if (layer.cels[f]) shown.set(f, layer.cels[f]);
  const ok = change(from === to ? 'Empty this frame' : 'Empty these frames', () => F.setCels(layer, from, to, null) || false);
  if (ok === false) {
    ed.status(`Nothing to remove: "${layer.name}" is already empty in ${framesLabel(from, to)}`);
    return true;
  }
  remember(layer, from, to, shown);
  ed.status(`"${layer.name}" emptied in ${framesLabel(from, to)} (T shows the drawing again)`);
  return true;
}

// Drawing letters follow first appearance, so they are read again after a change for messages.
export function showDrawing(layerIndex, frame, drawing) {
  if (!ready()) return;
  const { layer, from, to } = celTarget(layerIndex, frame);
  if (!editable(layer)) return;
  const ok = change(`Show drawing ${drawingLetter(layer, drawing)}`, () => F.setCels(layer, from, to, drawing) || false);
  if (ok !== false) ed.status(`"${layer.name}" shows drawing ${drawingLetter(layer, drawing)} in ${framesLabel(from, to)}`);
}

// Drag along a row: expose `drawing` in frames from..to.
export function expose(layerIndex, from, to, drawing) {
  if (!ready()) return;
  const layer = ed.doc.layers[layerIndex];
  if (!editable(layer)) return;
  [from, to] = [Math.min(from, to), Math.max(from, to)];
  const ok = change(`Link drawing ${drawingLetter(layer, drawing)}`, () => F.setCels(layer, from, to, drawing) || false);
  if (ok !== false) ed.status(`Drawing ${drawingLetter(layer, drawing)} linked in ${framesLabel(from, to)} of "${layer.name}" — painting it changes all of them`);
}

export function makeUnique(layerIndex = ed.layer, frame = ed.frame) {
  if (!ready()) return;
  const layer = ed.doc.layers[layerIndex];
  if (!editable(layer)) return;
  const src = layer.cels[frame];
  if (!src) {
    ed.status('The layer is empty in this frame — there is nothing to unlink', 'warn');
    return;
  }
  if (drawingUsage(layer, src).length < 2) {
    ed.status(`Drawing ${drawingLetter(layer, src)} is shown only in frame ${frame + 1} — it is not linked to any other frame`);
    return;
  }
  let d;
  change('Unlink frame', () => { d = F.makeUnique(ed.doc, layer, frame); });
  if (!d) return;
  ed.status(`Frame ${frame + 1} is unlinked: its own drawing ${drawingLetter(layer, d)} (a copy) — edits stay in this frame`);
}

export function newBlankDrawing(layerIndex = ed.layer, frame = ed.frame) {
  if (!ready()) return;
  const layer = ed.doc.layers[layerIndex];
  if (!editable(layer)) return;
  let d;
  change('New blank drawing', () => { d = F.newBlankDrawing(ed.doc, layer, frame); });
  ed.status(`New blank drawing ${drawingLetter(layer, d)} in frame ${frame + 1} of "${layer.name}" — paint to fill it`);
}

export function sameAsPrevious(layerIndex = ed.layer, frame = ed.frame) {
  if (!ready()) return;
  const layer = ed.doc.layers[layerIndex];
  if (!editable(layer)) return;
  const ok = change('Link to previous frame', () => F.sameAsPrevious(layer, frame) || false);
  if (ok !== false) ed.status(`Frame ${frame + 1} of "${layer.name}" is linked to the previous frame's drawing`);
}

// "Drawing B · shown in frames 2-4" for the current cel, plus a warning flag when it is linked
// (on the proposal side too: the proposal follows its drawing into every frame that shows it).
export function celInfo() {
  const layer = ed.currentLayer();
  const d = ed.currentCel();
  if (!layer || !d) return null;
  const usage = drawingUsage(layer, d);
  return { letter: drawingLetter(layer, d), frames: formatFrameList(usage), linked: usage.length > 1, side: ed.side };
}

// ---------- proposal layers ----------

const proposalOf = (layer) => `the proposal of "${layer.name}"`;

// "Add proposal layer": an empty proposal layer under the layer's row, made the current side.
export function addProposalLayer(index = ed.layer) {
  const layer = ed.doc?.layers[index];
  if (!layer || !ready()) return false;
  if (layer.proposal) {
    ed.setLayer(index, 'proposal');
    return false;
  }
  if (!P.canHaveProposal(layer)) {
    ed.status(`"${layer.name}" is a guide layer — guide layers have no proposal layer`, 'warn');
    return false;
  }
  if (!editable(layer)) return false;
  change('Add proposal layer', () => P.addProposalLayer(layer) || false);
  ed.setLayer(index, 'proposal');
  ed.status(`"${layer.name}" has a proposal layer: machine-made pixels go there, apart from the hand-drawn ones (not in the game until you turn In game on)`);
  return true;
}

// "Delete proposal layer": the proposal layer and every proposal pixel of the layer.
export function deleteProposalLayer(index = ed.layer) {
  const layer = ed.doc?.layers[index];
  if (!layer?.proposal || !ready() || !editable(layer)) return false;
  change('Delete proposal layer', () => P.removeProposalLayer(layer) || false);
  lastHidden.delete(layer); // a drawing it brings back would bring its proposal back too
  ed.status(`Deleted ${proposalOf(layer)} — Ctrl+Z brings it back`);
  return true;
}

const PROPOSAL_LABELS = {
  visible: (v) => (v ? 'Show proposal' : 'Hide proposal'),
  inGame: (v) => (v ? 'Proposal in the game' : 'Proposal out of the game'),
};

// The proposal layer's eye (visible) or its In game switch (inGame).
export function setProposalProp(index, prop, value) {
  const layer = ed.doc?.layers[index];
  const p = layer?.proposal;
  if (!p || !(prop in PROPOSAL_LABELS) || p[prop] === !!value || !ready()) return false;
  if (prop === 'inGame' && value && F.isGuide(layer)) {
    ed.status(`"${layer.name}" is a guide layer, never in the game — its proposal cannot be either`, 'warn');
    return false;
  }
  change(PROPOSAL_LABELS[prop](!!value), () => { layer.proposal = { ...layer.proposal, [prop]: !!value }; });
  ed.status({
    visible: value ? `${capitalize(proposalOf(layer))} is shown` : `${capitalize(proposalOf(layer))} is hidden (its In game setting stays as it is)`,
    inGame: value
      ? `${capitalize(proposalOf(layer))} goes into the game: the export flattens it over the drawings (here they stay apart)`
      : `${capitalize(proposalOf(layer))} stays out of the game: the export has the hand-drawn pixels only`,
  }[prop]);
  return true;
}

export const toggleProposalProp = (index, prop) => {
  const p = ed.doc?.layers[index]?.proposal;
  return p ? setProposalProp(index, prop, !p[prop]) : false;
};

// The pixels an operation on the proposal of (index, frame) may be limited to: the selection,
// when the user is right there.
const selectionMask = (index, frame) => (index === ed.layer && frame === ed.frame ? ed.selection?.mask ?? null : null);

// "Merge into drawing": the proposal pixels of the drawing shown in frame `frame` (the selected
// ones, when there is a selection) go into its hand-drawn pixels for good. One undo step.
export function mergeProposal(index = ed.layer, frame = ed.frame) {
  const layer = ed.doc?.layers[index];
  if (!layer || !ready()) return false;
  const problem = layerProblem(layer, 'merge its proposal', 'proposal', ed);
  if (problem) {
    ed.status(problem, 'warn');
    return false;
  }
  dropFloating();
  const letter = drawingLetter(layer, layer.cels[frame]);
  const res = P.mergeProposal(ed, index, frame, { mask: selectionMask(index, frame) });
  if (res.problem) {
    ed.status(res.problem, 'warn');
    return false;
  }
  const usage = drawingUsage(layer, res.drawing);
  const where = usage.length > 1 ? ` (shown in frames ${formatFrameList(usage)})` : '';
  ed.status(`Merged ${plural(res.count, 'proposal pixel')} into drawing ${letter}${where} of "${layer.name}" — they are part of the drawing now (Ctrl+Z undoes)`);
  return true;
}

// "Clear proposal in this drawing": every proposal pixel of the drawing in frame `frame` (only
// the selected ones with selected = true and a selection). One undo step.
export function clearProposal(index = ed.layer, frame = ed.frame, { selected = false } = {}) {
  const layer = ed.doc?.layers[index];
  if (!layer || !ready() || !editable(layer)) return false;
  dropFloating();
  const letter = drawingLetter(layer, layer.cels[frame]);
  const res = P.clearProposal(ed, index, frame, { mask: selected ? selectionMask(index, frame) : null });
  if (res.problem) {
    ed.status(res.problem, 'warn');
    return false;
  }
  ed.status(`Cleared the proposal of drawing ${letter} of "${layer.name}" (Ctrl+Z brings it back)`);
  return true;
}

// The timeline bar's Proposals toggle: every proposal shown or hidden (only in the editor).
export function toggleShowProposals() {
  ed.setShowProposals(!ed.showProposals);
  ed.status(ed.showProposals ? 'Proposals shown (each one also has its own eye)' : 'Proposals hidden — the canvas shows the hand-drawn pixels only (the game export is not affected)');
}

// ---------- animations (tags) ----------

// The user picked an animation (or all frames, null): the preview panel shows it.
function announce(tag) {
  ed.emit('animation', tag?.name ?? null);
}

// A new animation over frames from..to (the selected frames). Returns an error message or null.
export function newTag(from, to, name) {
  if (!ready()) return 'Finish the stroke first';
  const problem = F.tagNameProblem(ed.doc, name);
  if (problem) return problem;
  let tag;
  change('New animation', () => { tag = F.addTag(ed.doc, from, to, { name: name.trim() }); return tag ? undefined : false; });
  setPreferredTag(tag);
  announce(tag);
  ed.status(`Animation "${tag.name}": ${framesLabel(tag.from, tag.to)} — double-click its bar to edit, Enter plays it`);
  return null;
}

// A new animation of new frames after the last one, outside every other animation (e.g. a blink
// next to "idle"): opts {name, count, duration}. The frames start as linked copies of the last
// frame's drawings and get selected. One undo step. Returns an error message or null.
export function newAnimation(opts) {
  if (!ready()) return 'Finish the stroke first';
  const problem = F.newAnimationProblem(ed.doc, opts);
  if (problem) return problem;
  const last = ed.doc.frames.length - 1;
  let tag;
  change('New animation', () => {
    tag = F.appendAnimation(ed.doc, { ...opts, count: Number(opts.count), duration: Number(opts.duration) });
    return tag ? undefined : false;
  });
  if (!tag) return 'Could not add the animation';
  if (ed.playing) stop();
  setPreferredTag(tag);
  ed.setFrame(tag.from);
  ed.setFrameSel(tag.from, tag.to);
  announce(tag);
  ed.status(`Animation "${tag.name}": new ${framesLabel(tag.from, tag.to)}, linked to frame ${last + 1} — paint over them (${shortcuts.keysLabel('cel.unique')} unlinks a frame)`);
  return null;
}

// The animation editor applies changes live. Between beginTagEdit(index) and endTagEdit(edit)
// they are one undo step; endTagEdit(edit, true) (Esc) puts the animation back as it was.
let tagEdit = null; // {index, entry: history entry or null, before: JSON of the tags}
const tagsJson = () => JSON.stringify(ed.doc?.tags ?? []);

export function beginTagEdit(index) {
  if (tagEdit) endTagEdit(tagEdit);
  tagEdit = { index, entry: null, before: tagsJson() };
  return tagEdit;
}

export function endTagEdit(edit, cancel = false) {
  if (!edit || edit !== tagEdit) return;
  const t = tagEdit;
  tagEdit = null;
  if (!t.entry) return;
  const same = tagsJson() === t.before;
  if ((cancel || same) && ed.history.discard(t.entry)) {
    if (ed.playing) refreshPlayback();
    if (cancel && !same) ed.status('Animation changes cancelled');
  }
}

// patch: {name, direction, loop, color, from, to}. Returns an error message or null.
export function updateTag(index, patch) {
  const tag = ed.doc?.tags[index];
  if (!tag) return 'That animation no longer exists';
  if (!ready()) return 'Finish the stroke first';
  if (patch.from != null || patch.to != null) {
    const problem = F.tagRangeProblem(ed.doc, patch.from ?? tag.from, patch.to ?? tag.to);
    if (problem) return problem;
  }
  if (patch.name != null) {
    patch = { ...patch, name: String(patch.name).trim() };
    if (patch.name === tag.name) delete patch.name;
    else {
      const problem = F.tagNameProblem(ed.doc, patch.name, tag);
      if (problem) return problem;
    }
  }
  const keys = Object.keys(patch).filter((k) => tag[k] !== patch[k]);
  if (!keys.length) return null;
  const label = keys.every((k) => k === 'from' || k === 'to') ? 'Animation frames' : keys.length > 1 ? 'Edit animation' : {
    name: 'Rename animation', direction: 'Animation direction', loop: 'Animation loop', color: 'Animation color',
  }[keys[0]] ?? 'Edit animation';
  const wasPreferred = preferredTag === tag.name;
  const apply = () => { for (const k of keys) ed.doc.tags[index][k] = patch[k]; };
  const t = tagEdit?.index === index ? tagEdit : null;
  if (t?.entry && ed.history.amend(t.entry, apply) !== false) {
    if (t.entry.label !== label) t.entry.label = 'Edit animation';
  } else {
    const entry = recorded(() => change(label, apply));
    if (t && entry) t.entry = entry;
  }
  if (wasPreferred) preferredTag = ed.doc.tags[index].name;
  if (ed.playing) refreshPlayback();
  return null;
}

export function deleteTag(index) {
  const tag = ed.doc?.tags[index];
  if (!tag || !ready()) return;
  change('Delete animation', () => F.removeTag(ed.doc, tag));
  ed.status(`Deleted animation "${tag.name}" (its frames stay) — Ctrl+Z brings it back`);
}

export function selectTag(index) {
  const tag = ed.doc?.tags[index];
  if (!tag) return;
  setPreferredTag(tag);
  if (ed.frame < tag.from || ed.frame > tag.to) ed.setFrame(tag.from);
  ed.setFrameSel(tag.from, tag.to);
  if (ed.playing) refreshPlayback(true);
  announce(tag);
}

// ---------- playback ----------

let player = null;
let playingTag = null; // name or null (all frames)
let raf = 0;
let last = 0;

export const playingTagName = () => playingTag;

export function play() {
  if (!ready() || ed.playing) return;
  const tag = F.tagAt(ed.doc, ed.frame, getPreferredTag());
  playingTag = tag?.name ?? null;
  player = F.Player.for(ed.doc, tag, ed.frame);
  ed.setPlaying(true);
  ed.setFrame(player.frame);
  last = performance.now();
  raf = requestAnimationFrame(tick);
  announce(tag);
  ed.status(`Playing ${tag ? `"${tag.name}"` : 'all frames'} — Enter stops`);
}

function tick(now) {
  raf = 0;
  if (!ed.playing || !player) return;
  const dt = clamp(now - last, 0, 1000);
  last = now;
  ed.setFrame(player.advance(dt));
  if (player.done) {
    stop();
    return;
  }
  raf = requestAnimationFrame(tick);
}

export function stop() {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  player = null;
  ed.setPlaying(false);
}

// After a structural change while playing: rebuild the sequence, keep the current frame.
function refreshPlayback(restart = false) {
  if (!ed.playing || !ed.doc) return;
  const tag = restart ? F.tagAt(ed.doc, ed.frame, getPreferredTag()) : ed.doc.tags.find((t) => t.name === playingTag) ?? null;
  playingTag = tag?.name ?? null;
  const p = F.Player.for(ed.doc, tag, ed.frame);
  if (player && !restart) p.acc = player.acc;
  player = p;
  ed.setFrame(player.frame);
}

// ---------- keyboard ----------

// opts.layerAdded(index, historyEntry): called after a new layer was added (the sheet opens
// its name field).
export function init(editor, opts = {}) {
  ed = editor;
  hooks = opts;
  const on = shortcuts.handle;
  on('anim.play', () => {
    if (strokeActive()) return;
    if (ed.playing) stop();
    else play();
  });
  on('cel.toggle', () => toggleCel());
  on('cel.unique', () => makeUnique());
  on('cel.new', () => newBlankDrawing());
  on('cel.previous', () => sameAsPrevious());
  // Delete / Backspace: clear the selection when there is one (tools), otherwise empty the layer
  // in this frame (on the proposal side: clear the proposal of this frame's drawing). Only the key
  // does that: the "Clear selection" menu item never empties a frame.
  const clear = () => {
    if (hasSelection()) return false;
    if (ed.side === 'proposal') {
      if (ready()) clearProposal();
      return true;
    }
    return emptyCel();
  };
  on('edit.clear', (info) => (info.event ? clear() : false));
  on('cel.clear', clear);
  on('frame.new', () => newFrame('hold'));
  on('frame.duplicate', () => newFrame('copy'));
  on('frame.new-empty', () => newFrame('empty'));
  on('frame.delete', () => deleteFrames());
  on('frame.move-left', () => moveFrames(-1));
  on('frame.move-right', () => moveFrames(1));
  on('layer.new', () => addLayer());
  on('layer.duplicate', () => duplicateLayer());
  on('layer.delete', () => deleteLayer());
  on('layer.merge-down', () => mergeDown());
  on('proposal.add', () => { addProposalLayer(); });
  on('proposal.merge', () => { mergeProposal(); });
  on('proposal.clear', () => { clearProposal(); });
  on('proposal.delete', () => { deleteProposalLayer(); });
  on('view.proposals', () => { toggleShowProposals(); });
  // Stepping through frames stops playback first, then lets the core handler step.
  const stopFirst = () => { if (ed.playing) stop(); return false; };
  on('frame.prev', stopFirst);
  on('frame.next', stopFirst);

  ed.on('doc', () => {
    stop();
    preferredTag = null;
    tagEdit = null;
    lastHidden = new WeakMap();
  });
  ed.on('all-pixels', () => { lastHidden = new WeakMap(); });
  ed.on('structure', () => refreshPlayback());
  // Painting (or any press on the canvas) stops playback so the stroke lands where you see it.
  ed.view?.canvas.addEventListener('pointerdown', () => { if (ed.playing) stop(); }, true);
}
