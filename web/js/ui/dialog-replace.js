// Replace color dialog (Edit › Replace color…): the color to replace, the color it becomes
// (transparent erases it), where (this drawing / this layer / the whole sprite) and a live count
// of what will change, with the layers that are skipped. One undo step. The colors to choose
// from are the primary and secondary colors and the colors the sprite already uses; picking on
// the canvas while the dialog is open is not possible (it is modal).

import * as shortcuts from '../shortcuts.js';
import { layerDrawings, layerProposals } from '../doc.js';
import { solid } from '../pixels.js';
import { toHex } from '../palette.js';
import { guarded } from '../tools/index.js';
import * as sel from '../selection.js';
import { REPLACE_SCOPES, replacePlan, replaceColor, describeDrawing } from '../edit-ops.js';
import { plural, capitalize } from '../util.js';
import { openDialog, dialogOpen, choiceCards } from './dialog-base.js';
import { usedColors, isDarkColor } from './palette-panel.js';
import { h } from './dom.js';

const USED_MAX = 120;
let lastScope = 'drawing'; // the scope chosen last time, for this session

const isOpaque = (c) => c != null && (c >>> 24) !== 0;
const names = (layers) => layers.map((l) => `"${l.name}"`).join(', ');

// Paints a swatch element with a color (a checkerboard for transparent).
function paint(el, c) {
  el.classList.toggle('transparent', !isOpaque(c));
  el.classList.toggle('dark', isOpaque(c) && isDarkColor(c));
  el.style.background = isOpaque(c) ? toHex(c) : '';
}

