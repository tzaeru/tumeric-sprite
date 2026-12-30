// New sprite dialog (name, folder, size preset), the "Save sprite" variant used the first time
// an untitled sprite is saved, and Save as… (another name for a saved sprite, optionally a
// rename). The first two show the source path the server suggests (/api/new-path, never an
// existing file), Save as… the exact path the name gives; all show the game files the save will
// write. The size presets, the one picked to begin with and the folders are the project's
// (project.js); Custom is always there. When the project has a storyboard that plans rooms
// (rooms.storyboard, /api/storyboard-rooms), the New dialog offers them: picking one names the
// sprite and its game files after the room's scene (scenes/forest.tscn -> forest)
// and selects the first preset that exports each layer separately.

import * as api from '../api.js';
import { createDoc } from '../doc.js';
import { exportPlan, baseName, dirName, stemOf, cleanDir, exportNameFor, plainPath } from '../docio.js';
import { newMode, project } from '../project.js';
import { openDialog, field, choiceCards } from './dialog-base.js';
import { guardUnsaved, startDoc } from './file-flow.js';
import { intProblem, plural } from '../util.js';
import { h, numberText } from './dom.js';

// The size presets: the project's, then Custom. (A whole sprite with a scene, as characters and
// props have: its AnimatedSprite2D stands on its feet, origin at the bottom centre, and keeps
// playing when an animation is renamed.)
const presets = () => [...project.presets, { id: 'custom', title: 'Custom', w: null, h: null, text: '', export: { mode: newMode() } }];

export const MAX_SIZE = 4096;
export const sizeOk = (...sides) => sides.every((v) => Number.isInteger(v) && v >= 1 && v <= MAX_SIZE);
let lastPreset = null; // the preset used last (null: the project's default)
let lastFolder = null; // the folder used last (null: the project's sprites folder)
let lastCustom = [64, 64];
const recentFolder = () => lastFolder ?? project.sprites_dir;

// Fields shared by the dialogs: name + folder -> suggested path, files preview. exact: the path
// the name gives even when that file exists (state.exists says so), not the next free one.
function pathPicker({ name = '', folder = recentFolder(), planFor, exact = false }) {
  const nameIn = h('input', { type: 'text', value: name, placeholder: 'e.g. old-oak', spellcheck: false, autocomplete: 'off', class: 'np-name' });
  const folderIn = h('input', { type: 'text', value: folder, spellcheck: false, autocomplete: 'off', class: 'np-folder' });
  const source = h('code', { class: 'np-source' }, '…');
  const note = h('span', { class: 'np-note muted' }); // filled by the dialog
  const files = h('div', { class: 'np-files' });
  const problem = h('div', { class: 'np-problem', hidden: true });
  const state = { path: null, exists: false, error: null, onChange: null, pending: null };
  state.folder = () => cleanDir(folderIn.value, project.sprites_dir);
  let timer = 0;
  let ticket = 0;

  const renderFiles = () => {
    files.textContent = '';
    if (!state.path) return;
    const plan = planFor(state.path);
    if (plan.error) {
      files.append(h('span', { class: 'muted' }, plan.error));
      return;
    }
    const dir = plan.dirRes + '/';
    files.append(h('span', { class: 'np-dir' }, plan.mode === 'strip' ? plainPath(dir) : dir), ...plan.files.map((f) => h('code', {}, f.slice(dir.length))));
  };

  const refresh = () => {
    clearTimeout(timer);
    state.path = null;
    state.pending = new Promise((done) => {
      timer = setTimeout(async () => {
        const my = ++ticket;
        const nm = nameIn.value.trim() || 'sprite';
        try {
          const res = await api.newPath(nm, state.folder(), exact);
          if (my !== ticket) return done();
          state.path = res.path;
          state.exists = !!res.exists;
          state.error = null;
        } catch (e) {
          if (my !== ticket) return done();
          state.error = e.message;
        }
        source.textContent = state.path ?? '—';
        problem.textContent = state.error ?? '';
        problem.hidden = !state.error;
        renderFiles();
        state.onChange?.();
        done();
      }, 140);
    });
    state.onChange?.();
  };
  nameIn.addEventListener('input', refresh);
  folderIn.addEventListener('input', refresh);

  state.el = h('div', { class: 'np' },
    h('div', { class: 'row2' },
      field('Name', nameIn, 'Becomes the file name: lower case, dashes for spaces.'),
      field('Folder', folderIn, 'Inside the game project.')),
    problem);
  state.summary = h('div', { class: 'np-summary' },
    h('div', { class: 'np-line' }, h('span', { class: 'np-key' }, 'Source'), h('span', { class: 'np-src' }, source, note)),
    h('div', { class: 'np-line' }, h('span', { class: 'np-key' }, 'Game files'), files));
  state.nameIn = nameIn;
  state.note = note;
  state.renderFiles = renderFiles;
  refresh();
  return state;
}

