// Eyedropper: left button picks the primary color, right button the secondary, from what is
// visible (or only the current layer), and the pixel's opacity with it, which is then what is painted
// with. Transparent picks transparent and leaves the opacity alone. Guide layers can show off-palette
// colors, so picks snap to the nearest palette color.
// Holding Alt with any paint tool uses this tool for one click or drag.

import { registerTool, registerOption } from './index.js';
import { solid, withAlpha, isHalf } from '../pixels.js';
import { proposalVisible } from '../proposal.js';

// A pipette whose tip (the hotspot) is the picked pixel; white halo so it reads on any color.
const pipette = (stroke, width) => `<path d="M14.2 1.8a1.9 1.9 0 0 0-2.7 0L9.8 3.5 8.9 2.6 7.6 3.9l4.5 4.5 1.3-1.3-.9-.9 1.7-1.7a1.9 1.9 0 0 0 0-2.7zM9.3 5.6L2.6 12.3 2 15l2.7-.6 6.7-6.7" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round"/>`;
const CURSOR = `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 16 16">${pipette('#fff', 2.6)}${pipette('#111', 1.2)}</svg>`)}") 2 18, crosshair`;

registerOption('pickLayer', {
  type: 'bool', label: 'Current layer only', default: false,
  title: 'Pick from the current layer only instead of everything visible',
});

// The palette color a pick of raw pixel c gives (solid; 0 = transparent), its alpha, and whether the
// color was snapped.
export function pickedColor(palette, c) {
  if (!(c >>> 24)) return { color: 0, alpha: 0, snapped: false };
  const color = solid(palette.snap(c));
  return { color, alpha: c >>> 24, snapped: color !== solid(c) };
}

// What is seen at (x, y). Where a half-transparent pixel of a normal layer lies over others the canvas
// shows a mix that nobody painted: that pixel itself is what is picked.
function seenAt(ed, x, y) {
  const i = y * ed.doc.width + x;
  for (const l of [...ed.doc.layers].reverse()) {
    const d = l.visible && !l.reference ? l.cels[ed.frame] : null;
    if (d?.proposal?.pixels[i] >>> 24 && proposalVisible(ed, l)) return isHalf(d.proposal.pixels[i]) ? d.proposal.pixels[i] : ed.view.sample(x, y);
    if (d?.pixels[i] >>> 24) return isHalf(d.pixels[i]) ? d.pixels[i] : ed.view.sample(x, y);
  }
  return ed.view.sample(x, y);
}

function pick(ctx, p) {
  const ed = ctx.editor;
  if (!ctx.doc.contains(p.x, p.y)) return;
  const raw = ctx.opts.pickLayer ? ctx.getPixel(p.x, p.y) : seenAt(ed, p.x, p.y);
  const { color, alpha, snapped } = pickedColor(ctx.palette, raw);
  const which = ctx.button === 2 ? 'secondary' : 'primary';
  if (ed[which] !== color) ed.setColor(which, color);
  if (alpha) ed.setPaintAlpha(alpha);
  const name = ctx.palette.nameOf(alpha ? withAlpha(color, alpha) : 0);
  ed.status(`${which === 'primary' ? 'Primary' : 'Secondary'} color: ${name}${snapped ? ' (nearest palette color)' : ''}`);
}

registerTool({
  id: 'eyedropper',
  label: 'Eyedropper',
  tip: 'Pick a color, and its opacity, from the canvas',
  hint: 'Click or drag: primary color · Right button: secondary color · Hold Alt with any paint tool to pick without switching',
  cursor: CURSOR,
  keepsFloating: true,
  options: ['pickLayer'],
  down: pick,
  move: pick,
});