// A color chooser: the chosen color's name and hex, quick buttons ("Primary", "Secondary",
// "Transparent") and the used colors. -> {el, value, set(c)}; onPick(c) after a click.
function colorPicker(ed, { label, value, quick, used, onPick }) {
  const pal = ed.palette;
  const chip = h('span', { class: 'rc-chip' });
  const name = h('span', { class: 'rc-name' });
  const hex = h('span', { class: 'rc-hex' });
  const buttons = [];
  const state = { value };
  const choose = (c) => {
    state.value = c;
    sync();
    onPick(c);
  };
  const button = (c, text, disabledWhy) => {
    const title = `${text ? `${text}: ` : ''}${pal.nameOf(c)}${isOpaque(c) ? ` ${toHex(c)}` : ''}`;
    const sw = h('span', { class: 'rc-sw-color' });
    paint(sw, c);
    const btn = h('button', {
      type: 'button', class: text ? 'rc-quick-btn' : 'rc-sw', title: disabledWhy || title, 'aria-label': title,
      'aria-pressed': 'false', disabled: !!disabledWhy, dataset: { color: String(c >>> 0) },
      onclick: () => choose(c >>> 0),
      // A click leaves the focus where it was, so Enter still presses Replace (Tab reaches them).
      onmousedown: (e) => e.preventDefault(),
    }, sw, text ? h('span', {}, text) : null);
    buttons.push([btn, c >>> 0]);
    return btn;
  };
  const quickRow = h('div', { class: 'rc-quick' }, quick.map((q) => button(q.color, q.label, q.disabled)));
  const usedRow = h('div', { class: 'rc-used', role: 'group', 'aria-label': `${label}: colors this sprite uses` },
    used.length ? used.slice(0, USED_MAX).map((c) => button(c, null)) : h('span', { class: 'muted rc-none' }, 'Nothing painted yet'));
  const sync = () => {
    const c = state.value;
    paint(chip, c ?? 0);
    chip.classList.toggle('none', c == null);
    name.textContent = c == null ? 'Pick a color below' : pal.nameOf(c);
    hex.textContent = isOpaque(c) ? toHex(c) : '';
    for (const [btn, bc] of buttons) {
      const on = c != null && bc === c;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  };
  const el = h('div', { class: 'rc-pick', dataset: { role: label.toLowerCase() } },
    h('div', { class: 'rc-pick-head' }, h('span', { class: 'fld-label' }, label), h('span', { class: 'rc-current' }, chip, name, hex)),
    quickRow,
    h('div', { class: 'rc-used-label caps' }, 'Used in this sprite'),
    usedRow);
  state.el = el;
  state.set = (c) => { state.value = c; sync(); };
  sync();
  return state;
}

// A color of the current drawing (when the primary color is transparent), else any used one.
function firstColor(ed, used) {
  const d = ed.currentDrawing();
  if (d) for (const p of d.pixels) if (isOpaque(p)) return solid(p);
  return used[0] ?? null;
}

function openReplaceDialog(ed) {
  const doc = ed.doc;
  if (!doc || !ed.palette) return null;
  if (sel.floating()) {
    sel.drop();
    ed.status('Dropped the floating pixels into their drawing first');
  }
  const pal = ed.palette;
  const layer = ed.currentLayer();
  const frame = ed.frame;
  const mask = ed.selection?.mask ?? null;
  const used = usedColors(doc, pal, null);
  let from = isOpaque(ed.primary) ? ed.primary >>> 0 : firstColor(ed, used);
  let to = isOpaque(ed.secondary) ? ed.secondary >>> 0 : 0;
  let scope = REPLACE_SCOPES.includes(lastScope) ? lastScope : 'drawing';

  const transparentWhy = (which) => `The ${which} color is transparent — Replace looks for a color`;
  const fromPick = colorPicker(ed, {
    label: 'Replace', value: from, used,
    quick: [
      { color: ed.primary, label: 'Primary', disabled: isOpaque(ed.primary) ? '' : transparentWhy('primary') },
      { color: ed.secondary, label: 'Secondary', disabled: isOpaque(ed.secondary) ? '' : transparentWhy('secondary') },
    ],
    onPick: (c) => { from = c; update(); },
  });
  const toPick = colorPicker(ed, {
    label: 'With', value: to, used,
    quick: [
      { color: ed.primary, label: 'Primary' },
      { color: ed.secondary, label: 'Secondary' },
      { color: 0, label: 'Transparent' },
    ],
    onPick: (c) => { to = c; update(); },
  });

  // Scope cards: what each one covers, from where the user is.
  const d = ed.currentDrawing();
  const drawingText = !layer || !d ? 'Nothing in this frame'
    : `${capitalize(mask ? `the selected pixels of ${describeDrawing(layer, d, frame)}` : describeDrawing(layer, d, frame))} on "${layer.name}"`;
  const nLayer = layer ? layerDrawings(layer).length : 0;
  const spriteLayers = doc.layers.filter((l) => !l.reference);
  const nSprite = spriteLayers.reduce((n, l) => n + layerDrawings(l).length, 0);
  // Proposals change with their drawings in the layer and sprite scopes.
  const withProposals = (layers) => (layers.some((l) => layerProposals(l).length) ? ' and their proposals' : '');
  const cards = choiceCards('rc-scope', [
    { value: 'drawing', title: ed.side === 'proposal' ? 'This proposal' : 'This drawing', text: drawingText },
    { value: 'layer', title: 'This layer', text: layer ? `${plural(nLayer, 'drawing')}${withProposals([layer])} of "${layer.name}", every frame` : 'No layer' },
    { value: 'sprite', title: 'Whole sprite', text: `${plural(nSprite, 'drawing')}${withProposals(spriteLayers)} on ${plural(spriteLayers.length, 'layer')} (not guide layers)` },
  ], scope, (v) => { scope = v; lastScope = v; update(); }, 'rc-scopes');

  const summary = h('div', { class: 'rc-summary', role: 'status' });
  const notes = h('ul', { class: 'rc-notes' });
  const problem = h('div', { class: 'alert warn rc-problem', hidden: true });

  let ctrl = null;
  const plan = () => replacePlan(doc, { scope, layer: ed.layer, frame, side: ed.side, from: from ?? 0, to, mask });
  const update = () => {
    const p = plan();
    const fromName = from == null ? '' : pal.nameOf(from);
    let ok = false;
    problem.hidden = !p.problem;
    problem.textContent = p.problem;
    if (p.problem) summary.textContent = 'Nothing can change here';
    else if (from == null) summary.textContent = 'Pick the color to replace';
    else if (p.same) summary.textContent = 'Both are the same color — nothing to replace';
    else if (!p.pixels) {
      const where = { drawing: p.masked ? 'in the selection' : 'in this drawing', layer: 'on this layer', sprite: p.locked.length ? 'on unlocked layers' : 'in the sprite' }[scope];
      summary.textContent = `No ${fromName} pixels ${where}`;
    } else {
      ok = true;
      summary.textContent = `Replaces ${plural(p.pixels, 'pixel')} in ${plural(p.drawingsHit, 'drawing')}`;
    }
    summary.classList.toggle('ok', ok);
    notes.textContent = '';
    const note = (text, cls = '') => notes.append(h('li', { class: cls }, text));
    if (!p.problem) {
      if (p.masked && ed.selection?.bounds) note(`Only inside the selection (${ed.selection.bounds.w}×${ed.selection.bounds.h}).`);
      else if (mask && scope !== 'drawing') note('The selection limits "This drawing" only; here every pixel counts.');
      if (scope === 'drawing' && d && layer) {
        const shown = layer.cels.filter((c) => c && c === ed.currentCel()).length;
        if (shown > 1) note(`This drawing is shown in ${shown} frames; all of them change.`);
      }
      if (p.locked.length) note(`Skips locked ${p.locked.length === 1 ? 'layer' : 'layers'} ${names(p.locked)} — unlock to include.`, 'warn');
      if (p.hidden.length) note(`Includes hidden ${p.hidden.length === 1 ? 'layer' : 'layers'} ${names(p.hidden)}.`);
      if (p.reference.length) note(`Guide ${p.reference.length === 1 ? 'layer' : 'layers'} ${names(p.reference)} ${p.reference.length === 1 ? 'is' : 'are'} never changed.`);
    }
    notes.hidden = !notes.childElementCount;
    const btn = ctrl?.button('replace');
    if (btn) btn.disabled = !ok;
    return ok;
  };

  const ok = update();
  ctrl = openDialog({
    title: 'Replace color',
    cls: 'dlg-replace',
    width: 640,
    body: [
      h('div', { class: 'rc-colors' }, fromPick.el, h('span', { class: 'rc-arrow', 'aria-hidden': 'true' }, '→'), toPick.el),
      h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Where'), cards.el),
      h('div', { class: 'rc-result' }, summary, notes, problem),
    ],
    focus: ok ? undefined : 'dialog',
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Replace', value: 'replace', kind: 'primary', default: true, disabled: !ok,
        title: 'Replace the color (one undo step)',
        onClick: () => {
          const r = replaceColor(ed, { scope, from, to });
          if (r.problem || !r.pixels) {
            update();
            return false;
          }
          const skipped = r.locked.length ? ` · skipped locked ${names(r.locked)}` : '';
          ed.status(`Replaced ${plural(r.pixels, 'pixel')} of ${pal.nameOf(from)} with ${pal.nameOf(to)} in ${plural(r.drawingsHit, 'drawing')}${skipped}`);
          return true;
        },
      },
    ],
  });
  update();
  return ctrl;
}

export function init(ed) {
  shortcuts.handle('edit.replace-color', guarded(() => { if (!dialogOpen()) openReplaceDialog(ed); }));
}
