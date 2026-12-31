// Central key map: the single source of truth for key handling, tooltips and the cheat sheet.
//
// Modules attach behaviour by id:  const off = handle('edit.copy', (info) => {...});
// Several handlers may share an id; the most recently registered runs first, and a handler that
// returns false declines so the next one (or the next entry bound to the same key) gets a turn.
// That is how Enter commits a floating selection before it means play/stop, and how arrow keys
// nudge a selection before they change frame or layer. run(id) invokes an action from a button.
//
// Key syntax: modifiers 'Ctrl+', 'Shift+', 'Alt+' (in that order) + key. Letters are upper case
// and need an explicit Shift+. Punctuation ('#', '?', '[', '+', ...) is matched by the character
// typed, so Shift is ignored for it (layouts differ in which characters need Shift).
// Named keys: Enter, Escape, Delete, Backspace, Space, ArrowLeft/Right/Up/Down, Tab, Home, End.
// Ctrl also matches Cmd on macOS.
//
// Focus: keys typed into a text field stay there, except entries marked `anywhere` (Ctrl+S,
// Ctrl+Shift+S, Ctrl+O), which commit the field (blur) and run. A focused button, checkbox or
// dropdown keeps Enter and Space (and a slider, radio or dropdown its arrow keys) for itself: see
// ownsKey.
//
// Features: an entry with `feature` ('rooms', 'moods', 'ramps': see project.js) belongs to a part
// of the editor only some projects have. Without the feature nothing handles it and listed()
// leaves it out, so no menu, button or cheat-sheet row shows it. `plain` is the label in a project
// that has no use for Godot (init puts it in place).

import { hasFeature, project } from './project.js';

