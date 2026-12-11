// Lists of project files, shared by the Open dialog, the "Compare with…" picker and the start
// panel: previews (frame 1 from /api/thumb, fetched as they scroll into view), file rows, and a
// filtered list with arrow-key navigation over the /api/files fetch with its error message.

import * as api from '../api.js';
import { baseName, dirName } from '../docio.js';
import { project } from '../project.js';
import { ICONS } from '../icons.js';
import { clamp, matchesQuery, openErrorText, thumbFit } from '../util.js';
import { formatSize, formatTime } from './dialog-base.js';
import { h } from './dom.js';

const fileIcon = (f) => (f.kind === 'aseprite' ? ICONS.fileAse : f.kind === 'png' ? ICONS.image : ICONS.file);

// [{folder, files}] sorted by folder (the project's sprites folder first), files by name.
export function groupByFolder(files) {
  const map = new Map();
  for (const f of files) {
    const folder = dirName(f.path);
    if (!map.has(folder)) map.set(folder, []);
    map.get(folder).push(f);
  }
  const rank = (d) => (d === project.sprites_dir ? 0 : d === '' ? 2 : 1);
  return [...map.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([folder, list]) => ({ folder, files: list.sort((a, b) => a.path.localeCompare(b.path)) }));
}

export const folderTitle = (folder) => (folder ? `${folder}/` : 'Project root');

// Previews of files. box() makes a box (class "thumb <cls>") that shows the file's icon until
// the preview loads, which happens when the box scrolls into view of `root` (null: the window).
// Each file is fetched once per loader (as an object URL, so a list rendered again for a filter
// reuses it); close() revokes them, reset() forgets the boxes of a list about to be re-rendered.
export function thumbLoader(root = null) {
  const urls = new Map(); // path + mtime -> Promise<object URL | null>
  const pending = new WeakMap(); // box -> {f, w, h, describe}
  const fetchUrl = (f) => {
    const key = `${f.path}\n${f.mtime}`;
    if (!urls.has(key)) {
      urls.set(key, fetch(api.thumbUrl(f.path, f.mtime))
        .then((res) => (res.ok && (res.headers.get('Content-Type') ?? '').startsWith('image/') ? res.blob() : null))
        .then((blob) => (blob ? URL.createObjectURL(blob) : null))
        .catch(() => null));
    }
    return urls.get(key);
  };
  const load = async (box) => {
    const p = pending.get(box);
    const url = p && (await fetchUrl(p.f));
    if (!url || !box.isConnected) return; // no preview: the icon stays
    const img = h('img', { alt: '', draggable: 'false', decoding: 'async' });
    img.addEventListener('load', () => {
      const size = thumbFit(img.naturalWidth, img.naturalHeight, p.w, p.h);
      img.width = size.width;
      img.height = size.height;
      box.textContent = '';
      box.append(img);
      box.classList.add('loaded');
      if (p.describe) box.title = `Frame 1 · ${p.f.width && p.f.height ? `${p.f.width} × ${p.f.height}` : `preview ${img.naturalWidth} × ${img.naturalHeight}`}`;
    });
    img.src = url;
  };
  const io = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        load(e.target);
      }
    }, { root, rootMargin: '160px 0px' })
    : null;
  return {
    // describe: the box's tooltip names the frame and size once the preview shows.
    box(f, cls, boxW, boxH, { describe = false } = {}) {
      const box = h('span', { class: `thumb ${cls}`, html: fileIcon(f) });
      pending.set(box, { f, w: boxW, h: boxH, describe });
      if (io) io.observe(box);
      else load(box);
      return box;
    },
    reset() { io?.disconnect(); },
    close() {
      io?.disconnect();
      for (const p of urls.values()) p.then((u) => u && URL.revokeObjectURL(u));
    },
  };
}

// A file as a button row: preview, name, `extra` under it, a badge and size · time.
export function fileRow(f, onPick, { thumb, cls = '', extra = null, badge = null, title = f.path } = {}) {
  const name = baseName(f.path);
  const dot = name.lastIndexOf('.');
  const size = f.width && f.height ? `${f.width} × ${f.height} · ` : '';
  return h('button', {
    type: 'button', class: `of-row ${f.kind}${f.kind === 'aseprite' ? ' ase' : ''} ${cls}`.trim(), dataset: { path: f.path },
    title, onclick: () => onPick(f),
  },
  thumb,
  h('span', { class: 'of-text' },
    h('span', { class: 'of-name' }, name.slice(0, dot), h('span', { class: 'of-ext' }, name.slice(dot))),
    extra),
  badge ? h('span', { class: `of-badge ${badge.cls ?? ''}`.trim() }, badge.text ?? badge) : null,
  h('span', { class: 'of-meta' }, `${size}${formatSize(f.size)} · ${formatTime(f.mtime)}`));
}

export const folderTag = (f) => h('span', { class: 'of-folder' }, dirName(f.path) || 'project root');

// A filter box over a list of the project's files as .of-row buttons. Down in the box goes to the
// first row and Enter opens it; Up / Down move between rows, Up on the first row goes back to the
// box. fill(shown, all) appends the rows of the files that match the filter, again whenever it
// changes; `none` is said when there are no files. load(ctrl, pick) fetches the files (pick(all):
// the ones to list) unless the dialog closed; the list says why when they cannot be listed.
export function fileFilter({ cls = '', none, fill }) {
  const filter = h('input', { type: 'search', placeholder: 'Filter by name or folder…', class: 'of-filter', spellcheck: false, autocomplete: 'off', dataset: { ownEnter: '' } });
  const list = h('div', { class: `of-list ${cls}`.trim(), role: 'list' }, h('div', { class: 'of-empty muted' }, 'Loading…'));
  const thumbs = thumbLoader(list);
  let files = [];
  filter.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      list.querySelector('.of-row')?.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      list.querySelector('.of-row')?.click();
    }
  });
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...list.querySelectorAll('.of-row')];
    const i = rows.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    if (e.key === 'ArrowUp' && i === 0) filter.focus();
    else rows[clamp(i + (e.key === 'ArrowDown' ? 1 : -1), 0, rows.length - 1)].focus();
  });
  const render = () => {
    thumbs.reset();
    list.textContent = '';
    const shown = files.filter((f) => matchesQuery(f.path, filter.value));
    fill(shown, files);
    if (!shown.length) {
      list.append(h('div', { class: 'of-empty muted' }, files.length ? `Nothing matches “${filter.value.trim()}”.` : none));
    }
  };
  filter.addEventListener('input', render);
  const load = (ctrl, pick = (all) => all) => api.listFiles().then((res) => {
    if (ctrl.closed) return;
    files = pick(res.files ?? []);
    render();
  }).catch((e) => {
    list.textContent = '';
    list.append(h('div', { class: 'of-empty' }, `Could not list the project's files: ${e.message}`));
  });
  return { filter, list, thumbs, load };
}

// Runs open() for the picked file with the dialog busy; a failure shows in the dialog.
export async function openPicked(ctrl, list, path, open) {
  ctrl.setError(null);
  ctrl.setBusy(true);
  list.classList.add('busy');
  try {
    await open();
  } catch (e) {
    ctrl.setError(openErrorText(path, e.message));
  } finally {
    list.classList.remove('busy');
    if (!ctrl.closed) ctrl.setBusy(false);
  }
}
