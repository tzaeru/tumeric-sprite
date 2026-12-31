// Top bar: app name, file name with dirty dot, Open / New / Save (with a menu for Save as…, the
// .aseprite copy and Export now), Undo / Redo, Edit and Sprite menus, Game export (settings), the save
// status (click for the exported files, what they mean for Godot scenes, and warnings) and Help.
//
// Buttons and menu items are bound to shortcuts.js actions: a menu shows only the actions some
// module handles, so features appear as their modules register them.

import * as shortcuts from '../shortcuts.js';
import { fileLabel, plainPath } from '../docio.js';
import { ICONS } from '../icons.js';
import { $, h, actionButton } from './dom.js';
import { openMenu, openPopover, closePopup, popupAnchor } from './popup.js';
import { copyButton, GODOT_PASTE_HINT } from './copy.js';
import { problemsBox, editedBox, staleBox, renamedBox, foreignBox, replacedBox } from './godot-report.js';

let ed;
let statusEl;
let statusDetails = null;

// Menus: groups of action ids; a separator goes between non-empty groups.
const MENUS = {
  save: [['file.save', 'file.save-as', 'file.save-aseprite'], ['file.export-now', 'file.export-settings']],
  edit: [
    ['edit.undo', 'edit.redo'],
    ['edit.cut', 'edit.copy', 'edit.paste', 'edit.clear'],
    ['select.all', 'select.none', 'select.invert'],
    ['edit.flip-h', 'edit.flip-v', 'edit.rotate', 'edit.rotate-by'],
    ['edit.replace-color', 'edit.opacity', 'edit.outline', 'proposal.fill'],
  ],
  sprite: [
    ['sprite.canvas-size'],
    ['sprite.flip-h', 'sprite.flip-v', 'sprite.rotate-cw', 'sprite.rotate-ccw', 'sprite.rotate-180'],
    ['sprite.variants', 'view.moods', 'sprite.specials'],
    ['file.import-image'],
  ],
};

// Menu groups reduced to the actions that have handlers (empty groups dropped).
const menuItems = (groups, has = shortcuts.has) => groups.map((g) => g.filter((id) => has(id))).filter((g) => g.length);

function itemLabel(id) {
  if (id === 'edit.undo' && ed.history?.undoLabel) return `Undo ${ed.history.undoLabel}`;
  if (id === 'edit.redo' && ed.history?.redoLabel) return `Redo ${ed.history.redoLabel}`;
  return shortcuts.entry(id)?.label ?? id;
}

function itemEnabled(id) {
  if (id === 'edit.undo') return !!ed.history?.canUndo;
  if (id === 'edit.redo') return !!ed.history?.canRedo;
  if (id === 'edit.clear') return !!(ed.selection?.mask || ed.selection?.floating);
  return !!ed.doc;
}

// Tooltip of a disabled item: why it does nothing now.
const DISABLED_HINTS = { 'edit.clear': 'Nothing is selected — select pixels first (M, Q or W)' };

function menuButton(label, groups, { cls = '', title } = {}) {
  const btn = h('button', { type: 'button', class: `menu-btn ${cls}`.trim(), 'aria-haspopup': 'menu', 'aria-expanded': 'false', title, html: label + ICONS.chevron });
  const open = (focusFirst) => {
    const items = menuItems(groups).flatMap((g, i) => [i ? 'sep' : null, ...g.map((id) => ({
      id, label: itemLabel(id), keys: shortcuts.keysLabel(id), disabled: !itemEnabled(id),
      hint: itemEnabled(id) ? undefined : DISABLED_HINTS[id],
      action: () => shortcuts.run(id, { source: 'menu' }),
    }))]);
    openMenu(btn, items, { focusFirst });
  };
  btn.addEventListener('click', (e) => {
    if (popupAnchor() === btn) closePopup();
    else open(e.detail === 0);
  });
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); open(true); }
  });
  btn.update = () => { btn.disabled = menuItems(groups).length === 0; };
  shortcuts.onChange(btn.update);
  btn.update();
  return btn;
}

// ---------- save status ----------
// The save status text at the right of the top bar. kind: 'info' | 'ok' | 'warn' | 'error' | 'busy'.
// details: string, or {title, time, files: [res path], warnings: [], error, note, renamed (the old
// game files after a rename), and from the export (see file-flow.js): problems, edited, stale,
// staleResult, room, actions: {regenerate, deleteStale, addToRoom, replace}, and of strips: strip
// (the files are strips), foreign, removed, copies}; clicking the status shows them. open = show the
// details right away.
export function setSaveStatus(text, kind = 'info', details = '', open = false) {
  if (!statusEl) return;
  statusEl.querySelector('.ss-text').textContent = text;
  statusEl.className = `save-status ${kind}`;
  statusDetails = details && (typeof details === 'string' ? { note: details } : details);
  const d = statusDetails;
  const has = !!d && !!(d.files?.length || d.warnings?.length || d.error || d.note || d.problems?.length || d.edited?.length
    || d.stale?.length || d.staleResult || d.renamed || d.foreign?.length);
  statusEl.disabled = !has;
  statusEl.title = has ? 'Show what was saved and exported' : '';
  statusEl.hidden = !text;
  if (popupAnchor() === statusEl) closePopup();
  if (open && has) showDetails();
}

