// The color-map editor of Color variants… and Moods…: a list of source colors, each with the color
// it becomes, and the palette to pick that color from. Click a source color, then a palette color;
// with "Whole ramp" (on by default, remembered for the session; not shown for a palette without
// ramps) its whole ramp goes to the clicked color's ramp, step for step; clicking the color itself
// keeps it.
//
// It works on a map of palette indices, {index: index}, a variant's own form (a mood converts its
// #rrggbb map, moods.js indexMapOf). The caller owns the map: set() shows one, onPick(newMap) gets
// the map with a swap made.

import { toHex } from '../palette.js';
import { rampOf, withSwap } from '../variants.js';
import { isDarkColor, fillPaletteGrid, rampName, TRANSPARENT } from './palette-panel.js';
import { numberWord } from '../util.js';
import { h } from './dom.js';

let wholeRamp = true; // "Whole ramp", for this session (both dialogs)

export function paintSwatch(el, c) {
  el.style.background = toHex(c);
  el.classList.toggle('dark', isDarkColor(c));
}

// pal: the palette. opts: {label (the source list's aria-label), empty (shown when there are no
// sources), onPick(map)}. Returns {rows, grid, hint, ramp (its label element), set(map, sources)}.
export function colorMapEditor(pal, { label, empty, onPick }) {
  let map = {};
  let sources = [];
  let source = null; // the source color being given a new one
  const name = (i) => pal.names[i] || toHex(pal.colors[i]);
  const mapped = (i) => (i in map ? map[i] : i);

  const rows = h('div', { class: 'va-rows', role: 'group', 'aria-label': label });
  const hint = h('div', { class: 'va-hint' });
  const grid = h('div', { class: 'pp-grid va-grid', 'aria-label': 'Palette' });
  const rampIn = h('input', { type: 'checkbox', checked: wholeRamp });
  const steps = numberWord(pal.ramps?.size);
  const ramp = h('label', { class: 'check va-ramp', hidden: !pal.ramps, title: `Swap the ${steps} steps of the color’s ramp for the ${steps} of the clicked color’s ramp, step for step (click a darker step to shift them all darker)` }, rampIn, 'Whole ramp');

  const renderRows = () => {
    rows.textContent = '';
    for (const i of sources) {
      const to = mapped(i);
      const from = h('span', { class: 'va-sw' });
      paintSwatch(from, pal.colors[i]);
      const toSw = h('span', { class: 'va-sw' });
      paintSwatch(toSw, pal.colors[to] ?? pal.colors[i]);
      rows.append(h('button', {
        type: 'button', class: `va-row${i === source ? ' on' : ''}${to !== i ? ' swapped' : ''}`,
        dataset: { i: String(i), to: String(to) }, 'aria-pressed': String(i === source),
        title: `${name(i)} → ${to === i ? 'keeps its color' : name(to)}`,
        onclick: () => { source = i; renderRows(); renderHint(); },
      }, from, h('span', { class: 'va-row-name' }, name(i)), h('span', { class: 'va-arrow', 'aria-hidden': 'true' }, '→'), toSw,
      h('span', { class: `va-row-name${to === i ? ' muted' : ''}` }, to === i ? 'keeps it' : name(to))));
    }
    if (!sources.length) rows.append(h('span', { class: 'muted' }, empty));
  };

  const renderHint = () => {
    hint.textContent = '';
    for (const s of grid.querySelectorAll('.sw')) s.classList.toggle('is-primary', source != null && Number(s.dataset.i) === mapped(source));
    if (source == null) return;
    const r = wholeRamp && rampOf(pal, source) ? rampName(pal, source) : null;
    hint.append(r ? `The ${r} ramp: click a color below; its ramp replaces this one, step for step.`
      : `${name(source)}: click the color it becomes below (the same color keeps it).`);
  };

  const sw = (i) => {
    if (i === TRANSPARENT) return h('div', { class: 'sw va-gap', 'aria-hidden': 'true' });
    const s = h('div', { class: 'sw', dataset: { i: String(i) }, title: `${pal.names[i] || ''}\n${toHex(pal.colors[i])}` });
    paintSwatch(s, pal.colors[i]);
    return s;
  };
  fillPaletteGrid(grid, pal, sw);
  grid.addEventListener('click', (e) => {
    const s = e.target.closest('.sw[data-i]');
    if (!s || source == null) return;
    onPick(withSwap(map, pal, source, Number(s.dataset.i), wholeRamp));
  });
  rampIn.addEventListener('change', () => { wholeRamp = rampIn.checked; renderHint(); });

  return {
    rows, grid, hint, ramp,
    // Shows map with these source colors (palette indices); the picked one stays picked if listed.
    set(next, list = sources) {
      map = next ?? {};
      sources = list;
      if (!sources.includes(source)) source = sources[0] ?? null;
      renderRows();
      renderHint();
    },
  };
}
