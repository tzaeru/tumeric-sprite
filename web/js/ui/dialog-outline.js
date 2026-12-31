// Outline dialog (Edit › Outline…, Shift+O): a 1 px outline in the primary color around the
// floating pixels, the selected pixels or the current drawing, only into transparent pixels.
// 4 sides (crisp, the default) or 8 sides (corners too); the choice is remembered. Enter
// applies. A locked or hidden layer, an empty cel or a transparent primary color never opens
// the dialog: the status bar says why, as painting does.

import * as shortcuts from '../shortcuts.js';
import { toHex } from '../palette.js';
import { guarded } from '../tools/index.js';
import { OUTLINE_SIDES, outlinePlan, applyOutline, outlineCells, outlineDone } from '../edit-ops.js';
import { loadJSON, saveJSON, plural } from '../util.js';
import { openDialog, dialogOpen, choiceCards } from './dialog-base.js';
import { isDarkColor } from './palette-panel.js';
import { h } from './dom.js';

const STORE_KEY = 'tq-sprite.outline';

const rememberedSides = () => (loadJSON(STORE_KEY)?.sides === 8 ? 8 : 4);

// A tiny picture of the outline: a plus-shaped blob (grey) and its outline (accent).
function diagram(sides) {
  const N = 7;
  const C = 6;
  const px = new Uint32Array(N * N);
  for (const [x, y] of [[3, 2], [2, 3], [3, 3], [4, 3], [3, 4]]) px[y * N + x] = 0xff000000;
  const { cells } = outlineCells(px, N, N, { sides });
  let rects = '';
  for (let i = 0; i < px.length; i++) {
    const cls = px[i] ? 'ol-shape' : cells[i] ? 'ol-line' : '';
    if (cls) rects += `<rect class="${cls}" x="${(i % N) * C}" y="${Math.floor(i / N) * C}" width="${C}" height="${C}"/>`;
  }
  return h('span', { class: 'ol-diagram', 'aria-hidden': 'true', html: `<svg width="${N * C}" height="${N * C}" viewBox="0 0 ${N * C} ${N * C}">${rects}</svg>` });
}

function openOutlineDialog(ed) {
  if (!ed.doc) return null;
  const color = ed.paintColor();
  const plans = Object.fromEntries(OUTLINE_SIDES.map((s) => [s, outlinePlan(ed, { color, sides: s })]));
  if (OUTLINE_SIDES.every((s) => plans[s].problem)) {
    ed.status(plans[4].problem, 'warn');
    return null;
  }
  let sides = rememberedSides();
  const p = plans[sides];
  const chip = h('span', { class: 'rc-chip' });
  chip.style.background = toHex(color);
  if (isDarkColor(color)) chip.classList.add('dark');
  const layerName = p.layer ? ` on "${p.layer.name}"` : '';
  const added = (s) => h('span', { class: 'card-sub' }, plans[s].count ? `adds ${plural(plans[s].count, 'pixel')}` : 'no room here');
  const cards = choiceCards('ol-sides', [
    { value: 4, title: '4 sides', text: 'Crisp pixel-art outline: no corner pixels', extra: h('span', { class: 'ol-extra' }, diagram(4), added(4)) },
    { value: 8, title: '8 sides', text: 'Corners too: a heavier, rounder outline', extra: h('span', { class: 'ol-extra' }, diagram(8), added(8)) },
  ], sides, (v) => { sides = v; sync(); }, 'ol-sides');
  const where = p.target === 'floating'
    ? 'It moves and drops with the floating pixels.'
    : p.target === 'selection' ? 'Only the selected pixels get an outline; it goes around them, outside the selection.' : '';

  let ctrl = null;
  const sync = () => {
    const btn = ctrl?.button('outline');
    if (btn) btn.disabled = !!plans[sides].problem;
  };
  ctrl = openDialog({
    title: 'Outline',
    cls: 'dlg-outline',
    width: 460,
    focus: plans[sides].problem ? 'dialog' : undefined,
    body: [
      h('p', { class: 'ol-what' }, 'Around ', h('b', {}, p.what), layerName, ', in ', chip, ' ', h('b', {}, ed.palette.nameOf(color)), ' (the primary color).'),
      cards.el,
      h('p', { class: 'fld-hint' }, `Goes only into transparent pixels. ${where}`.trim()),
    ],
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Outline', value: 'outline', kind: 'primary', default: true, disabled: !!plans[sides].problem,
        title: 'Add the outline (one undo step)',
        onClick: (c) => {
          const plan = applyOutline(ed, { color, sides });
          if (plan.problem) {
            c.setError(plan.problem);
            return false;
          }
          saveJSON(STORE_KEY, { sides });
          ed.status(`${outlineDone(plan, sides)}${plan.target === 'floating' ? ' — Enter drops the pixels' : ''}`);
          return true;
        },
      },
    ],
  });
  return ctrl;
}

export function init(ed) {
  shortcuts.handle('edit.outline', guarded(() => { if (!dialogOpen()) openOutlineDialog(ed); }));
}