export const SHORTCUTS = [
  // Tools (ids are 'tool.' + the tool id used in registerTool; select.freehand is a Select mode)
  { id: 'tool.pencil', keys: ['B'], label: 'Pencil', group: 'Tools' },
  { id: 'tool.eraser', keys: ['E'], label: 'Eraser', group: 'Tools' },
  { id: 'tool.line', keys: ['L'], label: 'Line', group: 'Tools' },
  { id: 'tool.rect', keys: ['U'], label: 'Rectangle', group: 'Tools' },
  { id: 'tool.ellipse', keys: ['Shift+U'], label: 'Ellipse', group: 'Tools' },
  { id: 'tool.fill', keys: ['G'], label: 'Fill', group: 'Tools' },
  { id: 'tool.gradient', keys: ['Shift+G'], label: 'Gradient (dithered, primary to secondary color)', group: 'Tools' },
  { id: 'tool.eyedropper', keys: ['I'], label: 'Eyedropper (hold Alt with a paint tool)', group: 'Tools' },
  { id: 'tool.shade', keys: ['D'], label: 'Shade (lighter / darker within the ramp)', group: 'Tools', feature: 'ramps' },
  { id: 'tool.opacity', keys: ['A'], label: 'Transparency (make pixels see-through; right button: solid)', group: 'Tools' },
  { id: 'tool.specials', keys: ['S'], label: 'Special values (what the game should know about a pixel)', group: 'Tools' },
  { id: 'tool.select', keys: ['M'], label: 'Select a rectangle', group: 'Tools' },
  { id: 'select.freehand', keys: ['Q'], label: 'Select freehand (lasso)', group: 'Tools' },
  { id: 'tool.wand', keys: ['W'], label: 'Magic wand', group: 'Tools' },
  { id: 'tool.move', keys: ['V'], label: 'Move', group: 'Tools' },
  { id: 'brush.smaller', keys: ['['], label: 'Smaller brush', group: 'Tools', repeat: true },
  { id: 'brush.bigger', keys: [']'], label: 'Bigger brush', group: 'Tools', repeat: true },
  { id: 'color.swap', keys: ['X'], label: 'Swap primary and secondary color', group: 'Tools' },
  {
    id: 'color.cycle', keys: [], group: 'Tools', display: 'Ctrl+wheel · Ctrl+Shift+wheel',
    label: 'Primary color to the previous / next palette color (wheel up / down); Shift: secondary',
  },

  // File
  { id: 'file.open', keys: ['Ctrl+O'], label: 'Open…', group: 'File', anywhere: true },
  { id: 'file.new', keys: [], label: 'New sprite…', group: 'File' }, // Firefox keeps Ctrl+N for itself
  { id: 'file.save', keys: ['Ctrl+S'], label: 'Save (and export to Godot)', plain: 'Save (and write the game’s files)', group: 'File', anywhere: true },
  // Firefox's own Ctrl+Shift+S (screenshots) never opens: the handler always takes the key.
  { id: 'file.save-as', keys: ['Ctrl+Shift+S'], label: 'Save as…', group: 'File', anywhere: true },
  { id: 'file.save-aseprite', keys: [], label: 'Save .aseprite copy…', group: 'File' },
  { id: 'file.export-settings', keys: [], label: 'Game export…', group: 'File' },
  { id: 'file.export-now', keys: [], label: 'Export to Godot now', plain: 'Write the game’s files now', group: 'File' },
  { id: 'file.import-image', keys: [], label: 'Import image as layer…', group: 'File' },
  { id: 'sprite.canvas-size', keys: [], label: 'Canvas size…', group: 'File' },
  { id: 'sprite.flip-h', keys: [], label: 'Flip sprite horizontally', group: 'File' },
  { id: 'sprite.flip-v', keys: [], label: 'Flip sprite vertically', group: 'File' },
  { id: 'sprite.rotate-cw', keys: [], label: 'Rotate sprite 90° clockwise', group: 'File' },
  { id: 'sprite.rotate-ccw', keys: [], label: 'Rotate sprite 90° counter-clockwise', group: 'File' },
  { id: 'sprite.rotate-180', keys: [], label: 'Rotate sprite 180°', group: 'File' },
  { id: 'sprite.variants', keys: [], label: 'Color variants…', group: 'File' },
  { id: 'sprite.specials', keys: [], label: 'Special values of the project…', group: 'File' },

  // Edit
  { id: 'edit.undo', keys: ['Ctrl+Z'], label: 'Undo', group: 'Edit', repeat: true },
  { id: 'edit.redo', keys: ['Ctrl+Shift+Z', 'Ctrl+Y'], label: 'Redo', group: 'Edit', repeat: true },
  { id: 'edit.copy', keys: ['Ctrl+C'], label: 'Copy', group: 'Edit' },
  { id: 'edit.cut', keys: ['Ctrl+X'], label: 'Cut', group: 'Edit' },
  { id: 'edit.paste', keys: ['Ctrl+V'], label: 'Paste', group: 'Edit' },
  { id: 'edit.clear', keys: ['Delete', 'Backspace'], label: 'Delete the selected pixels', group: 'Edit' },
  { id: 'edit.flip-h', keys: ['Shift+H'], label: 'Flip horizontal (selection or drawing)', group: 'Edit' },
  { id: 'edit.flip-v', keys: ['Shift+V'], label: 'Flip vertical (selection or drawing)', group: 'Edit' },
  { id: 'edit.rotate', keys: ['Ctrl+R'], label: 'Rotate 90° clockwise (selection or drawing)', group: 'Edit' },
  { id: 'edit.rotate-by', keys: ['Ctrl+Shift+R'], label: 'Rotate by angle… (selection or drawing)', group: 'Edit' },
  { id: 'edit.replace-color', keys: ['Shift+R'], label: 'Replace color…', group: 'Edit' },
  { id: 'edit.opacity', keys: [], label: 'Transparency… (selection or drawing)', group: 'Edit' },
  { id: 'edit.outline', keys: ['Shift+O'], label: 'Outline… (primary color)', group: 'Edit' },
  { id: 'proposal.fill', keys: [], label: 'Propose fill…', group: 'Edit' },

  // Selection
  { id: 'select.all', keys: ['Ctrl+A'], label: 'Select all', group: 'Selection' },
  { id: 'select.none', keys: ['Ctrl+D'], label: 'Deselect', group: 'Selection' },
  { id: 'select.invert', keys: ['Ctrl+I'], label: 'Invert selection', group: 'Selection' },
  { id: 'select.commit', keys: ['Enter'], label: 'Drop floating (pasted or moved) pixels', group: 'Selection' },
  {
    id: 'select.nudge', label: 'Nudge selection 1 px (Shift: 10 px)', group: 'Selection', repeat: true,
    keys: ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Shift+ArrowLeft', 'Shift+ArrowRight', 'Shift+ArrowUp', 'Shift+ArrowDown'],
    display: 'Arrows · Shift+Arrows',
  },
  { id: 'cancel', keys: ['Escape'], label: 'Cancel (stroke, paste or move) / deselect', group: 'Selection' },

  // Timeline: frames, layers, this frame, animations, playback, onion skin
  { id: 'frame.prev', keys: [',', 'ArrowLeft'], label: 'Previous frame', group: 'Timeline', repeat: true },
  { id: 'frame.next', keys: ['.', 'ArrowRight'], label: 'Next frame', group: 'Timeline', repeat: true },
  { id: 'layer.above', keys: ['ArrowUp'], label: 'Layer above', group: 'Timeline', repeat: true },
  { id: 'layer.below', keys: ['ArrowDown'], label: 'Layer below', group: 'Timeline', repeat: true },
  { id: 'anim.play', keys: ['Enter'], label: 'Play / stop', group: 'Timeline' },
  { id: 'cel.toggle', keys: ['T'], label: 'In this frame on/off (show or hide the layer here)', group: 'Timeline' },
  { id: 'cel.unique', keys: ['Shift+T'], label: 'Unlink: own copy for this frame', group: 'Timeline' },
  { id: 'cel.clear', keys: ['Delete', 'Backspace'], label: 'Empty this frame of the layer (when no pixels are selected)', group: 'Timeline' },
  { id: 'cel.new', keys: [], label: 'New blank drawing in this frame', group: 'Timeline' },
  { id: 'cel.previous', keys: [], label: 'Same drawing as the previous frame (linked)', group: 'Timeline' },
  { id: 'frame.new', keys: ['N'], label: 'New frame (linked)', group: 'Timeline' },
  { id: 'frame.duplicate', keys: ['Shift+N'], label: 'Duplicate frame (independent copies)', group: 'Timeline' },
  { id: 'frame.new-empty', keys: [], label: 'New empty frame', group: 'Timeline' },
  { id: 'frame.delete', keys: [], label: 'Delete frame(s)', group: 'Timeline' },
  { id: 'frame.move-left', keys: [], label: 'Move frame(s) left', group: 'Timeline' },
  { id: 'frame.move-right', keys: [], label: 'Move frame(s) right', group: 'Timeline' },
  { id: 'layer.new', keys: ['Shift+L'], label: 'New layer', group: 'Timeline' },
  { id: 'layer.duplicate', keys: [], label: 'Duplicate layer', group: 'Timeline' },
  { id: 'layer.delete', keys: [], label: 'Delete layer', group: 'Timeline' },
  { id: 'layer.merge-down', keys: [], label: 'Merge down (into the layer below)', group: 'Timeline' },
  { id: 'layer.solo', keys: [], label: 'Show only this layer (again: show the others)', group: 'Timeline', display: 'Alt+click the eye' },
  { id: 'proposal.add', keys: [], label: 'Add proposal layer (machine-made pixels, kept apart)', group: 'Timeline' },
  { id: 'proposal.merge', keys: [], label: 'Merge the proposal into the drawing (for good; the selection only, when there is one)', group: 'Timeline' },
  { id: 'proposal.clear', keys: [], label: 'Clear the proposal in this drawing', group: 'Timeline' },
  { id: 'proposal.delete', keys: [], label: 'Delete proposal layer', group: 'Timeline' },
  { id: 'anim.new', keys: [], label: 'New animation… (new frames, or the selected ones)', group: 'Timeline' },
  { id: 'onion.toggle', keys: ['O'], label: 'Onion skin', group: 'Timeline' },

  // View
  { id: 'view.grid', keys: ['#'], label: 'Pixel grid', group: 'View' },
  { id: 'view.transparency', keys: ['Shift+A'], label: 'Transparency view: red corners on pixels that are not solid', group: 'View' },
  { id: 'view.specials', keys: ['Shift+S'], label: 'Marks of special values with every tool', group: 'View' },
  { id: 'view.fit', keys: ['Ctrl+0'], label: 'Fit to window', group: 'View' },
  { id: 'view.actual', keys: ['Ctrl+1'], label: 'Actual pixels (1x)', group: 'View' },
  { id: 'view.zoom-in', keys: ['+', '='], label: 'Zoom in', group: 'View', repeat: true },
  { id: 'view.zoom-out', keys: ['-'], label: 'Zoom out', group: 'View', repeat: true },
  { id: 'view.reference', keys: [], label: 'Compare with another sprite…', group: 'View' },
  { id: 'view.variant', keys: ['K'], label: 'Show the next color variant (after the last: the drawing’s own colors)', group: 'View' },
  { id: 'view.moods', keys: ['Shift+M'], label: 'Moods… (the game’s night, dusk)', group: 'View', feature: 'moods' },
  { id: 'view.room', keys: ['R'], label: 'Room overlay: the room scene’s walkable area, exits and a stand-in player', group: 'View', feature: 'rooms' },
  { id: 'view.proposals', keys: [], label: 'Show or hide every proposal (only in the editor)', group: 'View' },
  { id: 'view.focus', keys: ['H'], label: 'Focus: hide the panels and the timeline (again: show them)', group: 'View' },
  { id: 'help.shortcuts', keys: ['?'], label: 'Keyboard shortcuts', group: 'View' },
  { id: 'toast.focus', keys: ['F6'], label: 'Go to the message at the bottom of the canvas (and back)', group: 'View' },
];