const fakeDoc = (layers, exportSettings, frames) => ({
  frames: Array(frames).fill({}),
  layers: layers.map((name) => ({ name, exported: true, reference: false })),
  exportSettings,
});

// What the room picker lists: [{label: act title, rooms: [{value: index in rooms, text}]}]. Acts
// come in the order of their first room in the storyboard; rooms without an act come last.
function roomGroups(rooms) {
  const groups = new Map();
  (rooms ?? []).forEach((r, i) => {
    const act = r.act || '';
    if (!groups.has(act)) groups.set(act, []);
    groups.get(act).push({ value: String(i), text: roomLabel(r) });
  });
  return [...groups].sort(([a], [b]) => (a ? 0 : 1) - (b ? 0 : 1)).map(([label, list]) => ({ label: label || 'No act', rooms: list }));
}

// "Forest → forest", marked when a sprite with that name exists already.
const roomLabel = (r) => `${r.title} → ${r.name}${r.sprites?.length ? '  ·  has a sprite' : ''}`;

export const presetInfo = (id) => presets().find((p) => p.id === id) ?? null;

// ---------- New sprite ----------
// opts.preset: the size preset to start with (the start panel's New buttons); default: the one
// used last, or else the project's default preset. opts.name, folder, frames: of a strip that is not
// there yet (a link to it, file-flow.js): the sprite starts with so many frames, and its strip goes
// into that folder.
export function openNewDialog(ed, opts = {}) {
  const frames = opts.frames ?? 1;
  const PRESETS = presets();
  let preset = presetInfo(opts.preset ?? lastPreset) ?? presetInfo(project.default_preset) ?? PRESETS[0];
  const wIn = h('input', { type: 'number', min: 1, max: MAX_SIZE, value: lastCustom[0], class: 'num', 'aria-label': 'Width' });
  const hIn = h('input', { type: 'number', min: 1, max: MAX_SIZE, value: lastCustom[1], class: 'num', 'aria-label': 'Height' });
  const customRow = h('span', { class: 'custom-size' }, wIn, h('span', { class: 'times' }, '×'), hIn, h('span', { class: 'muted' }, 'px'));
  const sizeErr = h('div', { class: 'fld-error np-size-error', role: 'alert', hidden: true });
  // Why the custom size cannot be used ('' when it can, or when a preset is chosen).
  const sizeProblem = () => {
    if (preset.id !== 'custom') return '';
    return intProblem(numberText(wIn), 1, MAX_SIZE, 'Width') || intProblem(numberText(hIn), 1, MAX_SIZE, 'Height');
  };

  let room = null; // the storyboard room this sprite is for
  // A room's sprite exports under the room's name even when the source file had to get another
  // one (forest-2.tqsprite still writes forest-*.png), so the files line up with the scene.
  const settingsFor = (p, path) => ({
    mode: p.export.mode, scene: !!p.export.scene, auto: true, dir: opts.folder || project.export_dir,
    name: room?.name ?? exportNameFor(path),
  });
  const picker = pathPicker({
    name: opts.name, folder: opts.folder,
    planFor: (path) => exportPlan(fakeDoc([preset.layer ?? 'Layer 1'], settingsFor(preset, path), frames), path),
  });

  const size = () => (preset.id === 'custom' ? [Number(wIn.value), Number(hIn.value)] : [preset.w, preset.h]);

  const cards = choiceCards('np-preset', PRESETS.map((p) => ({
    value: p.id,
    title: p.title,
    text: p.w ? `${p.w} × ${p.h}` : null,
    extra: p.id === 'custom' ? customRow : h('span', { class: 'card-sub' }, p.text),
  })), preset.id, (id) => {
    preset = PRESETS.find((p) => p.id === id);
    if (id === 'custom') setTimeout(() => wIn.focus(), 0);
    picker.renderFiles();
    sync();
  }, 'presets');
  for (const inp of [wIn, hIn]) {
    inp.addEventListener('focus', () => { if (preset.id !== 'custom') { cards.set('custom'); preset = PRESETS.at(-1); picker.renderFiles(); sync(); } });
    inp.addEventListener('input', () => sync());
  }

  // ---- storyboard room (shown once the storyboard turns out to plan rooms) ----
  let rooms = [];
  const roomSel = h('select', { class: 'np-room' });
  const roomInfo = h('div', { class: 'np-room-info' });
  const roomField = h('div', { class: 'fld np-room-field', hidden: true },
    h('label', { class: 'fld-label', for: 'np-room-select' }, 'For storyboard room'), roomSel, roomInfo);
  roomSel.id = 'np-room-select';
  const renderRoomInfo = () => {
    roomInfo.textContent = '';
    if (!room) {
      roomInfo.append(h('span', { class: 'muted' }, 'Optional: names the sprite and its game files after a room planned in the storyboard.'));
      return;
    }
    roomInfo.append(...[h('span', { class: 'muted' }, room.godotScene ? 'Scene ' : 'No scene file yet'),
      room.godotScene ? h('code', {}, room.godotScene) : null,
      h('span', { class: 'muted' }, ` · ${[room.status, room.act].filter(Boolean).join(' · ') || 'no status'}`)].filter(Boolean));
    if (room.sprites?.length) {
      roomInfo.append(h('div', { class: 'np-room-has' }, 'Already has a sprite: ',
        ...room.sprites.flatMap((p, i) => [i ? ', ' : null, h('code', {}, p)])));
    }
  };
  const pickRoom = (value) => {
    room = value === '' ? null : rooms[Number(value)] ?? null;
    if (room) {
      picker.nameIn.value = room.name;
      picker.nameIn.dispatchEvent(new Event('input')); // looks up the path
      preset = PRESETS.find((p) => p.export.mode === 'layers') ?? preset; // a room: one sprite per layer
      cards.set(preset.id);
    }
    renderRoomInfo();
    picker.renderFiles();
    sync();
  };
  roomSel.addEventListener('change', () => pickRoom(roomSel.value));
  // Another name typed by hand: no longer that room's sprite.
  picker.nameIn.addEventListener('input', () => {
    if (!room || picker.nameIn.value.trim() === room.name) return;
    room = null;
    roomSel.value = '';
    renderRoomInfo();
  });
  if (project.rooms?.storyboard) {
    api.storyboardRooms().then((res) => {
      rooms = res.rooms ?? [];
      if (!rooms.length || ctrl?.closed) return;
      roomSel.append(h('option', { value: '' }, 'None — name it yourself'),
        ...roomGroups(rooms).map((g) => h('optgroup', { label: g.label }, g.rooms.map((r) => h('option', { value: r.value }, r.text)))));
      renderRoomInfo();
      roomField.hidden = false;
    }).catch(() => { /* no storyboard: no picker */ });
  }

  const body = [
    roomField,
    picker.el,
    h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Size'), cards.el, sizeErr,
      frames > 1 ? h('span', { class: 'fld-hint np-frames' }, `Of each frame. The sprite starts with ${plural(frames, 'empty frame')}.`) : null),
    picker.summary,
  ];
  let ctrl = null;
  const sync = () => {
    const problem = sizeProblem();
    sizeErr.textContent = problem ? `${problem}.` : '';
    sizeErr.hidden = !problem;
    wIn.classList.toggle('invalid', !!problem && !!intProblem(numberText(wIn), 1, MAX_SIZE));
    hIn.classList.toggle('invalid', !!problem && !!intProblem(numberText(hIn), 1, MAX_SIZE));
    const btn = ctrl?.button('create');
    if (btn) btn.disabled = !picker.path || !!problem || !sizeOk(...size());
  };
  picker.onChange = sync;

  ctrl = openDialog({
    title: 'New sprite',
    cls: 'dlg-new',
    width: 620,
    body,
    focus: picker.nameIn,
    whenReady: () => picker.pending,
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Create', value: 'create', kind: 'primary', default: true, disabled: true,
        onClick: async () => {
          await picker.pending;
          if (!picker.path || !sizeOk(...size())) return false;
          if (!(await guardUnsaved())) return false;
          const [w, hh] = size();
          const doc = createDoc(w, hh, { layers: 1, frames, path: picker.path, exportSettings: settingsFor(preset, picker.path) });
          doc.layers[0].name = preset.layer ?? 'Layer 1';
          lastPreset = preset.id;
          lastFolder = picker.folder();
          if (preset.id === 'custom') lastCustom = [w, hh];
          startDoc(doc);
          ed.status(`New ${w}×${hh} sprite — Save (Ctrl+S) writes ${picker.path} and its game files`);
          return true;
        },
      },
    ],
  });
  sync();
  return ctrl;
}

