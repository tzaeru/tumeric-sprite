// Color variants (Sprite › Color variants…, model in variants.js): the same drawing with some
// palette colors swapped, each exported as files of its own, <name>@<variant>.
//
// The dialog lists the variants (the drawing itself first), adds, renames and deletes them, and
// edits the picked one's colors with the color-map editor (ui/color-map.js; Moods… has it too):
// click a color the sprite uses, then the palette color it becomes. A preview shows the current
// frame as the game would. It works on a draft: Done applies it as one undo step and shows the
// picked variant on the canvas.
//
// On the canvas (editor.variant, emits 'variant'): a variant being shown is drawn through its
// colors, in the view and the preview panel; drawing still edits the drawing's own pixels. A chip
// over the canvas names it, switches to another and goes back to the drawing (×); K steps through
// them. Which one is shown is view state, never saved.

import * as shortcuts from '../shortcuts.js';
import { compositeFrame } from '../doc.js';
import { baseName, exportPlan } from '../docio.js';
import { guarded } from '../tools/index.js';
import { ICONS } from '../icons.js';
import { plural } from '../util.js';
import { MAX_VARIANTS, VARIANT_SEP, copyVariant, newVariantName, recolorRect, variantLut, variantNameProblem } from '../variants.js';
import { colorMapEditor, paintSwatch } from './color-map.js';
import { openDialog, dialogOpen } from './dialog-base.js';
import { usedColors } from './palette-panel.js';
import { h } from './dom.js';

const PREVIEW_MAX = 224; // px, the dialog's preview box
let ed;
let chip;

// ---------- what the canvas shows ----------

export function showVariant(v) {
  const next = v && ed.doc?.variants.includes(v) ? v : null;
  if (next === ed.variant) return;
  ed.variant = next;
  syncChip();
  ed.emit('variant', next);
}

// K: the drawing, then each variant in turn, then the drawing again.
function stepVariant() {
  const list = ed.doc?.variants ?? [];
  if (!list.length) {
    ed.status('This sprite has no color variants: Sprite › Color variants… adds one', 'warn');
    return;
  }
  const next = list[list.indexOf(ed.variant) + 1] ?? null;
  showVariant(next);
  ed.status(next ? `Showing the color variant “${next.name}” (drawing edits the drawing itself)` : 'Showing the drawing’s own colors');
}

function buildChip() {
  const pick = h('select', { class: 'va-pick', 'aria-label': 'Color variant shown', title: 'The color variant the canvas shows' });
  pick.addEventListener('change', () => {
    showVariant(ed.doc.variants[Number(pick.value)] ?? null);
    pick.blur();
  });
  const edit = h('button', {
    type: 'button', class: 'icon-btn ghost va-edit', html: ICONS.variants, title: 'Edit the color variants…',
    'aria-label': 'Edit the color variants', onclick: () => shortcuts.run('sprite.variants', { source: 'button' }),
  });
  const close = h('button', {
    type: 'button', class: 'icon-btn ghost va-close', html: ICONS.close,
    title: 'Show the drawing’s own colors', 'aria-label': 'Show the drawing’s own colors', onclick: () => showVariant(null),
  });
  chip = h('div', { class: 'va-chip', role: 'toolbar', 'aria-label': 'Color variant', hidden: true },
    h('span', { class: 'va-label caps', title: 'A color variant is shown: drawing still edits the drawing’s own pixels' }, 'Variant'),
    pick, edit, close);
  chip.pick = pick;
  ed.view.container.append(chip);
}

function syncChip() {
  const v = ed.variant;
  chip.hidden = !v;
  if (!v) return;
  chip.pick.textContent = '';
  ed.doc.variants.forEach((x, i) => chip.pick.append(h('option', { value: String(i) }, x.name)));
  chip.pick.value = String(ed.doc.variants.indexOf(v));
}

// ---------- the dialog ----------

