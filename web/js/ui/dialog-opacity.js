// Transparency dialog (Edit › Transparency…): gives the floating pixels, the selected pixels or the
// current drawing one opacity, or takes half-transparent pixels away (each becomes solid or empty).
// Colors stay. One undo step. A layer that cannot be changed never opens it: the status bar says why.

import * as shortcuts from '../shortcuts.js';
import { guarded } from '../tools/index.js';
import { opacityPlan, applyOpacity } from '../edit-ops.js';
import { alphaOf, percentOf } from '../pixels.js';
import { plural, clamp } from '../util.js';
import { openDialog, dialogOpen, choiceCards } from './dialog-base.js';
import { h } from './dom.js';

function openOpacityDialog(ed) {
  const plan = opacityPlan(ed);
  if (plan.problem) {
    ed.status(plan.problem, 'warn');
    return null;
  }
  let mode = 'set';
  let percent = ed.paintAlpha < 255 ? percentOf(ed.paintAlpha) : 50;
  const slider = h('input', { type: 'range', min: 1, max: 100, value: percent, 'aria-label': 'Opacity' });
  const number = h('input', { type: 'number', min: 1, max: 100, value: percent, class: 'num', 'aria-label': 'Opacity in percent' });
  const take = (from, to) => from.addEventListener('input', () => {
    if (from.value === '') return;
    percent = clamp(Math.round(Number(from.value)) || 1, 1, 100);
    to.value = percent;
    cards.set('set');
  });
  take(slider, number);
  take(number, slider);
  const cards = choiceCards('op-mode', [
    { value: 'set', title: 'Set the opacity', text: '100% is solid', extra: h('span', { class: 'op-row' }, slider, number, '%') },
    {
      value: 'cut', title: 'No half-transparent pixels',
      text: plan.half ? `${plural(plan.half, 'pixel')}: from 50% up solid, the others empty` : 'There are none here',
    },
  ], mode, (v) => { mode = v; }, 'op-modes');
  return openDialog({
    title: 'Transparency',
    cls: 'dlg-opacity',
    width: 460,
    focus: number,
    body: [
      h('p', {}, 'For ', h('b', {}, plan.what), plan.layer ? ` on "${plan.layer.name}"` : '', `: ${plural(plan.pixels, 'pixel')}. Colors stay as they are.`),
      cards.el,
    ],
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Apply', value: 'apply', kind: 'primary', default: true,
        onClick: () => {
          const { changed, what } = applyOpacity(ed, { alpha: mode === 'set' ? alphaOf(percent) : null });
          ed.status(changed ? `${mode === 'set' ? `Set ${what} to ${percent}% opacity` : `No half-transparent pixels left in ${what}`}: ${plural(changed, 'pixel')} changed` : 'Nothing to change: the pixels are like that already');
          return true;
        },
      },
    ],
  });
}

export function init(ed) {
  shortcuts.handle('edit.opacity', guarded(() => { if (!dialogOpen()) openOpacityDialog(ed); }));
}
