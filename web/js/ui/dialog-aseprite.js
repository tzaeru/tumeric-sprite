// "Save .aseprite copy": writes the sprite as an Aseprite file for people (or tools) that need
// one. Never overwrites: .aseprite files are hand-made art, so the server answers 409 for an
// existing file with a free name to suggest instead.

import * as api from '../api.js';
import { docToJson } from '../codec.js';
import { stemOf, dirName, baseName } from '../docio.js';
import { project } from '../project.js';
import { openDialog } from './dialog-base.js';
import { h } from './dom.js';

// <dir>/<stem>.aseprite, or <stem>-copy[-n].aseprite when that is taken or is the import source.
export function suggestAsepritePath(doc, existing = new Set()) {
  const src = doc.path ?? doc.importedFrom ?? `${project.sprites_dir}/${doc.exportSettings?.name || 'sprite'}.tqsprite`;
  const dir = dirName(src) || project.sprites_dir;
  const stem = stemOf(src);
  const free = (p) => !existing.has(p) && p !== doc.importedFrom;
  let p = `${dir}/${stem}.aseprite`;
  if (free(p)) return p;
  p = `${dir}/${stem}-copy.aseprite`;
  for (let n = 2; !free(p); n++) p = `${dir}/${stem}-copy-${n}.aseprite`;
  return p;
}

function normalizeAsepritePath(p) {
  p = String(p ?? '').trim().replace(/^\/+/, '');
  if (!p) return '';
  return /\.(aseprite|ase)$/i.test(p) ? p : `${p}.aseprite`;
}

export function openAsepriteDialog(ed) {
  const doc = ed.doc;
  if (!doc) return null;
  const pathIn = h('input', { type: 'text', class: 'ase-path', spellcheck: false, autocomplete: 'off', value: suggestAsepritePath(doc) });
  const state = h('span', { class: 'fld-hint ase-state' }, ' ');
  let existing = new Set();

  let taken = null; // the name the server just refused (exists), while its suggestion is shown
  const check = () => {
    const p = normalizeAsepritePath(pathIn.value);
    state.className = 'fld-hint ase-state';
    if (!p) state.textContent = `Enter a project-relative path, e.g. ${project.sprites_dir}/hero.aseprite`;
    else if (p === doc.importedFrom) { state.textContent = 'This is the file the sprite was imported from; the editor never changes it.'; state.classList.add('bad'); }
    else if (existing.has(p)) { state.textContent = 'This file exists. Aseprite files are never replaced: choose a new name.'; state.classList.add('bad'); }
    else if (taken) { state.textContent = `${taken} already exists and is never replaced, so this free name is suggested instead.`; state.classList.add('warn'); }
    else state.textContent = 'A new file.';
    const btn = ctrl?.button('save');
    if (btn) btn.disabled = !p || p === doc.importedFrom || existing.has(p);
  };
  pathIn.addEventListener('input', () => { taken = null; check(); });

  const write = async (path) => {
    ed.emit('before-save');
    const json = await docToJson(ed.doc);
    return api.saveAseprite(path, json);
  };

  let ctrl = null;
  ctrl = openDialog({
    title: 'Save .aseprite copy',
    cls: 'dlg-aseprite',
    width: 540,
    body: [
      h('p', { class: 'dlg-lead' }, 'Writes a copy you can open in Aseprite. ',
        doc.path ? h('span', {}, 'The sprite itself stays ', h('code', {}, doc.path), '.') : 'The sprite itself is not saved by this.'),
      h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Path'), pathIn, state),
      h('div', { class: 'note' },
        h('b', {}, 'Not kept in Aseprite files'),
        h('ul', {},
          h('li', {}, 'Game export settings and the layers’ “In front of characters” setting.'),
          h('li', {}, 'Guide layers: they become normal layers named “[ref] …”.'),
          h('li', {}, 'Proposal layers: each becomes an ordinary layer of its own, “<layer> (proposal)”, right above its layer (not linked to it, and without its In game setting).'),
          h('li', {}, 'The editor’s view settings. Layers, frames, durations, animations, hidden and locked layers are kept.'))),
    ],
    focus: pathIn,
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Save copy', value: 'save', kind: 'primary', default: true,
        onClick: async (c) => {
          const path = normalizeAsepritePath(pathIn.value);
          if (!path || path === doc.importedFrom) return false;
          let res;
          try {
            res = await write(path);
          } catch (e) {
            if (e.status !== 409) throw e;
            // The file appeared since the list was read: never replaced, offer the free name.
            existing.add(path);
            if (e.body?.suggested) {
              pathIn.value = e.body.suggested;
              taken = baseName(path);
            } else {
              c.setError(e.message);
            }
            check();
            pathIn.focus();
            return false;
          }
          const notes = res.warnings?.length ? ` · ${res.warnings.join(' · ')}` : '';
          ed.status(`Wrote ${res.path}${notes}`, notes ? 'warn' : 'info');
          return true;
        },
      },
    ],
  });
  check();
  api.listFiles().then((res) => {
    existing = new Set((res.files ?? []).map((f) => f.path));
    const suggested = suggestAsepritePath(doc, existing);
    if (pathIn.value === suggestAsepritePath(doc) && suggested !== pathIn.value) {
      pathIn.value = suggested;
      if (document.activeElement === pathIn) pathIn.select();
    }
    check();
  }).catch(() => {});
  return ctrl;
}