// ---------- Save as (first save of an untitled sprite) ----------
// Resolves to {path} or null.
export function askSavePath(ed) {
  const doc = ed.doc;
  const current = doc.exportSettings?.name && doc.exportSettings.name !== 'untitled' ? doc.exportSettings.name : '';
  const picker = pathPicker({
    name: current,
    folder: doc.importedFrom ? dirName(doc.importedFrom) || recentFolder() : recentFolder(),
    planFor: (path) => {
      const ex = { ...doc.exportSettings };
      if (!ex.name || ex.name === 'untitled') ex.name = exportNameFor(path);
      return exportPlan({ layers: doc.layers, exportSettings: ex, variants: doc.variants, frames: doc.frames }, path);
    },
  });
  let ctrl = null;
  const sync = () => {
    const btn = ctrl?.button('save');
    if (btn) btn.disabled = !picker.path;
  };
  picker.onChange = sync;
  ctrl = openDialog({
    title: 'Save sprite',
    cls: 'dlg-new dlg-saveas',
    width: 560,
    body: [
      h('p', { class: 'dlg-lead' }, `Give the sprite a name. Saving writes the source file and the game files ${project.godot_files ? 'Godot loads' : 'the game reads'}.`),
      picker.el,
      picker.summary,
    ],
    focus: picker.nameIn,
    whenReady: () => picker.pending,
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Save', value: 'save', kind: 'primary', default: true, disabled: true,
        onClick: async () => {
          await picker.pending;
          if (!picker.path) return false;
          lastFolder = picker.folder();
          return { path: picker.path };
        },
      },
    ],
  });
  sync();
  return ctrl.result;
}