export const GROUPS = ['Tools', 'File', 'Edit', 'Selection', 'Timeline', 'View']; // cheat sheet order

const byId = new Map(SHORTCUTS.map((s) => [s.id, s]));
const handlers = new Map(); // id -> [fn] (last = newest)
const changeListeners = new Set();
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || '');

export const entry = (id) => byId.get(id) ?? null;

// The entries of the features this project has (default: the page's own project settings).
export const listed = (project) => SHORTCUTS.filter((s) => hasFeature(s.feature, project));

export function handle(id, fn) {
  if (!handlers.has(id)) handlers.set(id, []);
  handlers.get(id).push(fn);
  notify();
  return () => {
    const list = handlers.get(id) ?? [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
    notify();
  };
}

export const has = (id) => (handlers.get(id)?.length ?? 0) > 0;

// Calls the handlers for id (newest first) until one does not return false.
// Returns true when a handler accepted.
export function run(id, info = {}) {
  const list = handlers.get(id) ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]({ id, ...info }) !== false) return true;
  }
  return false;
}

// Called when handlers or entries change (buttons enable themselves when their action exists).
export function onChange(fn) {
  changeListeners.add(fn);
}
function notify() {
  for (const fn of changeListeners) fn();
}

// ---------- display ----------
export function displayKey(combo) {
  const m = /^((?:(?:Ctrl|Shift|Alt)\+)*)(.+)$/.exec(combo);
  const names = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Escape: 'Esc', Delete: 'Del', Backspace: '⌫' };
  const mods = m[1] ? m[1].slice(0, -1).split('+').map((k) => (k === 'Ctrl' && isMac ? '⌘' : k)) : [];
  return [...mods, names[m[2]] ?? m[2]].join('+');
}

