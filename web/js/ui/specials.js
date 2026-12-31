// Special values in the page (the model is ../specials.js, the tool ../tools/specials.js): the small
// editor a click on a pixel opens, the marks over the canvas, the button that lists every value of the
// sprite, and the dialog for the project's own list of them.
//
// They stay out of the way until they are wanted: marks show with the tool (S), or with every tool once
// that is switched on (Shift+S, editor.showSpecials), and the button beside the view controls is there
// only when the sprite has some. The editor offers the kinds the project names (its setting `specials`)
// and takes any other key too; a new kind goes into tumeric-sprite.json from here.

import * as api from '../api.js';
import * as shortcuts from '../shortcuts.js';
import * as specials from '../specials.js';
import { layerDrawings, drawingLetter, drawingUsage, formatFrameList } from '../doc.js';
import { ensureSideDrawing } from '../proposal.js';
import { setSpecials } from '../project.js';
import { guarded, layerProblem } from '../tools/index.js';
import { ICONS } from '../icons.js';
import { plural } from '../util.js';
import { openPopover, closePopup, popupAnchor } from './popup.js';
import { openDialog, dialogOpen } from './dialog-base.js';
import { h } from './dom.js';

let ed = null;
let last = null; // {key, value} given last: Shift+click and drags repeat it
let hover = null; // the pixel under the pointer
let open = null; // the pixel whose editor is open
let flash = null; // a pixel the list went to
let putting = false; // while put() changes them

export const lastValue = () => last;
const kinds = () => ed.project.specials;
const kindOf = (key) => specials.kindOf(kinds(), key);
const nameOf = (key) => kindOf(key)?.name ?? key;
const dot = (key) => h('span', { class: 'sv-dot', style: { background: specials.colorOf(kinds(), key) } });

// ---------- changing them ----------
// Sets a value on a pixel of the current layer's drawing (undefined: takes it away), in one undo
// step; an empty frame gets its drawing. False when nothing changed.
export function put(editor, x, y, key, value) {
  putting = true;
  try {
    return change(editor, x, y, key, value);
  } finally {
    putting = false;
  }
}

function change(editor, x, y, key, value) {
  const layer = editor.currentLayer();
  const had = layer.cels[editor.frame];
  if (!had && value === undefined) return false;
  const label = value === undefined ? 'Remove special value' : 'Special value';
  return !!editor.history.group(label, () => {
    if (!had) editor.history.change('New drawing', () => { ensureSideDrawing(editor.doc, layer, editor.frame); });
    const d = layer.cels[editor.frame];
    editor.history.setSpecials(d, specials.withValue(d.specials, x, y, key, value), label);
  });
}

// ---------- what is shown ----------
// The special values that the visible layers show in this frame, bottom layer first: {x, y, key,
// value, layer, current}. Those of floating pixels are where the pixels are.
export function shownSpecials(editor) {
  const out = [];
  const fl = editor.selection?.floating;
  editor.doc?.layers.forEach((layer, i) => {
    if (!layer.visible) return;
    const add = (list, dx = 0, dy = 0) => {
      for (const [x, y, key, value] of list) out.push({ x: x + dx, y: y + dy, key, value, layer, current: i === editor.layer });
    };
    add(layer.cels[editor.frame]?.specials ?? specials.NONE);
    if (fl?.layer === layer && fl.specials) add(fl.specials, fl.x, fl.y);
  });
  return out;
}

const marksOn = () => !!ed.doc && !ed.playing && (ed.tool === 'specials' || ed.showSpecials);

