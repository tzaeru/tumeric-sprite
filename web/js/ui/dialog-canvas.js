// Canvas size dialog: new width/height and a 9-point anchor that decides where the old picture
// sits in the new canvas. Content outside the new bounds is clipped; Undo brings it back.

import * as shortcuts from '../shortcuts.js';
import { compositeFrame, allDrawings } from '../doc.js';
import { viewProposals } from '../proposal.js';
import { bbox, clipRect, copyRect, unionRect } from '../pixels.js';
import * as specials from '../specials.js';
import { checkerPattern, pixelCanvas } from '../canvas.js';
import { arrowIcon } from '../icons.js';
import { plural } from '../util.js';
import { openDialog } from './dialog-base.js';
import { MAX_SIZE, sizeOk } from './dialog-new.js';
import { h } from './dom.js';

export const ANCHORS = ['nw', 'n', 'ne', 'w', 'c', 'e', 'sw', 's', 'se'];
const ANCHOR_NAMES = {
  nw: 'top-left', n: 'top', ne: 'top-right', w: 'left', c: 'centre', e: 'right', sw: 'bottom-left', s: 'bottom', se: 'bottom-right',
};

// Where the old canvas's top-left lands in the new one. Odd differences put the extra (or
// clipped) pixel on the right / bottom.
export function anchorOffset(oldW, oldH, newW, newH, anchor = 'c') {
  const i = Math.max(0, ANCHORS.indexOf(anchor));
  const off = (o, n, a) => (a === 0 ? 0 : a === 2 ? n - o : Math.trunc((n - o) / 2));
  return { dx: off(oldW, newW, i % 3), dy: off(oldH, newH, Math.floor(i / 3)) };
}

// The new canvas in old-canvas coordinates, when the old one lands at (dx, dy) in it.
const newBounds = (newW, newH, dx, dy) => ({ x: -dx, y: -dy, w: newW, h: newH });

// How many drawings (proposals count too) have pixels or special values outside the new bounds.
export function clippedDrawings(doc, newW, newH, dx, dy) {
  const keep = clipRect(newBounds(newW, newH, dx, dy), doc.width, doc.height);
  return allDrawings(doc).filter((d) => {
    const b = unionRect(bbox(d.pixels, doc.width, doc.height), specials.bounds(d.specials));
    return b && !(keep && b.x >= keep.x && b.y >= keep.y && b.x + b.w <= keep.x + keep.w && b.y + b.h <= keep.y + keep.h);
  }).length;
}

// Mutates doc: new size, every drawing and proposal moved/clipped. Run inside history.change(..., {pixels: true}).
export function resizeCanvas(doc, newW, newH, anchor = 'c') {
  const { dx, dy } = anchorOffset(doc.width, doc.height, newW, newH, anchor);
  for (const d of allDrawings(doc)) {
    d.pixels = copyRect(d.pixels, doc.width, doc.height, newBounds(newW, newH, dx, dy));
    d.specials = specials.split(d.specials, newBounds(newW, newH, dx, dy)).taken;
  }
  doc.width = newW;
  doc.height = newH;
  return { dx, dy };
}

// Drops a floating selection into the drawing and clears the selection (its mask has the old
// size). Uses the selection module's actions when they exist.
export function settleSelection(ed) {
  if (ed.selection?.floating && shortcuts.has('select.commit')) shortcuts.run('select.commit', { source: 'canvas-size' });
  if (!ed.selection) return;
  if (shortcuts.has('select.none')) shortcuts.run('select.none', { source: 'canvas-size' });
  if (ed.selection) {
    ed.selection = null;
    ed.emit('selection');
  }
}

// Applies a resize as one undoable step.
function applyCanvasSize(ed, w, hgt, anchor) {
  settleSelection(ed);
  const doc = ed.doc;
  return ed.history.change(`Canvas size ${w}×${hgt}`, () => {
    if (w === doc.width && hgt === doc.height) return false;
    resizeCanvas(doc, w, hgt, anchor);
    return true;
  }, { pixels: true });
}