export function keysLabel(id) {
  const e = byId.get(id);
  if (!e) return '';
  if (e.display) return e.display;
  return e.keys.map(displayKey).join(' / ');
}

// "Pencil (B)" — use for every button title so tooltips always show the real keys.
export function tooltip(id, label) {
  const e = byId.get(id);
  const text = label ?? e?.label ?? id;
  const keys = keysLabel(id);
  return keys ? `${text} (${keys})` : text;
}

// ---------- dispatch ----------
function comboFromEvent(e) {
  let key = e.key;
  if (key === ' ' || key === 'Spacebar') key = 'Space';
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph'].includes(key)) return null;
  // AltGr punctuation ('[' is AltGr+8 on Nordic layouts; Windows reports AltGr as Ctrl+Alt).
  const altGr = key.length === 1 && !/[a-z0-9]/i.test(key) && e.getModifierState?.('AltGraph');
  const ctrl = !altGr && (e.ctrlKey || e.metaKey);
  const alt = !altGr && e.altKey;
  let shiftCounts = true;
  if (key.length === 1) {
    if (/[a-z]/i.test(key)) key = key.toUpperCase();
    else if (alt && /^Key[A-Z]$/.test(e.code)) key = e.code.slice(3); // macOS Alt+letter types symbols
    else if (ctrl && /^Digit[0-9]$/.test(e.code)) key = e.code.slice(5); // layouts with shifted digits
    else shiftCounts = false;
  }
  return (ctrl ? 'Ctrl+' : '') + (e.shiftKey && shiftCounts ? 'Shift+' : '') + (alt ? 'Alt+' : '') + key;
}