// A frame around each pixel that has one, in its color (two: half and half), fainter for the other
// layers; the pixel under the pointer says what it holds.
function drawMarks(ctx, view) {
  if (!marksOn()) return;
  const s = view.scale;
  const px = view.devicePx(1);
  const byPixel = new Map();
  for (const m of shownSpecials(ed)) {
    const id = `${m.x},${m.y}`;
    if (!byPixel.has(id)) byPixel.set(id, []);
    byPixel.get(id).push(m);
  }
  // At least 7 px, so a mark can be seen in a room that is zoomed out.
  const size = Math.max(s, 7 * px);
  const box = (x, y) => [view.ox + x * s + (s - size) / 2, view.oy + y * s + (s - size) / 2];
  for (const list of byPixel.values()) {
    const [x, y] = box(list[0].x, list[0].y).map(Math.round);
    const w = Math.round(size);
    const line = Math.min(2 * px, w / 3);
    ctx.globalAlpha = list.some((m) => m.current) ? 1 : 0.55;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.75)';
    ctx.fillRect(x - px, y - px, w + 2 * px, px);
    ctx.fillRect(x - px, y + w, w + 2 * px, px);
    ctx.fillRect(x - px, y, px, w);
    ctx.fillRect(x + w, y, px, w);
    list.forEach((m, i) => {
      const from = Math.round((w * i) / list.length);
      const to = Math.round((w * (i + 1)) / list.length);
      ctx.fillStyle = specials.colorOf(kinds(), m.key);
      ctx.fillRect(x + from, y, to - from, line);
      ctx.fillRect(x + from, y + w - line, to - from, line);
      if (!i) ctx.fillRect(x, y, line, w);
      if (i === list.length - 1) ctx.fillRect(x + w - line, y, line, w);
    });
  }
  ctx.globalAlpha = 1;
  const at = open ?? flash;
  if (at) {
    const [x, y] = box(at.x, at.y);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = px;
    ctx.strokeRect(Math.round(x) - 2.5 * px, Math.round(y) - 2.5 * px, Math.round(size) + 5 * px, Math.round(size) + 5 * px);
  }
  const told = !open && (flash ?? hover);
  const here = told && byPixel.get(`${told.x},${told.y}`);
  if (here) drawLabel(ctx, view, here, box(told.x, told.y), size);
}

