// Moods (Sprite › Moods…, Shift+M; model in moods.js): the game's night, dusk, a memory, in a
// project that keeps moods (project.moods = {dir, fade_ms, hint}; elsewhere there is no menu
// entry, key or server route for them). Each is a file of the game, <dir>/<name>.json, mapping
// colors to the colors they become in that mood; the game draws the whole room through it. The
// dialog lists them, adds, renames and deletes them, and edits the picked one's colors with the
// color-map editor of Color variants… (ui/color-map.js): the colors this sprite uses, or the
// whole palette, since a mood is game-wide and maps colors other sprites use too. A preview shows
// the current frame in the mood, lit where the Light layer is. Done saves the moods that changed
// (one file each) and shows the picked one on the canvas; Delete… deletes one mood's file, after
// asking.
//
// On the canvas (editor.mood, emits 'mood'): the view and the preview panel draw through the
// shown mood with the game's rule (moods.js), lit where the sprite's Light layer is; drawing still
// edits the drawing's own pixels. A chip over the canvas, beside the color variant's, names it,
// switches to another, dithers it in as the game does (over fade_ms) and goes back to the drawing (×).

import * as api from '../api.js';
import * as shortcuts from '../shortcuts.js';
import { compositeFrame } from '../doc.js';
import { guarded } from '../tools/index.js';
import { ICONS } from '../icons.js';
import { plural } from '../util.js';
import { recolorRect, shownLut } from '../variants.js';
import { applyMood, hexMapOf, indexMapOf, moodLut, moodNameProblem, newMoodName, pixelOf } from '../moods.js';
import { colorMapEditor, paintSwatch } from './color-map.js';
import { ask, openDialog, dialogOpen } from './dialog-base.js';
import { usedColors } from './palette-panel.js';
import { h } from './dom.js';

const PREVIEW_MAX = 224; // px, the dialog's preview box
let ed;
let chip;
let known = []; // the moods' names, as the last listing found them (the chip's choices)
let fade = 0; // the running dither-in's animation frame

// The project's moods folder, a mood's file in it, and how long the game takes to dither a mood
// in (0: it does not say, so there is nothing to play).
const moodsDir = () => ed.project.moods.dir;
const moodFile = (name) => `${moodsDir()}/${name}.json`;
const fadeMs = () => (ed.project.moods.fade_ms > 0 ? ed.project.moods.fade_ms : 0);

// ---------- what the canvas shows ----------

export function showMood(mood) {
  cancelAnimationFrame(fade);
  ed.mood = mood ? { name: mood.name, map: mood.map, lut: moodLut(mood.map), progress: 1 } : null;
  syncChip();
  ed.emit('mood', ed.mood);
}

// The shown mood dithers in from the drawing's own colors, as the game changes moods.
function ditherIn() {
  const m = ed.mood;
  const ms = fadeMs();
  if (!m || !ms) return;
  cancelAnimationFrame(fade);
  const t0 = performance.now();
  const step = (t) => {
    if (ed.mood !== m) return;
    m.progress = Math.min(1, (t - t0) / ms);
    ed.emit('mood', m);
    if (m.progress < 1) fade = requestAnimationFrame(step);
  };
  m.progress = 0;
  ed.emit('mood', m);
  fade = requestAnimationFrame(step);
}

async function pickMood(name) {
  if (!name) return showMood(null);
  try {
    const m = await api.getMood(name);
    showMood({ name, map: m.map });
    ed.status(`Showing the mood “${name}” (drawing edits the drawing’s own colors)`);
  } catch (e) {
    ed.status(`Could not read the mood “${name}”: ${e.message}`, 'error');
  }
}

function buildChip() {
  const pick = h('select', { class: 'va-pick', 'aria-label': 'Mood shown', title: `The mood the canvas shows (the game’s ${moodsDir()})` });
  pick.addEventListener('change', () => { pickMood(pick.value); pick.blur(); });
  const play = h('button', {
    type: 'button', class: 'icon-btn ghost mo-play', html: ICONS.play, title: `Dither the mood in, as the game does when it changes (${fadeMs() / 1000} s)`,
    'aria-label': 'Dither the mood in', onclick: ditherIn, hidden: !fadeMs(),
  });
  const edit = h('button', {
    type: 'button', class: 'icon-btn ghost mo-edit', html: ICONS.moon, title: 'Edit the moods…',
    'aria-label': 'Edit the moods', onclick: () => shortcuts.run('view.moods', { source: 'button' }),
  });
  const close = h('button', {
    type: 'button', class: 'icon-btn ghost mo-close', html: ICONS.close,
    title: 'Show the drawing’s own colors', 'aria-label': 'Show the drawing’s own colors', onclick: () => showMood(null),
  });
  chip = h('div', { class: 'va-chip mo-chip', role: 'toolbar', 'aria-label': 'Mood', hidden: true },
    h('span', { class: 'va-label mo-label caps', title: 'A mood of the game is shown, lit where the Light layer is: drawing still edits the drawing’s own pixels' }, 'Mood'),
    pick, play, edit, close);
  chip.pick = pick;
  // Beside the color variant's chip, top right: both go into one row.
  const variant = ed.view.container.querySelector('.va-chip:not(.mo-chip)');
  const row = h('div', { class: 'canvas-chips' });
  ed.view.container.append(row);
  if (variant) row.append(variant);
  row.append(chip);
}