function showDetails() {
  const d = statusDetails;
  if (!d) return;
  const el = [];
  if (d.title) el.push(h('div', { class: 'sp-title' }, d.title, d.time ? h('span', { class: 'muted' }, ` · ${new Date(d.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`) : null));
  if (d.error) el.push(h('div', { class: 'sp-error alert error' }, h('b', {}, d.files ? 'Export failed: ' : 'Error: '), d.error));
  const onError = (text) => ed.status(text, 'error');
  el.push(foreignBox(d.foreign, { onReplace: d.actions?.replace, onError }),
    problemsBox(d.problems, { room: d.room }), editedBox(d.edited, { onRegenerate: d.actions?.regenerate, onError }));
  if (d.files?.length) {
    el.push(h('div', { class: 'sp-head caps' }, `Game files (${d.files.length})`),
      h('ul', { class: 'sp-files' }, d.files.map((res) => {
        const f = d.strip ? plainPath(res) : res;
        const path = h('span', { class: 'sp-path' }, f);
        return h('li', {}, path, copyButton(f, { target: path, status: (text, kind) => ed.status(text, kind) }));
      })));
  }
  el.push(replacedBox(d), renamedBox(d.renamed), staleBox(d.stale, { onDelete: d.actions?.deleteStale, onError, result: d.staleResult }));
  if (d.warnings?.length) {
    el.push(h('div', { class: 'sp-head caps warn' }, `Warnings (${d.warnings.length})`),
      h('ul', { class: 'sp-warnings' }, d.warnings.map((w) => h('li', {}, w))));
  }
  if (d.note) el.push(h('p', { class: 'sp-note muted' }, d.note));
  if (d.files?.length && !d.strip) {
    el.push(h('p', { class: 'sp-note sp-paste muted' }, GODOT_PASTE_HINT),
      h('p', { class: 'sp-note muted' }, 'Godot reimports them when its window gets focus.'));
  }
  if (d.room && d.actions?.addToRoom && !d.error) {
    el.push(h('div', { class: 'sp-room' }, h('button', {
      type: 'button', class: 'sp-add-room',
      title: 'Put this room’s scenes into a room scene: the art behind the player, the front layers after it',
      onclick: () => { closePopup(); d.actions.addToRoom(); },
    }, 'Add to room scene…')));
  }
  openPopover(statusEl, el.filter(Boolean), { cls: 'status-pop', label: 'Save details', align: 'right' });
}

export function init(editor) {
  ed = editor;
  const root = $('#topbar');
  const name = h('span', { class: 'file-name' });
  const dot = h('span', { class: 'dirty-dot', title: 'Unsaved changes' });
  const file = h('div', { class: 'file' }, name, dot);
  const undo = actionButton('edit.undo', { icon: ICONS.undo, cls: 'icon-btn', isEnabled: () => !!ed.history?.canUndo });
  const redo = actionButton('edit.redo', { icon: ICONS.redo, cls: 'icon-btn', isEnabled: () => !!ed.history?.canRedo });
  const save = actionButton('file.save', { icon: ICONS.save, label: 'Save', cls: 'primary split-main' });
  const saveMenu = menuButton('', MENUS.save, { cls: 'primary split-more', title: 'More ways to save: save as, .aseprite copy, export now' });
  saveMenu.setAttribute('aria-label', 'More save options');
  statusEl = h('button', { type: 'button', class: 'save-status', hidden: true, disabled: true, onclick: () => (popupAnchor() === statusEl ? closePopup() : showDetails()) },
    h('span', { class: 'ss-dot', 'aria-hidden': 'true' }), h('span', { class: 'ss-text' }));

  root.append(
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), h('span', { class: 'brand-name' }, 'Tumeric'), h('span', { class: 'brand-sub' }, 'sprite')),
    file,
    h('div', { class: 'btn-row' },
      actionButton('file.open', { icon: ICONS.open, label: 'Open' }),
      actionButton('file.new', { icon: ICONS.new, label: 'New', title: 'New sprite…' }),
      h('div', { class: 'split' }, save, saveMenu)),
    h('div', { class: 'btn-row' }, undo, redo),
    h('div', { class: 'btn-row' },
      menuButton('Edit', MENUS.edit, { title: 'Edit: undo, clipboard, selection, flip and rotate, replace color, outline, propose fill' }),
      menuButton('Sprite', MENUS.sprite, { title: `Sprite: canvas size, flip or rotate the whole sprite, color variants, ${ed.project.moods ? 'moods, ' : ''}import an image as a layer` }),
      actionButton('view.reference', { icon: ICONS.refSprite, label: 'Compare with…', title: 'Show another sprite over or under this one to compare sizes: a character in a room, or the whole room around a character (never saved)…' })),
    h('div', { class: 'btn-row' }, actionButton('file.export-settings', { icon: ICONS.export, label: 'Game export…', title: `Where Save writes the game files${ed.project.godot_files ? ', and how to use them in Godot' : ''}` })),
    h('div', { class: 'spacer' }),
    statusEl,
    actionButton('help.shortcuts', { icon: ICONS.help, cls: 'icon-btn', title: 'Keyboard shortcuts' }),
  );

  const refresh = () => {
    const dirty = !!ed.history?.dirty;
    name.textContent = fileLabel(ed.doc);
    name.title = ed.doc?.path ?? 'Not saved yet';
    file.classList.toggle('dirty', dirty);
    undo.update();
    redo.update();
    undo.title = shortcuts.tooltip('edit.undo', itemLabel('edit.undo'));
    redo.title = shortcuts.tooltip('edit.redo', itemLabel('edit.redo'));
    document.title = `${dirty ? '● ' : ''}${fileLabel(ed.doc)} — Tumeric Sprite`;
  };
  ed.on('doc', refresh);
  ed.on('history', refresh);
  ed.on('saved', refresh);
  shortcuts.onChange(refresh);
  refresh();
}