export function openCanvasDialog(ed) {
  const doc = ed.doc;
  if (!doc) return null;
  const W = doc.width;
  const H = doc.height;
  let anchor = 'c';
  const wIn = h('input', { type: 'number', min: 1, max: MAX_SIZE, value: W, class: 'num' });
  const hIn = h('input', { type: 'number', min: 1, max: MAX_SIZE, value: H, class: 'num' });
  const grid = h('div', { class: 'anchor-grid', role: 'radiogroup', 'aria-label': 'Anchor' });
  const preview = h('canvas', { class: 'cs-preview', width: 240, height: 150 });
  const info = h('div', { class: 'cs-info' });
  const warn = h('div', { class: 'cs-warn alert warn', hidden: true });

  const thumb = pixelCanvas(compositeFrame(doc, ed.frame, { mode: 'view', proposals: viewProposals(ed) }), W, H);

  const size = () => [Math.round(Number(wIn.value)), Math.round(Number(hIn.value))];
  const valid = () => sizeOk(...size());

  const renderGrid = () => {
    const i = ANCHORS.indexOf(anchor);
    const ax = i % 3;
    const ay = Math.floor(i / 3);
    grid.textContent = '';
    ANCHORS.forEach((a, k) => {
      const kx = k % 3 - ax;
      const ky = Math.floor(k / 3) - ay;
      // Arrows point away from the anchor, like the content would grow.
      const dir = Math.abs(kx) <= 1 && Math.abs(ky) <= 1 && (kx || ky)
        ? ANCHORS[(ky + 1) * 3 + (kx + 1)] : null;
      grid.append(h('button', {
        type: 'button', class: `anchor${a === anchor ? ' on' : ''}`, role: 'radio', 'aria-checked': String(a === anchor),
        title: `Anchor ${ANCHOR_NAMES[a]}`, 'aria-label': `Anchor ${ANCHOR_NAMES[a]}`,
        html: a === anchor ? '<span class="anchor-dot"></span>' : dir ? arrowIcon(dir) : '',
        onclick: () => { anchor = a; update(); grid.querySelector('.anchor.on')?.focus(); },
      }));
    });
  };

  const drawPreview = () => {
    const ctx = preview.getContext('2d');
    const PW = preview.width;
    const PH = preview.height;
    ctx.clearRect(0, 0, PW, PH);
    if (!valid()) return;
    const [nw, nh] = size();
    const { dx, dy } = anchorOffset(W, H, nw, nh, anchor);
    const ux0 = Math.min(0, dx);
    const uy0 = Math.min(0, dy);
    const ux1 = Math.max(nw, dx + W);
    const uy1 = Math.max(nh, dy + H);
    const s = Math.min((PW - 16) / (ux1 - ux0), (PH - 16) / (uy1 - uy0));
    const ox = Math.round((PW - (ux1 - ux0) * s) / 2 - ux0 * s);
    const oy = Math.round((PH - (uy1 - uy0) * s) / 2 - uy0 * s);
    const R = (x, y, w, hh) => [Math.round(ox + x * s), Math.round(oy + y * s), Math.max(1, Math.round(w * s)), Math.max(1, Math.round(hh * s))];
    // new canvas: checker
    const [cx, cy, cw, ch] = R(0, 0, nw, nh);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = checkerPattern(ctx, 6);
    ctx.fillRect(0, 0, cw, ch);
    ctx.restore();
    // old picture: full where kept, faded where clipped
    ctx.imageSmoothingEnabled = s < 1;
    const [px, py, pw, ph] = R(dx, dy, W, H);
    ctx.globalAlpha = 0.28;
    ctx.drawImage(thumb, px, py, pw, ph);
    ctx.globalAlpha = 1;
    ctx.save();
    ctx.beginPath();
    ctx.rect(cx, cy, cw, ch);
    ctx.clip();
    ctx.drawImage(thumb, px, py, pw, ph);
    ctx.restore();
    // old bounds dashed, new bounds solid
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(236, 231, 223, 0.55)';
    ctx.strokeRect(px + 0.5, py + 0.5, pw - 1, ph - 1);
    ctx.setLineDash([]);
    ctx.strokeStyle = '#e0a458';
    ctx.lineWidth = 2;
    ctx.strokeRect(cx - 1, cy - 1, cw + 2, ch + 2);
    ctx.lineWidth = 1;
  };

  let ctrl = null;
  const update = () => {
    renderGrid();
    drawPreview();
    const ok = valid();
    const apply = ctrl?.button('apply');
    if (apply) apply.disabled = !ok;
    if (!ok) {
      info.textContent = `Width and height must be whole numbers from 1 to ${MAX_SIZE}.`;
      warn.hidden = true;
      return;
    }
    const [nw, nh] = size();
    const { dx, dy } = anchorOffset(W, H, nw, nh, anchor);
    info.textContent = '';
    info.append(h('span', { class: 'mono' }, `${W} × ${H}`), ' → ', h('span', { class: 'mono strong' }, `${nw} × ${nh}`));
    const lost = clippedDrawings(doc, nw, nh, dx, dy);
    warn.hidden = !lost;
    warn.textContent = lost
      ? `${plural(lost, 'drawing')} ${lost === 1 ? 'has' : 'have'} pixels outside the new canvas. They are clipped (Undo brings them back).`
      : '';
  };
  for (const inp of [wIn, hIn]) inp.addEventListener('input', update);

  ctrl = openDialog({
    title: 'Canvas size',
    cls: 'dlg-canvas',
    width: 540,
    body: [
      h('div', { class: 'cs-layout' },
        h('div', { class: 'cs-left' },
          h('div', { class: 'row2' },
            h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Width'), h('span', { class: 'with-unit' }, wIn, h('span', { class: 'muted' }, 'px'))),
            h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Height'), h('span', { class: 'with-unit' }, hIn, h('span', { class: 'muted' }, 'px')))),
          h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Anchor'), grid,
            h('span', { class: 'fld-hint' }, 'The picture stays fixed at this point; the canvas grows or shrinks around it.'))),
        h('div', { class: 'cs-right' }, preview, info)),
      warn,
    ],
    focus: wIn,
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Resize', value: 'apply', kind: 'primary', default: true,
        onClick: () => {
          if (!valid()) return false;
          const [nw, nh] = size();
          applyCanvasSize(ed, nw, nh, anchor);
          ed.status(`Canvas is now ${nw}×${nh}`);
          return true;
        },
      },
    ],
  });
  update();
  return ctrl;
}