// ---------- Save as… (a saved sprite under another name) ----------
// Name and folder start as the current file's; Save stays off until the path differs. canRename:
// the doc is a .tqsprite on disk, so "Delete <old>.tqsprite (rename)" is offered. A copy writes
// its own game files (two sprites cannot share them). A rename keeps the game files, names and
// UIDs, unless "Rename the game files to match" is ticked: ticked to begin with when the export
// name is the file's own, unless scenes use the files (they would stay on the old ones).
// Resolves to {path, rename, exportName} (the export name the save must use) or null.
export function askSaveAs(ed, { canRename = false } = {}) {
  const doc = ed.doc;
  const current = doc.path;
  const oldName = String(doc.exportSettings?.name ?? '').trim() || exportNameFor(current);
  const renameIn = h('input', { type: 'checkbox', class: 'sa-rename' });
  const filesIn = h('input', { type: 'checkbox', class: 'sa-files', checked: oldName === exportNameFor(current) });
  const keepsFiles = () => renameIn.checked && !filesIn.checked;
  const exportName = (path) => (keepsFiles() ? oldName : exportNameFor(path));
  const picker = pathPicker({
    name: stemOf(current),
    folder: dirName(current) || recentFolder(),
    exact: true,
    planFor: (path) => exportPlan({ layers: doc.layers, exportSettings: { ...doc.exportSettings, name: exportName(path) }, variants: doc.variants, frames: doc.frames }, path),
  });
  const used = h('p', { class: 'fld-hint sa-used', hidden: true });
  const filesRow = h('div', { class: 'sa-files-row', hidden: true },
    h('label', { class: 'check' }, filesIn, h('span', {}, 'Rename the game files to match')), used);
  const hint = h('p', { class: 'fld-hint sa-hint' });

  // Where Godot uses the old game files: scenes stay on them when they are renamed.
  let usageDone = !canRename;
  let filesTouched = false;
  filesIn.addEventListener('change', () => { filesTouched = true; });
  const usage = !canRename ? Promise.resolve() : api.spriteUsage(current).then((res) => {
    const scenes = [...new Set((res.usage ?? []).map((u) => u.scene.replace(/^res:\/\//, '')))];
    if (scenes.length) {
      const one = scenes.length === 1;
      used.textContent = `${scenes.join(', ')} ${one ? 'uses' : 'use'} these game files: renaming them leaves ${one ? 'it' : 'them'} on the old files.`;
      used.hidden = false;
      if (!filesTouched) filesIn.checked = false;
    }
  }, (e) => {
    used.textContent = `Could not check ${project.godot_files ? 'where Godot uses the game files' : 'what uses the game files'}: ${e.message}`;
    used.hidden = false;
  }).finally(() => {
    usageDone = true;
    picker.renderFiles();
    sync();
  });

  let ctrl = null;
  const sync = () => {
    filesRow.hidden = !renameIn.checked;
    hint.textContent = !renameIn.checked
      ? `${baseName(current)} stays. The copy writes its own game files: two sprites cannot share them.`
      : filesIn.checked ? 'The game files get the new name. The old ones are deleted, except those something in the project still uses.'
        : `The game files keep their names${doc.exportSettings.mode === 'strip' ? ': the game sees no difference' : ' and UIDs, so scenes that use them keep working'}.`;
    const same = !!picker.path && picker.path === current;
    picker.note.textContent = same ? ' — the current file: type another name' : picker.exists ? ' — exists: saving replaces it' : '';
    const btn = ctrl?.button('save');
    if (btn) {
      btn.disabled = !picker.path || same || !usageDone;
      btn.textContent = renameIn.checked ? 'Rename' : 'Save';
    }
  };
  for (const box of [renameIn, filesIn]) box.addEventListener('change', () => { picker.renderFiles(); sync(); });
  picker.onChange = sync;
  ctrl = openDialog({
    title: 'Save as',
    cls: 'dlg-new dlg-saveas',
    width: 560,
    body: [
      h('p', { class: 'dlg-lead' }, 'Save the sprite under another name, as a copy or by renaming it.'),
      picker.el,
      canRename ? h('div', { class: 'checks sa-checks' },
        h('label', { class: 'check' }, renameIn, h('span', {}, `Delete ${baseName(current)} (rename)`)),
        filesRow) : null,
      hint,
      picker.summary,
    ],
    focus: picker.nameIn,
    whenReady: () => Promise.all([picker.pending, usage]),
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Save', value: 'save', kind: 'primary', default: true, disabled: true,
        onClick: async () => {
          await Promise.all([picker.pending, usage]);
          if (!picker.path || picker.path === current) return false;
          lastFolder = picker.folder();
          return { path: picker.path, rename: renameIn.checked, exportName: exportName(picker.path) };
        },
      },
    ],
  });
  sync();
  return ctrl.result;
}
