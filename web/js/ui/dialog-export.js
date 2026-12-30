// Game export dialog ("Game export…" in the top bar): how the sprite becomes game files (one
// sprite, or one per layer), the output name and folder, the optional scene, which room layers go
// in front of the characters and export-on-save. Shows exactly which res:// files the export
// writes, folder by folder (computed here with the backend's rules, see docio.exportPlan), how to
// use them in Godot (with "Add to room scene…" for rooms, in a project that says how its rooms
// are made: project.rooms) and where Godot uses them now (in a Godot project), and which layers
// bring their proposal along (In game on their proposal row). Settings live in the .tqsprite, so
// changing them is an undoable edit. The words "room" and "player" are a project's with rooms;
// without them the dialog speaks of backgrounds, scenes and characters. In a project whose game
// reads strips there is that way too, and the only one when the project has no use for Godot; a
// sprite's own way is always there.

import * as api from '../api.js';
import { exportPlan, exportDirProblem, slugify, cleanDir, plainPath, baseName, NAME_RE, exportNameFor } from '../docio.js';
import { newMode, project } from '../project.js';
import { ICONS } from '../icons.js';
import { plural } from '../util.js';
import { openDialog, choiceCards } from './dialog-base.js';
import { exportNow, regenerate, deleteStaleFiles, addToRoom } from './file-flow.js';
import { copyButton, GODOT_PASTE_HINT } from './copy.js';
import { problemsBox, editedBox, staleBox, usageList, foreignBox, replacedBox } from './godot-report.js';
import { h } from './dom.js';

const modeChoices = (current) => [
  {
    value: 'strip',
    title: 'A strip',
    text: 'One picture with the frames side by side, name@4.png, for a game that reads its pictures itself. Glow layers go into a strip of their own.',
  },
  {
    value: 'sprite',
    title: 'Whole sprite',
    text: 'For characters and props. All exported layers are flattened into one sprite.',
  },
  {
    value: 'layers',
    title: 'Each layer separately',
    text: project.rooms
      ? 'For rooms with depth. Every exported layer becomes its own sprite, so layers can be drawn in front of or behind the player.'
      : 'For backgrounds with depth. Every exported layer becomes its own sprite, so layers can be drawn in front of or behind the characters.',
  },
].filter((c) => c.value === current || (c.value === 'strip' ? project.strips : project.godot_files));

const same = (a, b) => ['mode', 'name', 'dir', 'scene', 'auto'].every((k) => a[k] === b[k]);

// Plain-words instructions for the files in plan. When the plan has a problem, the same steps
// with the names the files will get once it is fixed. frames: the number of frames. A room's
// scenes: with project.rooms, "Add to room scene…" and the project's own node names; without,
// where to instance them by hand.
function godotHint(plan, scene, frames = 2) {
  const name = plan.name || 'sprite';
  const dirRes = plan.dirRes || `res://${project.export_dir}`;
  const rooms = project.rooms;
  const unit = plan.units[0]?.name ?? (plan.mode === 'layers' ? `${name}-<layer>` : name);
  const tscn = `${dirRes}/${name}.tscn`;
  const tres = `${plan.mode === 'layers' ? `${dirRes}/${name}` : dirRes}/${unit}.tres`; // a room's layers have a folder
  const front = plan.units.some((u) => u.front);
  const out = [];
  if (plan.error || !plan.units.length) out.push(['Once the problem above is fixed:']);
  if (plan.mode === 'sprite') {
    out.push(['Add an ', ['AnimatedSprite2D'], ' → Inspector → Sprite Frames → Load → ', [tres], '. Pick the animation and turn on Autoplay.']);
    if (scene) out.push(['Or drag ', [tscn], ` into a ${rooms ? 'room scene' : 'scene'}: a ready-made AnimatedSprite2D with its origin at the feet (bottom centre), so its position is where it stands.`]);
  } else if (scene && rooms) {
    const player = rooms.player_node ? [[rooms.player_node]] : ['the player'];
    const before = rooms.before_node ? [', before ', [rooms.before_node]] : [];
    out.push(['“Add to room scene…” below puts it into a room. By hand: instance ', [tscn], ' as the first child of the room scene (it draws behind the player)',
      ...(front ? [' and ', [`${dirRes}/${name}-front.tscn`], ' right after ', ...player, ...before, ' (the player walks behind it).'] : ['.'])]);
  } else if (scene) {
    out.push(['Instance ', [tscn], ' in your scene before the nodes that should draw in front of it, such as the characters',
      ...(front ? [', and ', [`${dirRes}/${name}-front.tscn`], ' after them (they walk behind it).'] : ['.'])]);
  } else {
    out.push(['Each layer has its own SpriteFrames: add one AnimatedSprite2D per layer and load its .tres, e.g. ', [tres], '.']);
  }
  if (frames === 1) out.push(['One frame: you can also use the .png directly with a ', ['Sprite2D'], '.']);
  out.push(['Godot picks the files up when its window gets focus; saving again updates them in place.']);
  return out;
}

