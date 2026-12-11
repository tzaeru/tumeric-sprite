// "Propose fill…" without the DOM: what the fill may change, what it may copy, the engine
// request (propose/engine.js has the contract), the preview picture and keeping the result.
// The dialog is ui/dialog-propose.js.
//
// The target is the current layer and the drawing the current frame shows, whichever side is
// active; the result always goes into that drawing's proposal (proposal.js writeProposal), never
// into the hand-drawn pixels. It needs a selection. "Only where the layer is empty" takes the
// hand-drawn pixels out of the mask, so they are never proposed over; proposal pixels inside the
// mask are replaced by the result.
//
// Sources are exactly what the engine may copy from. "This layer" is the request's context
// buffer itself: the engine recognises it as the target and never copies from under the mask.
// Any other layer gives its hand-drawn pixels (not its proposal) as the drawing of its first
// frame that has any. Guide layers are never offered. Layers of other sprites are on by default
// when their name makes the same file name as the target layer's (slugify): the same kind of
// layer.

import { compositeFrame, blendRect, hasPixels } from './doc.js';
import { isGuide } from './frames.js';
import { canHaveProposal, viewProposals, writeProposal } from './proposal.js';
import { slugify } from './docio.js';

// What a fill would work on: {layer, layerIndex, frame, drawing (the cel's, or null), selection
// (the selection mask)} or {problem} saying what to do instead.
export function fillTarget(ed) {
  const doc = ed?.doc;
  const layer = ed?.currentLayer?.();
  if (!doc || !layer) return { problem: 'There is no layer to fill' };
  if (!canHaveProposal(layer)) return { problem: `"${layer.name}" is a guide layer — guide layers have no proposals; pick a normal layer to propose a fill on` };
  if (layer.locked) return { problem: `Layer "${layer.name}" is locked — unlock it to propose a fill (the padlock covers its proposal too)` };
  if (!layer.visible) return { problem: `Layer "${layer.name}" is hidden — show it to propose a fill` };
  const selection = ed.selection?.mask ?? null;
  if (!selection || selection.length !== doc.width * doc.height) {
    return { problem: 'Select the area to fill first (M, Q or W) — Propose fill proposes pixels for a selection' };
  }
  return { layer, layerIndex: ed.layer, frame: ed.frame, drawing: layer.cels[ed.frame] ?? null, selection };
}

// The cells to propose: the selection, minus the drawing's own (hand-drawn) pixels with onlyEmpty.
// -> {mask, count, kept: selected cells left out because they are drawn}.
export function fillMask(selection, drawing, onlyEmpty = true) {
  const mask = new Uint8Array(selection.length);
  const own = onlyEmpty ? drawing?.pixels : null;
  let count = 0;
  let kept = 0;
  for (let i = 0; i < selection.length; i++) {
    if (!selection[i]) continue;
    if (own && own[i] >>> 24) { kept++; continue; }
    mask[i] = 1;
    count++;
  }
  return { mask, count, kept };
}

// The layer as it looks in a frame: its drawing with its proposal over it (shown or not: the
// result replaces proposal pixels, so they are part of the surroundings).
export function layerContext(doc, layer, frame) {
  const out = new Uint32Array(doc.width * doc.height);
  const d = layer.cels[frame];
  if (!d) return out;
  out.set(d.pixels);
  if (layer.proposal && d.proposal) blendRect(out, d.proposal.pixels, doc.width, { x: 0, y: 0, w: doc.width, h: doc.height });
  return out;
}

// The drawing of a layer's first frame that has hand-drawn pixels, or null.
export const firstDrawing = (layer) => layer.cels.find((d) => d && hasPixels(d)) ?? null;

// The layers of a doc a fill may copy from: [{index, name, width, height, pixels}], bottom first,
// guide layers and empty layers left out (and layer `except`).
export function layerSources(doc, except = -1) {
  const out = [];
  doc.layers.forEach((l, index) => {
    if (index === except || isGuide(l)) return;
    const d = firstDrawing(l);
    if (d) out.push({ index, name: l.name, width: doc.width, height: doc.height, pixels: d.pixels });
  });
  return out;
}