function syncChip() {
  const m = ed.mood;
  chip.hidden = !m;
  if (!m) return;
  chip.pick.textContent = '';
  for (const n of new Set([...known, m.name])) chip.pick.append(h('option', { value: n }, n));
  chip.pick.value = m.name;
}

// ---------- the dialog ----------

function openMoodsDialog() {
  const doc = ed.doc;
  const pal = ed.palette;
  if (!doc || !pal) return null;
  // Drafts, one per mood: {orig (its file's name, null: new), name, version, map (#rrggbb), saved
  // (the map as loaded), keys, unreadable, loaded}.
  const drafts = [];
  let current = null;
  let whole = false; // the source list: this sprite's colors, or the whole palette
  const used = usedColors(doc, pal, null).map((c) => pal.indexOf(c)).filter((i) => i >= 0);
  const all = Array.from(pal.colors, (c, i) => i).filter((i) => pal.indexOf(pal.colors[i]) === i);
  const lightLayer = doc.layers.find((l) => l.light);

  const list = h('div', { class: 'va-list', role: 'listbox', 'aria-label': 'Moods' }, h('span', { class: 'muted' }, `Reading ${moodsDir()}…`));
  const addBtn = h('button', { type: 'button', class: 'va-add', onclick: () => add() }, h('span', { class: 'va-add-icon', html: ICONS.plus }), 'New mood');
  const nameIn = h('input', { type: 'text', class: 'va-name', spellcheck: false, autocomplete: 'off', 'aria-label': 'Mood name' });
  const nameErr = h('div', { class: 'fld-error va-name-err', hidden: true });
  const delBtn = h('button', { type: 'button', class: 'danger va-delete', onclick: () => remove() }, 'Delete…');
  const srcSprite = h('button', { type: 'button', class: 'seg-btn text mo-src-sprite', title: 'List the colors this sprite uses', onclick: () => { whole = false; renderAll(); } }, 'This sprite’s');
  const srcAll = h('button', { type: 'button', class: 'seg-btn text mo-src-all', title: 'List every palette color: a mood is the game’s, for every sprite', onclick: () => { whole = true; renderAll(); } }, 'Whole palette');
  const more = h('div', { class: 'mo-more' });
  const notes = h('div', { class: 'mo-notes muted' });
  const files = h('div', { class: 'va-files muted' });
  const canvas = h('canvas', { class: 'va-preview-canvas' });
  const previewNote = h('div', { class: 'va-preview-note muted' });
  const editor = h('div', { class: 'va-editor' });
  const empty = h('div', { class: 'va-empty muted' });
  const cmap = colorMapEditor(pal, {
    label: 'Colors the mood maps', empty: 'Nothing painted in palette colors yet: switch to the whole palette',
    onPick: (map) => {
      if (!current) return;
      current.map = hexMapOf(map, indexMapOf(current.map, pal).extra, pal);
      renderAll();
    },
  });

  // ---- list ----
  const renderList = () => {
    list.textContent = '';
    const row = (d, label, sub) => list.append(h('button', {
      type: 'button', class: `va-item${d === current ? ' on' : ''}`, role: 'option', 'aria-selected': String(d === current),
      dataset: { name: d?.name ?? '' }, onclick: () => { current = d; renderAll(); },
    }, h('span', { class: 'va-item-name' }, label), sub));
    row(null, 'No mood', h('span', { class: 'va-item-sub muted' }, 'the drawing’s own colors'));
    for (const d of drafts) {
      const chips = h('span', { class: 'va-item-sub' });
      for (const b of Object.values(d.map).slice(0, 6)) {
        const s = h('span', { class: 'va-dot' });
        paintSwatch(s, pixelOf(b));
        chips.append(s);
      }
      const n = Object.keys(d.map).length;
      chips.append(h('span', { class: 'muted' }, n ? plural(n, 'color') : 'no colors mapped'));
      row(d, `${d.name || '(no name)'}${dirty(d) ? ' •' : ''}`, chips);
    }
  };

  const dirty = (d) => d.orig !== d.name || JSON.stringify(d.map) !== JSON.stringify(d.saved);
  const problem = () => {
    for (const d of drafts) {
      const p = moodNameProblem(d.name, drafts.filter((x) => x !== d).map((x) => x.name));
      if (p) return [d, p];
    }
    return null;
  };

  // ---- the preview: this frame in the mood, as the game draws it ----
  const renderPreview = () => {
    const W = doc.width;
    const H = doc.height;
    const r = { x: 0, y: 0, w: W, h: H };
    const px = compositeFrame(doc, ed.frame, { mode: 'export' });
    const lut = shownLut(ed);
    if (lut) recolorRect(px, W, r, lut);
    const mood = current && moodLut(current.map);
    if (mood) applyMood(px, W, r, mood, lightLayer?.cels[ed.frame]?.pixels ?? null);
    canvas.width = W;
    canvas.height = H;
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.buffer), W, H), 0, 0);
    const scale = Math.max(1, Math.floor(PREVIEW_MAX / Math.max(W, H)));
    const fit = Math.min(1, PREVIEW_MAX / (Math.max(W, H) * scale));
    canvas.style.width = `${Math.round(W * scale * fit)}px`;
    canvas.style.height = `${Math.round(H * scale * fit)}px`;
    previewNote.textContent = `Frame ${ed.frame + 1}${current ? ` at ${current.name || 'the new mood'}` : ''}${current && lightLayer ? `, lit by “${lightLayer.name}”` : ''}`;
  };

  // ---- name, notes, buttons ----
  let ctrl = null;
  let named;
  const renderAll = () => {
    renderList();
    const on = !!current;
    editor.hidden = !on;
    empty.hidden = on;
    nameIn.hidden = delBtn.hidden = !on;
    if (on && named !== current) nameIn.value = current.name;
    named = current;
    const bad = problem();
    const mine = bad && bad[0] === current ? bad[1] : '';
    nameErr.textContent = mine;
    nameErr.hidden = !mine;
    nameIn.classList.toggle('invalid', !!mine);
    for (const [b, pressed] of [[srcSprite, !whole], [srcAll, whole]]) {
      b.classList.toggle('active', pressed);
      b.setAttribute('aria-pressed', String(pressed));
    }
    more.textContent = '';
    notes.textContent = '';
    if (on) {
      const { map, extra } = indexMapOf(current.map, pal);
      cmap.set(map, whole ? all : used);
      const others = Object.keys(map).filter((i) => !used.includes(Number(i))).length;
      if (!whole && others) {
        more.append(`${plural(others, 'more color')} mapped that this sprite does not use. `,
          h('button', { type: 'button', class: 'link mo-show-all', onclick: () => { whole = true; renderAll(); } }, 'See them all'));
      }
      const outside = Object.keys(extra).length;
      if (outside) notes.append(h('p', {}, `${plural(outside, 'color')} outside this palette ${outside === 1 ? 'is' : 'are'} mapped too, kept as ${outside === 1 ? 'it is' : 'they are'}.`));
      const unread = current.unreadable?.length ?? 0;
      if (unread) notes.append(h('p', { class: 'mo-warn' }, `${unread} ${unread === 1 ? 'entry in the file is' : 'entries in the file are'} not two #rrggbb colors: dropped when you save.`));
      if (current.keys?.length) notes.append(h('p', {}, `Also in the file, kept as ${current.keys.length === 1 ? 'it is' : 'they are'}: ${current.keys.join(', ')}.`));
      if (current.orig && current.orig !== current.name) notes.append(h('p', {}, `Done renames ${moodFile(current.orig)}; dialogue and rooms that name “${current.orig}” need the new name.`));
      if (!lightLayer) notes.append(h('p', {}, 'No Light layer: right-click a layer’s name › Light layer makes one; where it is drawn, the room keeps its colors.'));
    }
    // How the game comes to show a mood is the project's to say (moods.hint, with {name}).
    const hint = String(ed.project.moods.hint ?? '').replaceAll('{name}', current?.name || '…');
    files.textContent = on
      ? `Saved as ${moodFile(current.name || '…')}.${hint ? ` ${hint}` : ''}`
      : `A mood draws the game’s colors as others: night, dusk, a memory. It is the game’s, for every room, saved in ${moodsDir()}/.`;
    renderPreview();
    const done = ctrl?.button('done');
    if (done) {
      done.disabled = !!bad;
      done.title = bad ? `“${bad[0].name}”: ${bad[1]}` : 'Save the moods that changed and show the picked one on the canvas';
    }
  };
  empty.append('The drawing’s own colors. Pick a mood to paint its colors, or add one: night, dusk, a memory.');

  const add = () => {
    const d = { orig: null, name: newMoodName(drafts.map((x) => x.name)), version: null, map: {}, saved: null, keys: [], unreadable: [] };
    drafts.push(d);
    current = d;
    renderAll();
    nameIn.focus();
    nameIn.select();
  };
  // Only this mood's file, and only after asking; a new mood is just dropped.
  const remove = async () => {
    const d = current;
    if (!d) return;
    if (d.orig) {
      const sure = await ask({
        title: 'Delete mood', icon: 'warn',
        message: `Delete the mood “${d.orig}”?`,
        detail: `This deletes ${moodFile(d.orig)} now (Cancel in Moods does not bring it back). Rooms and dialogue that name it will show no mood.`,
        buttons: [{ label: 'Cancel', value: null }, { label: 'Delete', value: 'delete', kind: 'danger', default: true }],
      });
      if (sure !== 'delete') return;
      try {
        await api.deleteMood(d.orig, d.version);
      } catch (e) {
        ctrl.setError(`Could not delete ${d.orig}: ${e.message}`);
        return;
      }
      if (ed.mood?.name === d.orig) showMood(null);
      known = known.filter((n) => n !== d.orig);
      ed.status(`Deleted the mood “${d.orig}” (${moodFile(d.orig)})`);
    }
    const i = drafts.indexOf(d);
    drafts.splice(i, 1);
    current = drafts[Math.min(i, drafts.length - 1)] ?? null;
    renderAll();
  };
  nameIn.addEventListener('input', () => {
    if (!current) return;
    current.name = nameIn.value.trim();
    renderAll();
  });

  editor.append(
    h('div', { class: 'va-cols' },
      h('div', { class: 'va-col' },
        h('div', { class: 'va-head-row' }, h('span', { class: 'caps va-head' }, 'Colors'),
          h('div', { class: 'seg mo-src', role: 'group', 'aria-label': 'Which colors to list' }, srcSprite, srcAll)),
        cmap.rows, more),
      h('div', { class: 'va-col' }, h('div', { class: 'va-head-row' }, h('span', { class: 'caps va-head' }, 'Becomes'), cmap.ramp), cmap.grid, cmap.hint)));
  const body = h('div', { class: 'va-body' },
    h('div', { class: 'va-side' }, list, addBtn, h('div', { class: 'va-preview' }, canvas, previewNote)),
    h('div', { class: 'va-main' },
      h('div', { class: 'va-name-row' }, nameIn, delBtn),
      nameErr, empty, editor, notes, files));

  const save = async () => {
    if (problem()) return false;
    let n = 0;
    for (const d of drafts) {
      if (!dirty(d)) continue;
      const out = await api.putMood(d.name, d.map, d.version, d.orig && d.orig !== d.name ? d.orig : null);
      Object.assign(d, { orig: d.name, version: out.version, map: out.map, saved: out.map });
      n++;
    }
    known = drafts.map((d) => d.name);
    if (current) showMood({ name: current.name, map: current.map });
    else showMood(null);
    ed.status(`${n ? `Saved ${plural(n, 'mood')} in ${moodsDir()} · ` : ''}${current ? `showing “${current.name}”` : 'showing the drawing’s own colors'}`);
    return true;
  };

  ctrl = openDialog({
    title: 'Moods',
    cls: 'dlg-variants dlg-moods',
    width: 900,
    body,
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'Done', value: 'done', kind: 'primary', default: true, onClick: save },
    ],
  });
  renderAll();
  (async () => {
    const listing = await api.listMoods();
    const loaded = await Promise.all(listing.moods.map((m) => api.getMood(m.name)));
    if (ctrl.closed) return;
    for (const m of loaded) drafts.push({ orig: m.name, name: m.name, version: m.version, map: m.map, saved: m.map, keys: m.keys, unreadable: m.unreadable });
    known = drafts.map((d) => d.name);
    current = drafts.find((d) => d.name === ed.mood?.name) ?? drafts[0] ?? null;
    if (listing.skipped.length) ctrl.setError(`Not moods the editor can read, left alone: ${listing.skipped.map((f) => `${moodsDir()}/${f}`).join(', ')}`);
    renderAll();
  })().catch((e) => {
    if (!ctrl.closed) ctrl.setError(`Could not read ${moodsDir()}: ${e.message}`);
  });
  return ctrl;
}

// ---------- init ----------

export function init(editor) {
  ed = editor;
  ed.mood = null;
  if (!ed.project.moods) return; // no moods: no chip, and nothing handles view.moods
  buildChip();
  shortcuts.handle('view.moods', guarded(() => { if (!dialogOpen()) openMoodsDialog(); }));
}
