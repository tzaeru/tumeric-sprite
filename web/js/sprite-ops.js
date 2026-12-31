// Whole-sprite flips and rotations (Sprite menu): every drawing of every layer and frame turns
// together, proposals included, as one undo step. A selection turns with the picture; floating
// pixels drop first. 90° turns swap the canvas width and height. Locked and guide layers turn
// too, since the layers must stay lined up (like Canvas size).

import * as shortcuts from './shortcuts.js';
import { allDrawings, PROPOSAL_ID } from './doc.js';
import { flipH, flipV, rotate90 } from './pixels.js';
import { transformed } from './specials.js';
import { guarded } from './tools/index.js';
import * as sel from './selection.js';
import { plural } from './util.js';

const SPRITE_OPS = {
  'flip-h': { label: 'Flip sprite horizontally', done: 'Flipped the whole sprite horizontally' },
  'flip-v': { label: 'Flip sprite vertically', done: 'Flipped the whole sprite vertically' },
  'rotate-cw': { label: 'Rotate sprite 90° clockwise', done: 'Rotated the whole sprite 90° clockwise' },
  'rotate-ccw': { label: 'Rotate sprite 90° counter-clockwise', done: 'Rotated the whole sprite 90° counter-clockwise' },
  'rotate-180': { label: 'Rotate sprite 180°', done: 'Rotated the whole sprite 180°' },
};

const turnsQuarter = (op) => op === 'rotate-cw' || op === 'rotate-ccw';

// A canvas-sized buffer (pixels or a selection mask) transformed: {pixels, w, h} (new buffer).
export function transformBuffer(buf, w, h, op) {
  switch (op) {
    case 'flip-h': return { pixels: flipH(buf, w, h), w, h };
    case 'flip-v': return { pixels: flipV(buf, w, h), w, h };
    case 'rotate-180': return { pixels: buf.slice().reverse(), w, h };
    case 'rotate-cw': return rotate90(buf, w, h, true);
    case 'rotate-ccw': return rotate90(buf, w, h, false);
    default: throw new Error(`unknown sprite transform ${op}`);
  }
}

// Mutates doc: every drawing and proposal gets a new, transformed pixel array; 90° turns swap
// the size. Run inside history.change(..., {pixels: true}). Returns the number of drawings
// changed (not counting their proposals).
export function transformSprite(doc, op) {
  const { width: w, height: h } = doc;
  const drawings = allDrawings(doc);
  for (const d of drawings) {
    d.pixels = transformBuffer(d.pixels, w, h, op).pixels;
    d.specials = transformed(d.specials, w, h, op);
  }
  if (turnsQuarter(op)) {
    doc.width = h;
    doc.height = w;
  }
  return drawings.filter((d) => d.id !== PROPOSAL_ID).length;
}

let ed = null;

export function apply(op) {
  const info = SPRITE_OPS[op];
  const doc = ed?.doc;
  if (!info || !doc) return;
  let n = 0;
  ed.history.group(info.label, () => {
    sel.drop();
    const mask = ed.selection?.mask ?? null;
    const { width: w, height: h } = doc;
    ed.history.change(info.label, () => { n = transformSprite(doc, op); }, { pixels: true });
    if (mask) sel.changeSelection(info.label, transformBuffer(mask, w, h, op).pixels);
  });
  const size = turnsQuarter(op) && doc.width !== doc.height ? ` — the canvas is now ${doc.width}×${doc.height}` : '';
  ed.status(`${info.done} (${plural(doc.layers.length, 'layer')}, ${plural(n, 'drawing')})${size}`);
}

export function init(editor) {
  ed = editor;
  for (const op of Object.keys(SPRITE_OPS)) shortcuts.handle(`sprite.${op}`, guarded(() => apply(op)));
}