// Every source the dialog offers, with its default: [{id, group, label, checked, source: {label,
// width, height, pixels}}]. group: '' for this sprite, else the other sprite's path. others:
// [{path, layers: layerSources(its doc)}] (the open sprite itself is left out by the caller).
export function sourceCatalog({ doc, layerIndex, context, others = [] }) {
  const target = doc.layers[layerIndex];
  const slug = slugify(target.name);
  const items = [{
    id: 'self', group: '', label: `This layer (“${target.name}”)`, checked: true,
    source: { label: `${target.name} (this layer)`, width: doc.width, height: doc.height, pixels: context },
  }];
  for (const s of layerSources(doc, layerIndex)) {
    items.push({ id: `layer:${s.index}`, group: '', label: s.name, checked: false, source: { label: s.name, width: s.width, height: s.height, pixels: s.pixels } });
  }
  for (const o of others) {
    for (const s of o.layers) {
      items.push({
        id: `file:${o.path}#${s.index}`, group: o.path, label: s.name, checked: slugify(s.name) === slug,
        source: { label: `${s.name} (${o.path})`, width: s.width, height: s.height, pixels: s.pixels },
      });
    }
  }
  return items;
}

// The engine request (propose/engine.js). sources: the chosen catalog sources.
export function buildRequest({ doc, mask, context, composite, sources, palette, params = {}, prompt = '' }) {
  return {
    width: doc.width,
    height: doc.height,
    mask,
    context,
    composite,
    sources: sources.map(({ label, width, height, pixels }) => ({ label, width, height, pixels })),
    palette: Uint32Array.from(palette ?? []),
    prompt: String(prompt ?? ''),
    params,
  };
}

// The frame as the view shows it (the request's composite).
export const viewComposite = (ed, frame) => compositeFrame(ed.doc, frame, { mode: 'view', proposals: viewProposals(ed) });

// The layer's proposal in the frame once a result is kept: its proposal now, with the mask cells
// of result's rect replaced (transparent ones too). Canvas-sized.
export function placeResult(doc, layer, frame, mask, result) {
  const W = doc.width;
  const now = layer.proposal ? layer.cels[frame]?.proposal : null;
  const out = now ? now.pixels.slice() : new Uint32Array(W * doc.height);
  const { x, y, w, h } = result.rect;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = (y + j) * W + x + i;
      if (!mask[k]) continue;
      const p = result.pixels[j * w + i];
      out[k] = p >>> 24 ? p >>> 0 : 0;
    }
  }
  return out;
}

// The frame as the view would show it with `proposal` (canvas-sized pixels) as the proposal of
// layer `layerIndex`, shown, at its place in the stack.
export function compositeWith(ed, frame, layerIndex, proposal) {
  const doc = ed.doc;
  const layer = doc.layers[layerIndex];
  const d = layer.cels[frame];
  const cels = [];
  cels[frame] = { pixels: d?.pixels ?? new Uint32Array(doc.width * doc.height), proposal: { pixels: proposal } };
  const stand = { ...layer, cels, proposal: { ...(layer.proposal ?? {}), visible: true } };
  const shown = viewProposals(ed);
  const view = { width: doc.width, height: doc.height, layers: doc.layers.map((l) => (l === layer ? stand : l)) };
  return compositeFrame(view, frame, { mode: 'view', proposals: (l) => l === stand || shown(l) });
}

// The mask cells inside a rect, as writeProposal takes them.
export function cropMask(mask, W, { x, y, w, h }) {
  const out = new Uint8Array(w * h);
  for (let j = 0; j < h; j++) out.set(mask.subarray((y + j) * W + x, (y + j) * W + x + w), j * w);
  return out;
}

// "Keep": the result into the target's proposal, one undo step (a hidden proposal layer shown
// in the same step). -> writeProposal's answer.
export function keepResult(ed, target, mask, result, label = 'Propose fill') {
  if (!result?.rect?.w || !result.rect.h) return { problem: 'The proposal is empty' };
  return writeProposal(ed, target.layerIndex, target.frame, result.rect, result.pixels, {
    mask: cropMask(mask, ed.doc.width, result.rect), label, reveal: true,
  });
}
