// Left toolbar (one button per registered tool) and the tool-options bar above the canvas.
// Both are generated from the tool registry: a new tool only declares its options and they appear.
// Every tool has its own option values (editor.optionsOf); the bar always shows the current
// tool's. Panning is Space+drag or middle-drag with any tool (no Hand button).

import * as shortcuts from '../shortcuts.js';
import { toolList, currentTool, getTool, selectTool, toolProblem, OPTIONS } from '../tools/index.js';
import { ICONS } from '../icons.js';
import { $, h, esc, actionButton, segmented } from './dom.js';
import { specialsButton } from './specials.js';

let ed;
let toolbarEl;
let optionsEl;
let viewEl;
let renderedTool = null;
let renderedPalette = null; // the palette the tools and options were last synced for
const syncers = [];
const shownIcon = new WeakMap(); // tool button -> the icon it shows (tools with iconFor)

// ---------- toolbar ----------
function renderToolbar() {
  let group = null;
  for (const t of toolList()) {
    if (group && t.group !== group) toolbarEl.append(h('div', { class: 'tool-sep', role: 'separator' }));
    group = t.group;
    toolbarEl.append(h('button', {
      type: 'button',
      class: 'tool-btn',
      dataset: { tool: t.id },
      title: toolTitle(t),
      'aria-label': t.label,
      html: t.icon,
      onclick: () => selectTool(t.id),
    }));
  }
  syncToolbar();
}

// "Line (L)" plus the tool's one-line tip on a second line.
function toolTitle(t) {
  const name = shortcuts.tooltip(`tool.${t.id}`, t.label);
  return t.tip ? `${name}\n${t.tip}` : name;
}

function syncToolbar() {
  for (const b of toolbarEl.querySelectorAll('.tool-btn')) {
    const on = b.dataset.tool === ed.tool;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on);
    // A tool whose icon shows its mode (Select: rectangle or freehand).
    const t = getTool(b.dataset.tool);
    b.hidden = !!toolProblem(t); // a tool this palette has no use for (Shade without ramps)
    const icon = t?.iconFor?.(ed.optionsOf(t.id));
    if (icon && shownIcon.get(b) !== icon) {
      b.innerHTML = icon;
      shownIcon.set(b, icon);
    }
  }
}

// ---------- tool options ----------
// Option types: range, choice, bool, and custom: def.render(editor) -> {el, sync?} for controls
// that are not a single value (e.g. the selection action buttons). Choices show icons, or icons
// with words when def.words is set. Values are read live: ed.toolOpts is the current tool's.
function optionControl(key, def) {
  const opt = () => ed.toolOpts[key];
  if (def.type === 'custom') {
    const { el, sync } = def.render(ed);
    if (sync) syncers.push(sync);
    return el;
  }
  if (def.type === 'range') {
    const input = h('input', { type: 'range', min: def.min, max: def.max, value: opt(), 'aria-label': def.label });
    const out = h('span', { class: 'opt-value' });
    input.addEventListener('input', () => ed.setToolOpt(key, Number(input.value)));
    input.addEventListener('change', () => input.blur());
    const title = def.shortcut ? `${def.title ?? def.label} ([ and ])` : def.title ?? def.label;
    const wrap = h('label', { class: 'opt opt-range', title }, h('span', { class: 'opt-label' }, def.label), input, out);
    syncers.push(() => { input.value = opt(); out.textContent = opt(); });
    return wrap;
  }
  if (def.type === 'choice') {
    const items = def.choices.map((c) => ({
      value: c.value, label: c.label,
      html: def.words ? `${c.icon ?? ''}<span class="seg-word">${esc(c.label)}</span>` : c.icon,
    }));
    const seg = segmented(items, opt(), (v) => ed.setToolOpt(key, v), {
      label: def.label, title: def.title ?? def.label, cls: def.words ? 'seg-words' : '',
    });
    syncers.push(() => seg.sync(opt()));
    return h('div', { class: 'opt' }, h('span', { class: 'opt-label' }, def.label), seg);
  }
  // bool
  const input = h('input', { type: 'checkbox' });
  input.addEventListener('change', () => { ed.setToolOpt(key, input.checked); input.blur(); });
  const chip = h('label', { class: 'chip' }, input, h('span', {}, def.label));
  syncers.push(() => {
    input.checked = !!opt();
    const enabled = def.enabled ? def.enabled(ed.toolOpts, ed) : true;
    input.disabled = !enabled;
    chip.title = (!enabled && def.disabledTitle) || (def.title ?? def.label);
    chip.classList.toggle('disabled', !enabled);
    chip.classList.toggle('on', !!opt());
  });
  return chip;
}

function renderOptions() {
  const t = currentTool();
  renderedTool = t;
  syncers.length = 0;
  const left = $('.opts-tool', optionsEl);
  left.textContent = '';
  optionsEl.dataset.tool = t?.id ?? '';
  if (!t) return;
  left.append(h('span', { class: 'opts-title' }, t.label));
  for (const key of t.options) {
    const def = OPTIONS[key];
    if (def) left.append(optionControl(key, def));
  }
  const hint = typeof t.hint === 'function' ? t.hint(ed) : t.hint;
  if (hint) left.append(h('span', { class: 'opts-hint', title: hint }, hint));
  syncOptions();
}

function syncOptions() {
  for (const fn of syncers) fn();
}

// ---------- view controls (right end of the options bar) ----------
function renderViewControls() {
  const zoomLabel = actionButton('view.actual', { cls: 'zoom-label', title: 'Zoom — click for actual pixels (1x)' });
  const button = (id, icon) => actionButton(id, { icon, cls: 'icon-btn ghost' });
  const grid = button('view.grid', ICONS.grid);
  const clear = button('view.transparency', ICONS.transparency);
  const room = ed.project.rooms ? button('view.room', ICONS.room) : null; // only a project with rooms has the overlay
  viewEl.append(...[
    button('view.zoom-out', ICONS.zoomOut),
    zoomLabel,
    button('view.zoom-in', ICONS.zoomIn),
    button('view.fit', ICONS.fit),
    h('span', { class: 'opts-sep' }),
    grid,
    clear,
    room,
    specialsButton(ed),
  ].filter(Boolean));
  const sync = () => {
    zoomLabel.textContent = `${ed.view?.zoom ?? 1}×`;
    grid.classList.toggle('active', !!ed.grid.pixel);
    clear.classList.toggle('active', ed.transparency);
    room?.classList.toggle('active', !!ed.roomOverlay);
  };
  ed.on('transparency', sync);
  ed.on('room', sync);
  ed.on('view', sync);
  ed.on('doc', sync);
  sync();
}

export function init(editor) {
  ed = editor;
  toolbarEl = $('#toolbar');
  optionsEl = $('#tool-options');
  optionsEl.append(h('div', { class: 'opts-tool' }), h('div', { class: 'opts-view' }));
  viewEl = $('.opts-view', optionsEl);
  renderToolbar();
  renderOptions();
  renderViewControls();
  ed.on('tool', () => {
    syncToolbar();
    if (currentTool() !== renderedTool) renderOptions();
    else syncOptions();
  });
  ed.on('selection', syncOptions);
  // Another palette: tools and options that need ramps come and go, and hints name its ramps.
  ed.on('color', () => {
    syncOptions(); // the opacity to paint with
    if (ed.palette === renderedPalette) return;
    renderedPalette = ed.palette;
    syncToolbar();
    renderOptions();
  });
}