function openVariantsDialog() {
  const doc = ed.doc;
  const pal = ed.palette;
  if (!doc || !pal) return null;
  // The draft: copies, each remembering the variant it came from (null: new).
  const draft = doc.variants.map((v) => ({ ...copyVariant(v), from: v }));
  let current = draft.find((d) => d.from === ed.variant) ?? draft[0] ?? null;
  // The colors to map: the palette colors the sprite uses (off-palette ones cannot be swapped).
  const used = usedColors(doc, pal, null).map((c) => pal.indexOf(c)).filter((i) => i >= 0);

  const list = h('div', { class: 'va-list', role: 'listbox', 'aria-label': 'Color variants' });
  const addBtn = h('button', { type: 'button', class: 'va-add', onclick: () => add() }, h('span', { class: 'va-add-icon', html: ICONS.plus }), 'New variant');
  const nameIn = h('input', { type: 'text', class: 'va-name', spellcheck: false, autocomplete: 'off', 'aria-label': 'Variant name' });
  const nameErr = h('div', { class: 'fld-error va-name-err', hidden: true });
  const delBtn = h('button', { type: 'button', class: 'danger va-delete', onclick: () => remove() }, 'Delete');
  const files = h('div', { class: 'va-files muted' });
  const cmap = colorMapEditor(pal, {
    label: 'Colors this sprite uses', empty: 'Nothing painted in palette colors yet',
    onPick: (map) => { if (current) { current.map = map; renderAll(); } },
  });
  const canvas = h('canvas', { class: 'va-preview-canvas' });
  const previewNote = h('div', { class: 'va-preview-note muted' });
  const editor = h('div', { class: 'va-editor' });
  const empty = h('div', { class: 'va-empty muted' });

  // ---- list ----
  const renderList = () => {
    list.textContent = '';
    const row = (d, label, sub) => {
      const el = h('button', {
        type: 'button', class: `va-item${d === current ? ' on' : ''}`, role: 'option', 'aria-selected': String(d === current),
        dataset: { name: d?.name ?? '' }, onclick: () => { current = d; renderAll(); },
      }, h('span', { class: 'va-item-name' }, label), sub);
      list.append(el);
    };
    row(null, 'The drawing', h('span', { class: 'va-item-sub muted' }, 'its own colors'));
    for (const d of draft) {
      const n = Object.keys(d.map).length;
      const chips = h('span', { class: 'va-item-sub' });
      for (const b of Object.values(d.map).slice(0, 6)) {
        const s = h('span', { class: 'va-dot' });
        paintSwatch(s, pal.colors[b] ?? 0);
        chips.append(s);
      }
      if (!n) chips.append(h('span', { class: 'muted' }, 'no colors swapped'));
      row(d, d.name || '(no name)', chips);
    }
    addBtn.disabled = draft.length >= MAX_VARIANTS;
  };

  // ---- the preview: this frame as the game shows it, through the map ----
  const renderPreview = () => {
    const W = doc.width;
    const H = doc.height;
    const px = compositeFrame(doc, ed.frame, { mode: 'export' });
    const lut = variantLut(pal, current);
    if (lut) recolorRect(px, W, { x: 0, y: 0, w: W, h: H }, lut);
    canvas.width = W;
    canvas.height = H;
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.buffer), W, H), 0, 0);
    const scale = Math.max(1, Math.floor(PREVIEW_MAX / Math.max(W, H)));
    const fit = Math.min(1, PREVIEW_MAX / (Math.max(W, H) * scale));
    canvas.style.width = `${Math.round(W * scale * fit)}px`;
    canvas.style.height = `${Math.round(H * scale * fit)}px`;
    previewNote.textContent = `Frame ${ed.frame + 1}${current ? `, ${current.name || 'the new variant'}` : ', the drawing'} as in the game`;
  };

  // ---- name, files, buttons ----
  let ctrl = null;
  let named; // the variant whose name the name field shows
  const problem = () => {
    for (const d of draft) {
      const p = variantNameProblem(d.name, draft.filter((x) => x !== d).map((x) => x.name));
      if (p) return [d, p];
    }
    return null;
  };
  const renderAll = () => {
    renderList();
    const on = !!current;
    editor.hidden = !on;
    empty.hidden = on;
    nameIn.hidden = delBtn.hidden = !on;
    if (on && named !== current) nameIn.value = current.name; // not while it is being typed
    named = current;
    const bad = problem();
    const mine = bad && bad[0] === current ? bad[1] : '';
    nameErr.textContent = mine;
    nameErr.hidden = !mine;
    nameIn.classList.toggle('invalid', !!mine);
    if (on) cmap.set(current.map, used);
    renderPreview();
    const plan = exportPlan({ ...doc, variants: draft });
    const sep = plan.mode === 'strip' ? '-' : VARIANT_SEP;
    const vn = `${plan.name}${sep}${current?.name || '…'}`;
    const scene = plan.scenes.length > 0;
    files.textContent = !on ? `Save exports each variant beside ${plan.name}, as ${plan.name}${sep}<variant>: the same files and animations in its colors.`
      : plan.mode === 'strip' ? `Exports as ${plan.variants.find((v) => v.name === current.name)?.files.map(baseName).join(' and ') || `${vn}.png`}, beside ${plan.name}.`
        : plan.mode === 'layers' ? `Exports as ${scene ? `${vn}.tscn and ` : ''}the folder ${vn}/, beside ${plan.name}.`
          : `Exports as ${vn}.png, .tres${scene ? ' and .tscn' : ''}, beside ${plan.name}.`;
    const done = ctrl?.button('done');
    if (done) {
      done.disabled = !!bad;
      done.title = bad ? `“${bad[0].name}”: ${bad[1]}` : 'Apply the changes (one undo step) and show the picked variant on the canvas';
    }
  };
  empty.append('The drawing’s own colors. Add a variant to give it other colors: a red and a blue door, a villager in other clothes.');

  const add = () => {
    const d = { name: newVariantName(draft.map((x) => x.name)), map: {}, from: null };
    draft.push(d);
    current = d;
    renderAll();
    nameIn.focus();
    nameIn.select();
  };
  const remove = () => {
    if (!current) return;
    const i = draft.indexOf(current);
    draft.splice(i, 1);
    current = draft[Math.min(i, draft.length - 1)] ?? null;
    renderAll();
  };
  nameIn.addEventListener('input', () => {
    if (!current) return;
    current.name = nameIn.value.trim();
    renderAll();
  });
  editor.append(
    h('div', { class: 'va-cols' },
      h('div', { class: 'va-col' }, h('div', { class: 'caps va-head' }, 'Colors it uses'), cmap.rows),
      h('div', { class: 'va-col' }, h('div', { class: 'va-head-row' }, h('span', { class: 'caps va-head' }, 'Becomes'), cmap.ramp), cmap.grid, cmap.hint)));
  const body = h('div', { class: 'va-body' },
    h('div', { class: 'va-side' }, list, addBtn, h('div', { class: 'va-preview' }, canvas, previewNote)),
    h('div', { class: 'va-main' },
      h('div', { class: 'va-name-row' }, nameIn, delBtn),
      nameErr, empty, editor, files));

  ctrl = openDialog({
    title: 'Color variants',
    cls: 'dlg-variants',
    width: 860,
    body,
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Done', value: 'done', kind: 'primary', default: true,
        onClick: () => {
          if (problem()) return false;
          const changed = draft.length !== doc.variants.length
            || draft.some((d, i) => d.from !== doc.variants[i] || JSON.stringify(copyVariant(d)) !== JSON.stringify(copyVariant(d.from)));
          if (changed) {
            ed.history.change('Color variants', () => {
              doc.variants = draft.map((d) => (d.from ? Object.assign(d.from, copyVariant(d)) : copyVariant(d)));
            });
          }
          const shown = current ? doc.variants[draft.indexOf(current)] : null;
          showVariant(shown);
          syncChip();
          ed.status(changed
            ? `${plural(doc.variants.length, 'color variant')}${shown ? ` · showing “${shown.name}”` : ''} · Save writes their files`
            : shown ? `Showing the color variant “${shown.name}”` : 'Showing the drawing’s own colors');
          return true;
        },
      },
    ],
  });
  renderAll();
  return ctrl;
}

// ---------- init ----------

export function init(editor) {
  ed = editor;
  ed.variant = null;
  buildChip();
  shortcuts.handle('sprite.variants', guarded(() => { if (!dialogOpen()) openVariantsDialog(); }));
  shortcuts.handle('view.variant', guarded(stepVariant));
  ed.on('doc', () => { ed.variant = null; syncChip(); });
  // An undo may take the shown variant away, or rename it.
  ed.on('structure', () => {
    if (ed.variant && !ed.doc.variants.includes(ed.variant)) showVariant(null);
    else syncChip();
  });
}