function drawLabel(ctx, view, list, [x, y], size) {
  const px = view.dpr;
  const texts = list.map((m) => specials.text(nameOf(m.key), m.value).slice(0, 60));
  ctx.font = `${Math.round(12 * px)}px system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  const row = 17 * px;
  const w = Math.max(...texts.map((t) => ctx.measureText(t).width)) + 24 * px;
  const hgt = row * list.length + 6 * px;
  const left = x + size + 6 * px + w > view.canvas.width ? x - 6 * px - w : x + size + 6 * px;
  const top = Math.min(Math.max(2 * px, y), view.canvas.height - hgt - 2 * px);
  ctx.fillStyle = 'rgba(20, 19, 24, 0.92)';
  ctx.fillRect(left, top, w, hgt);
  texts.forEach((t, i) => {
    const mid = top + 3 * px + row * (i + 0.5);
    ctx.fillStyle = specials.colorOf(kinds(), list[i].key);
    ctx.fillRect(left + 7 * px, mid - 4 * px, 8 * px, 8 * px);
    ctx.fillStyle = '#ece7df';
    ctx.fillText(t, left + 20 * px, mid);
  });
}

// ---------- the editor of one pixel ----------
// The field for a value of a kind (null: a key the project does not name); null when it takes none.
function valueField(kind, value) {
  const label = kind ? kind.name : 'Value';
  if (kind && kind.value == null) return null;
  if (Array.isArray(kind?.value)) {
    const known = value == null || kind.value.includes(value);
    return h('select', { class: 'sv-value', 'aria-label': label },
      value == null ? h('option', { value: '' }, 'choose…') : null,
      known ? null : h('option', { value: String(value), selected: true }, `${value} (not one of them)`),
      kind.value.map((v) => h('option', { value: v, selected: v === value }, v)));
  }
  return h('input', {
    type: 'text', class: 'sv-value', value: specials.valueText(value), 'aria-label': label, spellcheck: false, autocomplete: 'off',
    inputmode: kind?.value === 'number' ? 'decimal' : null, placeholder: kind?.value === 'number' ? 'number' : kind ? 'text' : 'value, if it needs one',
  });
}

export function editPixel(x, y) {
  const doc = ed.doc;
  const layer = ed.currentLayer();
  const frame = ed.frame;
  const drawing = () => layer.cels[frame];
  const why = layerProblem(layer, 'give its pixels special values', 'drawing', ed);
  if (why) {
    ed.status(why, 'warn');
    return;
  }
  const rows = h('div', { class: 'sv-rows' });
  const add = h('div', { class: 'sv-add' });
  const error = h('div', { class: 'sv-error', role: 'alert' });
  let fields = []; // {key, kind, input, value (what the pixel has; undefined: not yet)}
  const say = (text = '') => { error.textContent = text; };

  // Puts what was typed on the pixel. False when it will not do.
  const commit = (f) => {
    if (!f.input) return true;
    const { value, problem } = specials.parseValue(f.kind, f.input.value);
    if (problem && f.value === undefined && !f.input.value.trim()) return true; // left empty: never added
    if (problem) { say(`${nameOf(f.key)}: ${problem}`); return false; }
    say();
    if (value !== f.value) {
      put(ed, x, y, f.key, value);
      f.value = value;
    }
    last = { key: f.key, value };
    return true;
  };
  const give = (key) => {
    const kind = kindOf(key);
    if (kind && kind.value != null) {
      render(key);
      return;
    }
    put(ed, x, y, key, null);
    last = { key, value: null };
    render();
  };

  const row = (key, value) => {
    const kind = kindOf(key);
    const f = { key, kind, value, input: valueField(kind, value) };
    f.input?.addEventListener('change', () => commit(f));
    f.input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && commit(f)) { e.preventDefault(); e.stopPropagation(); closePopup(); }
    });
    fields.push(f);
    return h('div', { class: 'sv-row', dataset: { key } }, dot(key),
      h('span', { class: 'sv-name', title: [key, kind?.note, kind ? null : 'Not one of the project’s special values'].filter(Boolean).join('\n') }, nameOf(key)),
      f.input ?? h('span', { class: 'sv-value none' }),
      kind ? null : h('button', { type: 'button', class: 'link', title: 'Offer it on every sprite of this project (tumeric-sprite.json)', onclick: () => keep(f) }, 'keep'),
      h('button', {
        type: 'button', class: 'icon-btn ghost', title: `Take ${nameOf(key)} away`, 'aria-label': `Take ${nameOf(key)} away`, html: ICONS.trash,
        onclick: () => { put(ed, x, y, key, undefined); render(); },
      }));
  };

  // Makes a key of this sprite one of the project's kinds.
  const keep = async (f) => {
    commit(f);
    const value = typeof f.value === 'number' ? 'number' : f.value == null ? null : 'text';
    try {
      learn(await api.putSpecial({ key: f.key, value }));
      ed.status(`“${f.key}” is now one of the project’s special values`);
      render();
    } catch (e) {
      say(e.message);
    }
  };

  // fresh: a key to give a value to, not on the pixel yet.
  const render = (fresh = null) => {
    fields = [];
    const here = specials.at(drawing()?.specials ?? specials.NONE, x, y);
    rows.replaceChildren(...here.map(([, , key, value]) => row(key, value)), ...(fresh ? [row(fresh, undefined)] : []));
    const has = new Set([...here.map((e) => e[2]), fresh]);
    const offered = kinds().filter((k) => !has.has(k.key));
    const key = h('input', { type: 'text', class: 'sv-key', placeholder: kinds().length ? 'another name' : 'a name, like sparks', 'aria-label': 'Name of another special value', spellcheck: false, autocomplete: 'off', maxlength: 64 });
    const addKey = () => {
      const k = key.value.trim().replace(/\s+/g, '-');
      if (!k) return;
      if (!specials.KEY_RE.test(k)) say('A name has letters, digits, _, -, . and : only, and starts with a letter, digit or _');
      else if (has.has(k)) say(`This pixel has “${k}” already`);
      else { say(); give(k); fields.find((f) => f.key === k)?.input?.focus(); }
    };
    key.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (key.value.trim()) addKey(); else closePopup(); }
    });
    add.replaceChildren(
      ...offered.map((k) => h('button', { type: 'button', class: 'sv-chip', title: k.note ?? `Add ${k.key}`, dataset: { key: k.key }, onclick: () => give(k.key) }, dot(k.key), k.name)),
      h('span', { class: 'sv-other' }, key, h('button', { type: 'button', title: 'Add it to this pixel', onclick: addKey }, 'Add')));
    fields.find((f) => f.key === fresh)?.input?.focus();
  };

  const frames = drawing() ? drawingUsage(layer, drawing()) : [];
  const notes = [
    frames.length > 1 ? `The same drawing is in frames ${formatFrameList(frames)}, and so are its values.` : null,
    layer.reference && !(layer.glow && ed.project.strips) ? 'This is a guide layer: its values stay out of the game.' : null,
  ].filter(Boolean);
  render();
  open = { x, y, render };
  const a = ed.view.toClient(x, y);
  const b = ed.view.toClient(x + 1, y + 1);
  openPopover({ left: b.x + 8, right: b.x + 8, top: a.y, bottom: a.y - 8 }, [
    h('div', { class: 'sv-head' }, h('b', {}, `Pixel ${x}, ${y}`), h('span', { class: 'muted' }, ` on “${layer.name}”`)),
    rows, add, error,
    notes.length ? h('p', { class: 'sv-note' }, notes.join(' ')) : null,
    h('button', { type: 'button', class: 'link sv-kinds', onclick: () => { closePopup(); openKinds(); } }, 'The project’s special values…'),
  ].filter(Boolean), {
    cls: 'sv-pop', label: `Special values of pixel ${x}, ${y}`,
    focus: fields.find((f) => f.input)?.input ?? add.querySelector('button, input'),
    onClose: (reason) => {
      open = null;
      ed.view.requestRender();
      const same = ed.doc === doc && ed.currentLayer() === layer && ed.frame === frame;
      if (reason !== 'escape' && same) for (const f of fields) commit(f);
    },
  });
  ed.view.requestRender();
}

// ---------- the list of all ----------
// Every value of the sprite, once for each drawing: {layer, l, d, f (its first frame), x, y, key, value}.
function everyValue() {
  return ed.doc.layers.flatMap((layer, l) => layerDrawings(layer).flatMap((d) => d.specials.map(([x, y, key, value]) => ({
    layer, l, d, f: layer.cels.indexOf(d), x, y, key, value,
  })))).reverse();
}

const LIST_MAX = 300;

function openList(at) {
  const all = everyValue();
  const go = (v) => {
    ed.setLayer(v.l);
    if (ed.currentCel() !== v.d) {
      ed.setFrame(v.f);
      ed.setFrameSel(v.f);
    }
    ed.setTool('specials');
    const here = { x: v.x, y: v.y };
    flash = here;
    const p = ed.view.toClient(v.x, v.y);
    const r = ed.view.canvas.getBoundingClientRect();
    if (p.x < r.left || p.y < r.top || p.x > r.right || p.y > r.bottom) ed.view.panBy(r.left + r.width / 2 - p.x, r.top + r.height / 2 - p.y);
    ed.view.requestRender();
    setTimeout(() => { if (flash === here) { flash = null; ed.view.requestRender(); } }, 2500);
  };
  const marks = h('input', { type: 'checkbox', checked: !!ed.showSpecials, onchange: () => shortcuts.run('view.specials') });
  openPopover(at, [
    h('div', { class: 'sv-head' }, h('b', {}, 'Special values'), h('span', { class: 'muted' }, ` in this sprite: ${all.length}`)),
    h('div', { class: 'sv-list' }, all.slice(0, LIST_MAX).map((v) => h('button', { type: 'button', class: 'sv-item', title: 'Go to this pixel', onclick: () => go(v) },
      dot(v.key), h('span', { class: 'sv-item-text' }, specials.text(nameOf(v.key), v.value)),
      h('span', { class: 'muted' }, `${v.layer.name} ${drawingLetter(v.layer, v.d)} · ${v.x}, ${v.y}`)))),
    all.length > LIST_MAX ? h('p', { class: 'sv-note' }, `and ${all.length - LIST_MAX} more`) : null,
    h('label', { class: 'check sv-marks' }, marks, `Show the marks with every tool (${shortcuts.keysLabel('view.specials')})`),
    h('button', { type: 'button', class: 'link sv-kinds', onclick: () => { closePopup(); openKinds(); } }, 'The project’s special values…'),
  ].filter(Boolean), { cls: 'sv-pop', label: 'Special values in this sprite', align: 'right' });
}

// The button beside the view controls (toolbar.js): how many values the sprite has, none: not there.
export function specialsButton(editor) {
  const count = h('span', { class: 'sv-count' });
  const btn = h('button', {
    type: 'button', class: 'sv-button', hidden: true, 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
    onclick: () => (popupAnchor() === btn ? closePopup() : openList(btn)),
  }, h('span', { html: ICONS.specials }), count);
  const sync = () => {
    const n = editor.doc ? editor.doc.layers.reduce((sum, l) => sum + layerDrawings(l).reduce((k, d) => k + d.specials.length, 0), 0) : 0;
    btn.hidden = !n;
    count.textContent = String(n);
    btn.title = `${plural(n, 'special value')} in this sprite: click for the list`;
    btn.setAttribute('aria-label', btn.title);
    btn.classList.toggle('active', !!editor.showSpecials);
  };
  for (const e of ['doc', 'structure', 'specials', 'view']) editor.on(e, sync);
  return btn;
}

// ---------- the project's kinds ----------
function learn(answer) {
  setSpecials(answer.specials);
  ed.emit('specials', {});
}

const VALUE_KINDS = [['', 'nothing more'], ['text', 'a text'], ['number', 'a number'], ['list', 'one of…']];

function openKinds() {
  if (dialogOpen()) return;
  const list = h('div', { class: 'sk-list' });
  const used = new Map();
  if (ed.doc) for (const v of everyValue()) used.set(v.key, v.value);
  let rows = []; // {was: the kind in the file or null, read() -> the kind, el}

  const addRow = (kind, was = null) => {
    const key = h('input', { type: 'text', class: 'sk-key', value: kind.key, placeholder: 'sparks', 'aria-label': 'Key', spellcheck: false, maxlength: 64 });
    const color = h('input', { type: 'color', value: kind.color ?? specials.colorOf(kinds(), kind.key), 'aria-label': 'Color of its mark' });
    let picked = kind.color;
    color.addEventListener('input', () => { picked = color.value; });
    const name = h('input', { type: 'text', value: kind.name && kind.name !== kind.key ? kind.name : '', placeholder: 'as the key', 'aria-label': 'Name in the editor' });
    const type = h('select', { 'aria-label': 'Its value' }, VALUE_KINDS.map(([v, text]) => h('option', { value: v, selected: v === (Array.isArray(kind.value) ? 'list' : kind.value ?? '') }, text)));
    const choices = h('input', { type: 'text', class: 'sk-choices', value: Array.isArray(kind.value) ? kind.value.join(', ') : '', placeholder: 'stone, mud, grass', 'aria-label': 'The values to choose from' });
    const note = h('input', { type: 'text', value: kind.note ?? '', placeholder: 'what it is for', 'aria-label': 'Note' });
    const syncType = () => { choices.hidden = type.value !== 'list'; };
    type.addEventListener('change', syncType);
    syncType();
    const r = {
      was,
      read: () => ({
        key: key.value.trim(), name: name.value.trim() || null, color: picked ?? null, note: note.value.trim() || null,
        value: type.value === 'list' ? choices.value.split(',').map((t) => t.trim()).filter(Boolean) : type.value || null,
      }),
      el: h('div', { class: 'sk-row' }, color, key, name, h('span', { class: 'sk-type' }, type, choices), note,
        h('button', { type: 'button', class: 'icon-btn ghost', title: 'Take it off the list (sprites keep theirs)', 'aria-label': 'Take it off the list', html: ICONS.trash, onclick: () => { rows = rows.filter((x) => x !== r); r.el.remove(); sync(); } })),
    };
    rows.push(r);
    list.append(r.el);
    sync();
    return key;
  };
  const none = h('p', { class: 'muted' }, 'None yet. A kind has a key, the word the game reads, and may take a value: “sparks”, or “door” with the name of a room.');
  const sync = () => { none.hidden = rows.length > 0; head.hidden = !rows.length; };
  const head = h('div', { class: 'sk-row sk-head' }, ['', 'Key', 'Name', 'Value', 'Note', ''].map((t) => h('span', {}, t)));
  const same = (a, b) => JSON.stringify([a.key, a.name === a.key ? null : a.name, a.value, a.color, a.note]) === JSON.stringify([b.key, b.name === b.key ? null : b.name, b.value, b.color, b.note]);

  const save = async (c) => {
    const drafts = rows.map((r) => ({ was: r.was, now: r.read() })).filter((d) => d.was || d.now.key);
    const bad = drafts.find((d) => !specials.KEY_RE.test(d.now.key));
    if (bad) { c.setError(`“${bad.now.key}” cannot be a key: letters, digits, _, -, . and : only, starting with a letter, digit or _.`); return false; }
    const twice = drafts.find((d, i) => drafts.findIndex((o) => o.now.key === d.now.key) !== i);
    if (twice) { c.setError(`There are two with the key “${twice.now.key}”.`); return false; }
    try {
      for (const k of kinds()) if (!drafts.some((d) => d.was === k)) learn(await api.deleteSpecial(k.key));
      for (const d of drafts) if (!d.was || !same(d.was, d.now)) learn(await api.putSpecial(d.now, d.was?.key ?? null));
    } catch (e) {
      c.setError(e.message);
      return false;
    }
    ed.status(`The project has ${plural(kinds().length, 'kind')} of special values now`);
    return true;
  };

  for (const k of kinds()) addRow(k, k);
  sync();
  // Keys of the open sprite that are not on the list, one click away from it.
  const loose = [...used].filter(([key]) => !kindOf(key)).slice(0, 12).map(([key, value]) => h('button', {
    type: 'button', class: 'sk-loose', title: 'Put it on the list',
    onclick: (e) => { e.currentTarget.remove(); also.hidden = !more.querySelector('.sk-loose'); addRow({ key, value: typeof value === 'number' ? 'number' : value == null ? null : 'text' }); },
  }, `+ ${key}`));
  const also = h('span', { class: 'muted', hidden: !loose.length }, 'Also in this sprite:');
  const more = h('div', { class: 'sk-more' }, h('button', { type: 'button', class: 'sk-add', onclick: () => addRow({ key: '', value: null }).focus() }, 'Add a kind'), also, loose);
  openDialog({
    title: 'Special values of the project',
    cls: 'dlg-specials',
    width: 860,
    body: [
      h('p', {}, 'What a pixel can tell the game, for every sprite of this project. The list is kept in ', h('code', {}, 'tumeric-sprite.json'), '; the values themselves are in the sprites and in the PNGs they export.'),
      head, list, none,
      more,
    ],
    buttons: [{ label: 'Cancel', value: null }, { label: 'Save', value: 'save', kind: 'primary', default: true, onClick: save }],
  });
}

export function init(editor) {
  ed = editor;
  ed.showSpecials = false;
  ed.view.marks = drawMarks;
  const redraw = () => ed.view.requestRender();
  ed.on('specials', () => {
    if (open && !putting) open.render(); // an undo, or the project's list
    redraw();
  });
  ed.on('doc', () => { flash = open = hover = null; });
  ed.on('cursor', (c) => {
    const was = hover;
    hover = c.inside ? { x: c.x, y: c.y } : null;
    if (marksOn() && (was?.x !== hover?.x || was?.y !== hover?.y)) redraw();
  });
  shortcuts.handle('view.specials', () => {
    ed.showSpecials = !ed.showSpecials;
    ed.emit('view');
    redraw();
    ed.status(ed.showSpecials ? 'Special values are marked with every tool' : 'Special values are marked with their own tool only');
  });
  shortcuts.handle('sprite.specials', guarded(openKinds));
}
