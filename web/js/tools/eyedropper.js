// Eyedropper: left button picks the primary color, right button the secondary, from what is
// visible (or only the current layer). Transparent picks transparent. Guide layers can show
// off-palette or half-transparent colors, so picks snap to the nearest palette color.
// Holding Alt with any paint tool uses this tool for one click or drag.

import { registerTool, registerOption } from './index.js';

// A pipette whose tip (the hotspot) is the picked pixel; white halo so it reads on any color.
const pipette = (stroke, width) => `<path d="M14.2 1.8a1.9 1.9 0 0 0-2.7 0L9.8 3.5 8.9 2.6 7.6 3.9l4.5 4.5 1.3-1.3-.9-.9 1.7-1.7a1.9 1.9 0 0 0 0-2.7zM9.3 5.6L2.6 12.3 2 15l2.7-.6 6.7-6.7" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round"/>`;
const CURSOR = `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 16 16">${pipette('#fff', 2.6)}${pipette('#111', 1.2)}</svg>`)}") 2 18, crosshair`;

registerOption('pickLayer', {
  type: 'bool', label: 'Current layer only', default: false,
  title: 'Pick from the current layer only instead of everything visible',
});

// The palette color a pick of raw pixel c gives (0 = transparent), and whether it was snapped.
export function pickedColor(palette, c) {
  if (!(c >>> 24)) return { color: 0, snapped: false };
  const color = palette.snap(c);
  return { color, snapped: color !== c };
}

function pick(ctx, p) {
  const ed = ctx.editor;
  if (!ctx.doc.contains(p.x, p.y)) return;
  const raw = ctx.opts.pickLayer ? ctx.getPixel(p.x, p.y) : ed.view.sample(p.x, p.y);
  const { color, snapped } = pickedColor(ctx.palette, raw);
  const which = ctx.button === 2 ? 'secondary' : 'primary';
  if (ed[which] !== color) ed.setColor(which, color);
  const name = ctx.palette.nameOf(color);
  ed.status(`${which === 'primary' ? 'Primary' : 'Secondary'} color: ${name}${snapped ? ' (nearest palette color)' : ''}`);
}

registerTool({
  id: 'eyedropper',
  label: 'Eyedropper',
  tip: 'Pick a color from the canvas',
  hint: 'Click or drag: primary color · Right button: secondary color · Hold Alt with any paint tool to pick without switching',
  cursor: CURSOR,
  keepsFloating: true,
  options: ['pickLayer'],
  down: pick,
  move: pick,
});