const comboIndex = new Map(); // key combo -> entries bound to it, in table order
for (const s of SHORTCUTS) {
  for (const k of s.keys) {
    if (!comboIndex.has(k)) comboIndex.set(k, []);
    comboIndex.get(k).push(s);
  }
}

// True when keys typed at target go into text (a text field, textarea or contenteditable).
export function isTyping(target) {
  if (!target || !(target instanceof Element)) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === 'TEXTAREA') return true;
  if (target.tagName !== 'INPUT') return false;
  return !['checkbox', 'radio', 'range', 'button', 'color', 'submit', 'reset', 'file', 'image'].includes(target.type);
}

const NAV_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
const PRESS_ROLES = ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'switch', 'tab', 'option'];

// True when a focused control handles this key itself, so the global shortcuts must leave it
// alone: Enter / Space press buttons, links and checkboxes and open dropdowns; arrows (Home, End,
// Page Up / Down) move sliders, radio groups and dropdowns. Text fields own every key (isTyping).
export function ownsKey(target, e) {
  if (!target || !(target instanceof Element) || target === document.body) return false;
  if (isTyping(target)) return true;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  const key = e.key === 'Spacebar' ? ' ' : e.key;
  const tag = target.tagName;
  const type = tag === 'INPUT' ? target.type : '';
  if (key === 'Enter' || key === ' ') {
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'SUMMARY' || (tag === 'A' && target.hasAttribute('href'))) return true;
    if (tag === 'INPUT' && type !== 'range') return true;
    return PRESS_ROLES.includes(target.getAttribute('role'));
  }
  if (NAV_KEYS.includes(key)) return tag === 'SELECT' || type === 'range' || type === 'radio';
  return false;
}

// A visible modal dialog inside #dialog-root owns the keyboard.
export function modalOpen() {
  return !!document.querySelector('#dialog-root > :not([hidden])');
}

// Dispatches a keydown; returns true when a handler took it.
function dispatch(e) {
  if (e.defaultPrevented || e.isComposing || modalOpen()) return false;
  const combo = comboFromEvent(e);
  if (!combo) return false;
  let entries = comboIndex.get(combo);
  if (!entries) return false;
  if (ownsKey(e.target, e)) {
    // Typing: only Save, Save as and Open still work (and never open the browser's own dialogs).
    // The field is committed first, so a layer name being typed is part of what gets saved.
    entries = isTyping(e.target) ? entries.filter((s) => s.anywhere) : [];
    if (!entries.length) return false;
    e.preventDefault();
    e.target.blur();
  }
  for (const s of entries) {
    if (e.repeat && !s.repeat) {
      if (has(s.id)) { e.preventDefault(); return true; }
      continue;
    }
    if (run(s.id, { event: e, combo })) {
      e.preventDefault();
      return true;
    }
  }
  return false;
}

export function init() {
  if (!project.godot_files) for (const s of SHORTCUTS) s.label = s.plain ?? s.label;
  // A key a focused control owns stops at the document, so no window-level listener (these
  // shortcuts, the tools' Space-to-pan) takes it from the control: the key up too, since a
  // button acts on Space when it comes up. Typing keys still go on to dispatch, which lets
  // Ctrl+S / Ctrl+O through.
  const keepForControl = (e) => {
    if (!modalOpen() && !isTyping(e.target) && ownsKey(e.target, e)) e.stopPropagation();
  };
  document.addEventListener('keydown', keepForControl);
  document.addEventListener('keyup', keepForControl);
  window.addEventListener('keydown', dispatch);
}
