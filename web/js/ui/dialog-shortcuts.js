// Keyboard cheat sheet (?), generated from shortcuts.js so it can never drift from the real keys.
// Links to the user documentation (web/documentation/, served at /documentation/) in a new tab.

import { listed, GROUPS, displayKey } from '../shortcuts.js';
import { hasFeature } from '../project.js';
import { matchesQuery } from '../util.js';
import { openDialog } from './dialog-base.js';
import { h } from './dom.js';

export const DOCS_URL = '/documentation/';

const mouseRows = () => [
  ['Left button', 'Paint with the primary color'],
  ['Right button', 'Paint with the secondary color'],
  ['Alt + click', 'Pick a color (with a paint tool)'],
  ['Shift + click', `Line from the last point (Pencil, Eraser${hasFeature('ramps') ? ', Shade' : ''}, Transparency)`],
  ['Shift + Alt + click', 'The same line, snapped to 15° steps'],
  ['Space + drag', 'Pan (any tool) · middle button drag too'],
  ['Wheel', 'Zoom at the pointer'],
  ['Palette: left / right click', 'Set primary / secondary color'],
];

// [{group, items: [{id, label, keys: [combo] | null, display}]}] for entries that have keys, of
// the features the project has (default: this page's project).
export function cheatSheet(filter = '', project = undefined) {
  const out = [];
  for (const group of GROUPS) {
    const items = listed(project)
      .filter((s) => s.group === group && (s.keys?.length || s.display))
      .filter((s) => matchesQuery(`${s.label} ${s.display ?? ''} ${s.keys.map(displayKey).join(' ')} ${group}`, filter))
      .map((s) => ({ id: s.id, label: s.label, keys: s.display ? null : s.keys, display: s.display ?? null }));
    if (items.length) out.push({ group, items });
  }
  return out;
}

function keyNodes(item) {
  if (item.display) return [h('kbd', {}, item.display)];
  const out = [];
  item.keys.forEach((combo, i) => {
    if (i) out.push(h('span', { class: 'kb-or' }, 'or'));
    const parts = displayKey(combo).split(/\+(?!$)/);
    parts.forEach((p, j) => {
      if (j) out.push(h('span', { class: 'kb-plus' }, '+'));
      // Arrows, ⌫ and punctuation are tiny in a monospace font: show them bigger.
      out.push(h('kbd', { class: p.length === 1 && !/[a-z0-9]/i.test(p) ? 'kb-glyph' : null }, p));
    });
  });
  return out;
}

export function openShortcutsDialog() {
  const filter = h('input', { type: 'search', class: 'kb-filter', placeholder: 'Find a shortcut… (e.g. flip, frame, zoom)', spellcheck: false, autocomplete: 'off' });
  const grid = h('div', { class: 'kb-grid' });
  const render = () => {
    grid.textContent = '';
    const groups = cheatSheet(filter.value);
    for (const g of groups) {
      grid.append(h('section', { class: 'kb-group' },
        h('h3', {}, g.group),
        g.items.map((it) => h('div', { class: 'kb-row', dataset: { id: it.id } }, h('span', { class: 'kb-label' }, it.label), h('span', { class: 'kb-keys' }, keyNodes(it))))));
    }
    const mouse = mouseRows().filter(([k, v]) => matchesQuery(`${k} ${v}`, filter.value));
    if (mouse.length) {
      grid.append(h('section', { class: 'kb-group' },
        h('h3', {}, 'Mouse'),
        mouse.map(([k, v]) => h('div', { class: 'kb-row' }, h('span', { class: 'kb-label' }, v), h('span', { class: 'kb-keys' }, h('kbd', { class: 'kb-mouse' }, k))))));
    }
    if (!grid.children.length) grid.append(h('p', { class: 'muted kb-none' }, `No shortcut matches “${filter.value.trim()}”.`));
  };
  filter.addEventListener('input', render);
  render();
  // tabindex puts it in the dialog's Tab cycle; data-own-enter lets Enter follow it.
  const docs = h('a', {
    class: 'link kb-docs', href: DOCS_URL, target: '_blank', rel: 'noopener', tabindex: '0', 'data-own-enter': '',
    title: 'A tutorial and a reference for the editor (opens in a new tab)',
  }, 'Documentation');
  return openDialog({
    title: 'Keyboard shortcuts',
    cls: 'dlg-shortcuts',
    width: 'min(980px, calc(100vw - 48px))',
    body: [
      h('div', { class: 'kb-top' }, filter, h('span', { class: 'muted small' }, 'Keys do nothing while you type in a text field. Every button’s tooltip shows its key too.'), docs),
      grid,
    ],
    focus: filter,
    buttons: [{ label: 'Close', value: null, default: true }],
  });
}