// The same for a strip.
function stripHint(plan, frames) {
  const speed = project.strips?.speeds[plan.name];
  return [
    [frames > 1 ? `The ${frames} frames lie side by side, all equally long; the number after the @ says how many there are. ` : 'One frame: the picture as it is. ',
      'The game finds it by its name, so when the number of frames changes, the new file takes the place of the old one.'],
    ...(speed ? [[`The game plays it at ${speed} frames a second, as the preview does with “In the game” on.`]] : []),
    [plan.glow.length ? `What shines by itself (${plan.glow.join(', ')}) is written beside it as ` : 'To make something shine by itself, draw it on a Glow layer (the layer’s menu): it is written beside the picture as ',
      [`${baseName(plan.files[0] ?? `${plan.name}.png`).replace(/\.png$/, '')}.glow.png`], '.'],
  ];
}

const renderParts = (parts) => parts.map((p) => (Array.isArray(p) ? h('code', {}, p[0]) : p));

// The layers that go into the game, top first (as the timeline lists them).
const gameLayers = (doc) => doc.layers.filter((l) => l.exported && !l.reference).reverse();

export function openExportDialog(ed) {
  const doc = ed.doc;
  if (!doc) return null;
  const draft = { mode: newMode(), name: '', dir: project.export_dir, scene: false, auto: true, ...doc.exportSettings };
  const front = new Map(doc.layers.map((l) => [l, !!l.front])); // the draft's "in front of characters"
  const stemName = exportNameFor(doc.path);

  const nameIn = h('input', { type: 'text', value: draft.name, placeholder: stemName, spellcheck: false, autocomplete: 'off', class: 'ex-name' });
  const dirIn = h('input', { type: 'text', value: draft.dir, spellcheck: false, autocomplete: 'off', class: 'ex-dir' });
  const sceneIn = h('input', { type: 'checkbox', checked: !!draft.scene, class: 'ex-scene' });
  const autoIn = h('input', { type: 'checkbox', checked: !!draft.auto, class: 'ex-auto' });
  const nameErr = h('span', { class: 'fld-error', hidden: true });
  const dirErr = h('span', { class: 'fld-error', role: 'alert', hidden: true });
  const files = h('div', { class: 'ex-files' });
  const hint = h('div', { class: 'ex-hint' });
  const result = h('div', { class: 'ex-result', hidden: true });

  // Room layers in front of the characters (layers mode).
  const frontList = h('div', { class: 'ex-front-list' });
  const frontNote = h('p', { class: 'fld-hint ex-front-note' });
  const frontSection = h('section', { class: 'ex-section ex-front' }, h('h3', {}, 'In front of characters'), frontNote, frontList);
  for (const layer of gameLayers(doc)) {
    const box = h('input', { type: 'checkbox', checked: front.get(layer), dataset: { layer: layer.name } });
    box.addEventListener('change', () => { front.set(layer, box.checked); update(); });
    frontList.append(h('label', { class: 'check' }, box, h('span', {}, layer.name)));
  }
  if (!frontList.childElementCount) frontList.append(h('p', { class: 'muted' }, 'No layers go into the game yet.'));

  // Rooms: add the scenes to a room scene (only in a project with rooms).
  const roomBtn = h('button', { type: 'button', class: 'ex-add-room', title: 'Put the room’s scenes into a room scene: the art as its first child (behind the player), the front layers right after the player' }, 'Add to room scene…');
  const roomNote = h('span', { class: 'fld-hint ex-room-note' });
  const roomRow = h('div', { class: 'ex-room' }, roomBtn, roomNote);

  // Where Godot uses the saved sprite's files now, in a Godot project. (A room, in layers mode,
  // can also be fixed with "Add to room scene…".)
  const isRoom = () => !!project.rooms && doc.exportSettings.mode === 'layers';
  const usageBox = h('div', { class: 'ex-usage' }, h('p', { class: 'muted' }, doc.path ? 'Looking…' : 'Save the sprite to see where Godot uses it.'));
  const loadUsage = async () => {
    if (!doc.path || !project.godot) return;
    let data;
    try {
      data = await api.spriteUsage(doc.path);
    } catch (e) {
      usageBox.textContent = '';
      usageBox.append(h('p', { class: 'muted' }, e.status === 404 ? 'Not saved yet, so not used in Godot.' : `Could not look: ${e.message}`));
      return;
    }
    usageBox.textContent = '';
    usageBox.append(...[problemsBox(data.problems, { room: isRoom() }), usageList(data.usage)].filter(Boolean));
  };

  const mode = choiceCards('ex-mode', modeChoices(draft.mode), draft.mode, (v) => { draft.mode = v; update(); }, 'modes');

  let ctrl = null;
  const nameValid = () => !draft.name || NAME_RE.test(draft.name);
  const update = () => {
    draft.name = nameIn.value.trim();
    draft.dir = cleanDir(dirIn.value, project.export_dir);
    draft.scene = sceneIn.checked;
    draft.auto = autoIn.checked;
    nameErr.hidden = nameValid();
    nameErr.textContent = nameValid() ? '' : `Only a-z, 0-9, - and _ — for example “${slugify(draft.name, 'sprite')}”`;
    nameIn.classList.toggle('invalid', !nameValid());
    const dirProblem = exportDirProblem(dirIn.value);
    dirErr.textContent = dirProblem;
    dirErr.hidden = !dirProblem;
    dirIn.classList.toggle('invalid', !!dirProblem);
    const valid = nameValid() && !dirProblem;

    const layers = doc.layers.map((l) => ({ ...l, front: front.get(l) }));
    const plan = exportPlan({ layers, exportSettings: draft, variants: doc.variants, frames: doc.frames }, doc.path);
    const strip = plan.mode === 'strip';
    if (dirProblem) {
      plan.error = 'No files can be written there: fix the folder above first';
      plan.dirRes = 'res://<folder>';
      plan.units = [];
      plan.files = [];
    }
    files.textContent = '';
    files.dataset.files = plan.files.join('\n');
    if (plan.error) {
      files.append(h('div', { class: 'ex-error' }, h('span', { class: 'ex-error-icon', html: ICONS.warn }), plan.error));
    } else {
      const status = (text, kind) => ed.status(text, kind);
      // Each row copies the file to load in Godot: the SpriteFrames, or the scene.
      const item = (title, name, ext, copy) => {
        const label = h('span', { class: 'ex-name' }, h('span', { class: 'ex-file' }, name), h('span', { class: 'ex-ext' }, ext));
        return h('li', { title }, label, copyButton(copy, { target: label, status }));
      };
      const units = [];
      const scenes = [];
      if (strip) {
        for (const f of plan.units[0].files) {
          const glow = f.endsWith('.glow.png');
          units.push(item(glow ? `What shines: ${plan.glow.join(', ')}` : 'All exported layers', baseName(f).slice(0, -4), '.png', plainPath(f)));
        }
      }
      for (const u of strip ? [] : plan.units) {
        const from = u.layers.length === 1 && plan.mode === 'layers' ? `Layer “${doc.layers[u.layers[0]].name}”` : 'All exported layers';
        const withProposal = plan.mode === 'layers' && u.proposals?.length ? ' with its proposal flattened over it' : '';
        const li = item(`${from}${withProposal} → ${u.name}.png (sheet) + ${u.name}.tres (SpriteFrames)`, u.name, '.png · .tres', `${u.res}.tres`);
        if (withProposal) li.querySelector('.ex-name').append(h('span', { class: 'ex-proposal', title: 'In game is on for this layer\'s proposal row' }, '+ proposal'));
        units.push(li);
      }
      for (const sc of plan.scenes) {
        const title = plan.mode === 'sprite' ? 'Scene: an AnimatedSprite2D with its origin at the feet'
          : sc.front ? `Scene with the layers in front of the characters (goes after ${project.rooms ? 'the player' : 'them'})`
            : `Scene with the layers behind the characters (goes first in the ${project.rooms ? 'room' : 'scene'})`;
        scenes.push(item(title, sc.name, '.tscn', sc.res));
      }
      if (plan.light) {
        const layer = doc.layers.find((l) => l.light);
        const prop = project.rooms?.light_property;
        units.push(item(`Light layer “${layer?.name}” → light.png, the room’s ${prop || 'light mask'}: where a mood keeps the colors`, 'light', '.png', plan.light));
      }
      // One folder and one list for a whole sprite. A room: its scenes in the export folder, then
      // the folder named after it with every layer's files.
      const group = (dirRes, rows) => [h('div', { class: 'ex-dirline' }, `${strip ? plainPath(dirRes) : dirRes}/`), h('ul', { class: `ex-list${rows.length > 3 ? ' cols' : ''}` }, rows)];
      if (plan.unitsRes === plan.dirRes) files.append(...group(plan.dirRes, [...units, ...scenes]));
      else files.append(...(scenes.length ? group(plan.dirRes, scenes) : []), ...group(plan.unitsRes, units));
      const n = plan.files.length;
      files.append(h('p', { class: 'ex-sub muted' }, strip
        ? `${plan.units[0].files.length === 1 ? 'One file' : 'Two files'}: ${plural(doc.frames.length, 'frame')}${doc.frames.length > 1 ? ' side by side' : ''}${plan.glow.length ? ', and the same for what shines' : ''}.`
        : plan.mode === 'layers'
        ? `${n} files: one sprite per layer (${plan.units.length}), each a .png sheet + a .tres SpriteFrames${plan.scenes.length > 1 ? ', plus the two scenes' : draft.scene ? ', plus the scene' : ''}${plan.light ? ' and the light mask' : ''}.`
        : `${n} files: the .png sheet and the .tres SpriteFrames${draft.scene ? ', plus the scene' : ''}.`));
      if (plan.variants.length) {
        files.append(h('p', { class: 'ex-sub ex-variants' }, `And for each color variant (Sprite › Color variants…), the same files in its colors: ${plan.variants.map((v) => v.exportName).join(', ')}.`));
      }
      if (!strip) files.append(h('p', { class: 'ex-sub ex-paste' }, GODOT_PASTE_HINT));
    }
    if (plan.proposals?.length) {
      files.append(h('p', { class: 'ex-sub ex-proposals' }, `With their proposals (In game on): ${plan.proposals.map((n) => `“${n}”`).join(', ')} — the proposal pixels are flattened over the drawings in the exported image.`));
    }
    const kept = doc.layers.filter((l) => l.proposal && !l.proposal.inGame && l.exported && !l.reference);
    if (kept.length) {
      files.append(h('p', { class: 'ex-sub muted ex-proposals-out' }, `Proposals kept out of the game: ${kept.map((l) => `“${l.name}”`).join(', ')} (In game off on their proposal rows).`));
    }
    if (plan.excluded.length) {
      files.append(h('p', { class: 'ex-sub muted' }, 'Not exported: ', plan.excluded.map((x) => `${x.name} (${x.why})`).join(', '), '.'));
    }
    hint.textContent = '';
    for (const line of strip ? stripHint(plan, doc.frames.length) : godotHint(plan, draft.scene, doc.frames.length)) hint.append(h('p', {}, renderParts(line)));
    if (project.rooms) hint.append(roomRow);
    hintHead.textContent = strip ? 'How the game reads it' : 'How to use in Godot';
    sceneRow.hidden = strip;
    usageSection.hidden = strip;

    const layersMode = draft.mode === 'layers';
    frontSection.hidden = !layersMode;
    frontNote.textContent = '';
    frontNote.append('Ticked layers go into ', h('code', {}, `${plan.name}-front.tscn`),
      project.rooms ? ', which goes right after the player in the room, so the player walks behind them: tree trunks, bushes in the foreground. The others go into '
        : ', which goes after the characters in the scene, so they walk behind these layers: tree trunks, bushes in the foreground. The others go into ',
      h('code', {}, `${plan.name}.tscn`), project.rooms ? ', behind the player.' : ', behind the characters.', draft.scene ? '' : ' (Needs “Also write a scene”.)');
    roomRow.hidden = !layersMode;
    roomBtn.disabled = !layersMode || !draft.scene || !valid || !!plan.error;
    const frontChanged = doc.layers.some((l) => !!l.front !== front.get(l));
    const changed = frontChanged || !same(draft, { ...doc.exportSettings, name: doc.exportSettings.name ?? '' });
    roomNote.textContent = !draft.scene ? 'Needs “Also write a scene”.' : plan.error ? ''
      : !doc.path || ed.history.dirty || changed ? 'Saves and exports first.' : 'Exports first, then asks which room.';
    const apply = ctrl?.button('apply');
    if (apply) {
      apply.disabled = !valid;
      apply.textContent = changed ? 'Apply' : 'Done';
    }
    const now = ctrl?.button('export');
    if (now) {
      now.disabled = !valid || !!plan.error;
      now.textContent = !doc.path || ed.history.dirty || changed ? 'Save & export now' : 'Export now';
    }
  };
  nameIn.addEventListener('input', update);
  nameIn.addEventListener('blur', () => {
    if (nameIn.value.trim() && !NAME_RE.test(nameIn.value.trim())) {
      nameIn.value = slugify(nameIn.value, 'sprite');
      update();
    }
  });
  dirIn.addEventListener('input', update);
  sceneIn.addEventListener('change', update);
  autoIn.addEventListener('change', update);

  // Writes the draft into the doc (undoable); false when invalid.
  const apply = () => {
    if (!nameValid() || exportDirProblem(dirIn.value)) return false;
    const next = { ...doc.exportSettings, ...draft };
    const fronts = doc.layers.filter((l) => !!l.front !== front.get(l));
    if (same(next, doc.exportSettings) && !fronts.length) return true;
    ed.history.change('Export settings', () => {
      doc.exportSettings = next;
      for (const l of fronts) l.front = front.get(l);
    });
    ed.status('Export settings changed — they are stored in the sprite file when you save');
    return true;
  };

  // The export's answer, with what it means for Godot (problems, edited files, old files).
  let staleResult = null;
  const showResult = (r) => {
    result.hidden = false;
    result.textContent = '';
    if (!r) {
      result.className = 'ex-result';
      result.append(h('p', { class: 'muted' }, 'Not exported (the save was cancelled or failed).'));
      return;
    }
    if (r.error) {
      result.className = 'ex-result alert error';
      result.append(h('p', {}, h('b', {}, 'Export failed: '), r.error));
      return;
    }
    const warn = (r.usage_problems?.length || r.edited?.length || r.warnings?.length);
    result.className = `ex-result alert ${warn ? 'warn' : 'ok'}`;
    const onError = (text) => ctrl.setError(text);
    if (r.foreign?.length) {
      result.className = 'ex-result alert warn';
      result.append(foreignBox(r.foreign, { onError, onReplace: async () => { showResult(await exportNow()); } }));
      return;
    }
    result.append(...[h('p', { class: 'ex-wrote' }, h('span', { class: 'ex-ok-icon', html: ICONS.check }), `Wrote ${plural(r.files.length, 'file')}.`),
      replacedBox(r), problemsBox(r.usage_problems, { room: isRoom() }),
        editedBox(r.edited, { onError, onRegenerate: async (file) => { showResult(await regenerate(file)); loadUsage(); } }),
        staleBox(r.stale, {
          onError,
          result: staleResult,
          onDelete: async (list) => {
            staleResult = await deleteStaleFiles(list);
            const gone = new Set(staleResult?.deleted ?? []);
            showResult({
              ...r,
              stale: (r.stale ?? []).filter((f) => !gone.has(f)),
              usage_problems: (r.usage_problems ?? []).filter((p) => !(p.kind === 'stale' && gone.has(p.file))),
            });
            loadUsage();
          },
        })].filter(Boolean));
    for (const w of r.warnings ?? []) result.append(h('p', { class: 'warn' }, w));
  };

  roomBtn.addEventListener('click', async () => {
    if (!apply()) return;
    roomBtn.disabled = true;
    try {
      const added = await addToRoom();
      if (added) loadUsage();
    } finally {
      update();
    }
  });

  const sceneRow = h('label', { class: 'check' }, sceneIn, h('span', {}, h('b', {}, 'Also write a scene'), h('span', { class: 'muted' }, ` — a .tscn with an AnimatedSprite2D per sprite, ready to drop into a ${project.rooms ? 'room' : 'scene'}`)));
  const hintHead = h('h3', {});
  const usageSection = h('section', { class: 'ex-section' }, h('h3', {}, 'Used in Godot'), usageBox);
  ctrl = openDialog({
    title: 'Game export',
    cls: 'dlg-export',
    width: 640,
    body: [
      h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, project.strips ? 'What the game gets' : 'What Godot gets'), mode.el),
      h('div', { class: 'row2' },
        h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Name'), nameIn, nameErr,
          h('span', { class: 'fld-hint' }, draft.name ? 'File names start with this.' : `Empty: uses the file name (${stemName}).`)),
        h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Folder'), dirIn, dirErr,
          h('span', { class: 'fld-hint' }, `Inside the game project. Empty: ${project.export_dir}.`))),
      h('div', { class: 'checks' },
        sceneRow,
        h('label', { class: 'check' }, autoIn, h('span', {}, h('b', {}, 'Export on every save'), h('span', { class: 'muted' }, ' — otherwise only “Export now” writes the game files')))),
      frontSection,
      h('section', { class: 'ex-section' }, h('h3', {}, 'Files that will be written'), files),
      h('section', { class: 'ex-section' }, hintHead, hint),
      project.godot ? usageSection : null,
      result,
    ],
    focus: 'dialog',
    buttons: [
      {
        label: 'Export now', value: 'export', left: true,
        title: 'Write the game files now (saves the sprite first when it has unsaved changes)',
        onClick: async () => {
          if (!apply()) return false;
          staleResult = null;
          showResult(await exportNow());
          update();
          loadUsage();
          return false;
        },
      },
      { label: 'Cancel', value: null },
      { label: 'Done', value: 'apply', kind: 'primary', default: true, onClick: () => apply() },
    ],
  });
  update();
  loadUsage();
  return ctrl;
}
