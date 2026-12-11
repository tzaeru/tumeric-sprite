// "Add to room scene", in a project that says how its room scenes are made (project.rooms): pick
// a room scene (one that inherits the project's base scene) and let the server add the room
// sprite's scenes to it: <name>.tscn as the room's first child (behind the player) and
// <name>-front.tscn right after the player node, and a Light layer's light.png as the room root's
// light property when it has none. Nothing else in the scene changes, and a room that already has
// them is not changed at all. Opened by file-flow.addToRoom() once the sprite is saved and
// exported. The node, property and scene names shown are the project's.

import * as api from '../api.js';
import { baseName } from '../docio.js';
import { ICONS } from '../icons.js';
import { openDialog } from './dialog-base.js';
import { h } from './dom.js';

// path: the saved .tqsprite. Resolves to the add-to-scene answer, or null (cancelled).
export function openRoomDialog(ed, path) {
  const list = h('div', { class: 'rm-list', role: 'radiogroup', 'aria-label': 'Room scenes' }, h('p', { class: 'muted' }, 'Looking for room scenes…'));
  const what = h('p', { class: 'rm-what' });
  const result = h('div', { class: 'rm-result', hidden: true });
  let chosen = null;
  let added = null;
  let ctrl = null;

  const sync = () => {
    const add = ctrl?.button('add');
    if (add) {
      add.disabled = !chosen || !!added;
      add.hidden = !!added;
    }
    const cancel = ctrl?.button(null);
    if (cancel) cancel.textContent = added ? 'Done' : 'Cancel';
  };

  const rooms = ed.project.rooms ?? {};
  const lightProp = rooms.light_property || 'light mask';
  const render = (data) => {
    const files = data.files ?? [];
    const back = files.find((f) => !f.endsWith('-front.tscn'));
    const front = files.find((f) => f.endsWith('-front.tscn'));
    what.textContent = '';
    what.append('Adds ', h('code', {}, baseName(back)), ' as the room’s first child, behind the player and everything else',
      ...(front ? [', and ', h('code', {}, baseName(front)), ` right after the player${rooms.player_node ? ` (${rooms.player_node})` : ''}, so the player walks behind those layers`] : []),
      ...(data.light ? ['; the Light layer’s ', h('code', {}, 'light.png'), ' becomes the room’s ', h('code', {}, lightProp), ' (where a mood keeps the colors) unless it has one'] : []),
      '. Nothing else in the scene changes.');
    list.textContent = '';
    if (!data.rooms.length) {
      list.append(h('p', { class: 'muted' }, 'No room scenes found. A room scene inherits ', h('code', {}, data.base ?? rooms.base_scene),
        rooms.new_room_hint ? `: ${rooms.new_room_hint}.` : '.'));
      return;
    }
    for (const room of data.rooms) {
      const has = Object.entries(room.has ?? {});
      const label = (f) => (f === data.light ? lightProp : baseName(f));
      const missing = has.filter(([, v]) => !v).map(([f]) => f);
      const done = has.length > 0 && !missing.length;
      const input = h('input', { type: 'radio', name: 'rm-room', value: room.path, disabled: done });
      input.addEventListener('change', () => { chosen = room.path; sync(); });
      const state = done ? 'already added'
        : missing.length < has.length ? `has ${has.filter(([, v]) => v).map(([f]) => label(f)).join(', ')} — adds ${missing.map(label).join(', ')}`
          : '';
      list.append(h('label', { class: `rm-row${done ? ' done' : ''}`, dataset: { path: room.path } },
        input,
        h('span', { class: 'rm-main' },
          h('span', { class: 'rm-name' }, room.title || room.name),
          h('span', { class: 'rm-path' }, room.path)),
        state ? h('span', { class: 'rm-state' }, state) : null));
    }
  };

  // The dialog shows itself busy while this runs and shows a thrown error.
  const add = async () => {
    if (!chosen || added) return false;
    added = await api.addToScene(path, chosen);
    chosen = null;
    result.hidden = false;
    result.textContent = '';
    const parts = added.added.map((a) => (a.property ? `${a.node}’s ${a.property}`
      : `${a.node} (${a.index === 0 ? 'first child' : `after ${added.order[a.index - 1]}`})`));
    result.append(h('p', {}, h('span', { class: 'ex-ok-icon', html: ICONS.check }), `Added to ${added.scene}: ${parts.join(' and ')}.`),
      h('p', { class: 'muted' }, `Order in the room now: ${added.order.join(' → ')}.`));
    ed.status(`Added ${added.added.map((a) => a.property ?? a.node).join(' and ')} to ${added.scene}`);
    list.querySelectorAll('input').forEach((i) => { i.disabled = true; });
    sync();
    return false;
  };

  ctrl = openDialog({
    title: 'Add to room scene',
    cls: 'dlg-room',
    width: 560,
    body: [
      what,
      list,
      h('p', { class: 'rm-note fld-hint' }, 'If the scene is open in Godot, Godot asks to reload it: choose Reload (Resave would undo this).'),
      result,
    ],
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'Add to scene', value: 'add', kind: 'primary', default: true, onClick: add },
    ],
  });
  sync();
  api.roomScenes(path).then((data) => {
    if (ctrl.closed) return;
    render(data);
    sync();
  }).catch((e) => {
    if (ctrl.closed) return;
    list.textContent = '';
    ctrl.setError(`Could not list the room scenes: ${e.message}`);
  });
  return ctrl.result.then(() => added);
}
