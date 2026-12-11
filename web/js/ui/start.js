// Start panel: what the editor shows over the canvas area when it opens without ?file — continue
// with the last file, start a new sprite from one of the project's size presets that have a hint
// (the New dialog with that preset), recent files with previews, Open…, and a link to the
// documentation.
//
// It is not modal: the untitled sprite is ready underneath, every shortcut works, and the
// panel goes away by itself on the first press on the canvas, when any document is opened or
// created, on Esc and with its close button. Only the card catches the pointer; presses around
// it reach the canvas. Never shown with ?nostart in the URL or when localStorage
// 'tq-sprite.start' is "off" (tests and tools that load the page use these).

import * as api from '../api.js';
import * as shortcuts from '../shortcuts.js';
import { loadRecent, baseName, dirName } from '../docio.js';
import { ICONS } from '../icons.js';
import { loadJSON, openErrorText } from '../util.js';
import { formatTime } from './dialog-base.js';
import { openFile } from './file-flow.js';
import { openNewDialog } from './dialog-new.js';
import { DOCS_URL } from './dialog-shortcuts.js';
import { thumbLoader } from './file-list.js';
import { h } from './dom.js';

const STORE_KEY = 'tq-sprite.start';
const RECENT_MAX = 5;

let ed = null;
let panel = null; // {el, thumbs, busy, cont, recent, error}

// Whether the start panel belongs on a page with this query string.
function shouldShow(search = location.search) {
  const q = new URLSearchParams(search);
  if (q.has('file') || q.has('nostart')) return false;
  return loadJSON(STORE_KEY) !== 'off';
}

// What to offer from the recent list and /api/files: {next: file to continue with, recent: up to
// `max` more}. Recent entries whose file is gone are skipped; an imported .aseprite / .png whose
// .tqsprite exists now continues with the .tqsprite (the saved work), each file once.
export function startItems(recent, files, max = RECENT_MAX) {
  const byPath = new Map((files ?? []).map((f) => [f.path, f]));
  const out = [];
  const seen = new Set();
  for (const r of recent ?? []) {
    let f = byPath.get(r?.path);
    if (f?.native && byPath.has(f.native)) f = byPath.get(f.native);
    if (!f || seen.has(f.path)) continue;
    seen.add(f.path);
    out.push({ ...f, opened: r.time });
  }
  return { next: out[0] ?? null, recent: out.slice(1, 1 + max) };
}

function dismissStart() {
  if (!panel) return;
  const p = panel;
  panel = null;
  p.el.remove();
  p.thumbs.close();
}

const where = (f) => `${dirName(f.path) || 'project root'} · ${formatTime(f.opened ?? f.mtime)}`;

async function open(path) {
  if (!panel || panel.busy) return;
  const p = panel;
  p.busy = true;
  p.el.classList.add('busy');
  p.error.hidden = true;
  try {
    await openFile(path); // a new doc dismisses the panel
  } catch (e) {
    if (panel === p) {
      p.error.textContent = openErrorText(path, e.message);
      p.error.hidden = false;
    }
  } finally {
    p.busy = false;
    p.el.classList.remove('busy');
  }
}

function renderFiles(items) {
  if (!panel) return;
  const { next, recent } = items;
  panel.cont.textContent = '';
  panel.recent.textContent = '';
  if (next) {
    panel.cont.append(h('button', {
      type: 'button', class: 'st-continue', dataset: { path: next.path }, title: `Open ${next.path}`,
      onclick: () => open(next.path),
    },
    panel.thumbs.box(next, 'st-thumb big', 72, 52),
    h('span', { class: 'st-text' },
      h('span', { class: 'st-kicker' }, 'Continue'),
      h('span', { class: 'st-name' }, baseName(next.path)),
      h('span', { class: 'st-where' }, where(next))),
    h('span', { class: 'st-go', html: ICONS.right })));
  }
  if (recent.length) {
    panel.recent.append(h('div', { class: 'st-label caps' }, 'Recent'),
      h('div', { class: 'st-recent-list' }, recent.map((f) => h('button', {
        type: 'button', class: 'st-file', dataset: { path: f.path }, title: `Open ${f.path}`,
        onclick: () => open(f.path),
      },
      panel.thumbs.box(f, 'st-thumb small', 40, 30),
      h('span', { class: 'st-text' },
        h('span', { class: 'st-name' }, baseName(f.path)),
        h('span', { class: 'st-where' }, where(f)))))));
  }
}

function showStart() {
  if (panel || !ed) return;
  const area = document.getElementById('canvas-area');
  if (!area) return;
  const close = h('button', {
    type: 'button', class: 'icon-btn ghost st-close', html: ICONS.close,
    title: 'Close — draw on the untitled sprite (Esc)', 'aria-label': 'Close the start panel',
    onclick: () => dismissStart(),
  });
  const newButtons = ed.project.presets.filter((p) => p.hint).map((p) => h('button', {
    type: 'button', class: 'st-new', dataset: { preset: p.id }, title: `New ${p.title.toLowerCase()}: ${p.hint}`,
    onclick: () => openNewDialog(ed, { preset: p.id }),
  },
  h('span', { class: 'st-new-title' }, h('span', { class: 'st-plus', html: ICONS.plus }), p.title),
  h('span', { class: 'st-new-size' }, `${p.w} × ${p.h}`)));
  const cont = h('div', { class: 'st-cont' });
  const recent = h('div', { class: 'st-recent' });
  const error = h('div', { class: 'alert error st-error', role: 'alert', hidden: true });
  const card = h('div', { class: 'st-card' },
    h('div', { class: 'st-head' }, h('h2', { class: 'st-title' }, 'What are you drawing today?'), close),
    cont,
    newButtons.length ? h('div', { class: 'st-label caps' }, 'New') : null,
    newButtons.length ? h('div', { class: 'st-new-row' }, newButtons) : null,
    recent,
    error,
    h('div', { class: 'st-foot' },
      h('button', {
        type: 'button', class: 'st-open', html: ICONS.open, title: shortcuts.tooltip('file.open', 'Open a sprite, an .aseprite file or an image'),
        onclick: () => shortcuts.run('file.open', { source: 'button' }),
      }, h('span', {}, 'Open…')),
      h('button', { type: 'button', class: 'link st-blank', onclick: () => dismissStart() },
        `or just draw on the untitled ${ed.doc ? `${ed.doc.width} × ${ed.doc.height}` : ''} sprite`),
      h('a', { class: 'link st-docs', href: DOCS_URL, target: '_blank', rel: 'noopener', title: 'A tutorial and a reference for the editor (opens in a new tab)' }, 'Documentation')));
  const el = h('div', { class: 'start-panel', role: 'region', 'aria-label': 'Start' }, card);
  panel = { el, thumbs: thumbLoader(), busy: false, cont, recent, error };
  area.append(el);

  const recentList = loadRecent();
  if (recentList.length) {
    const p = panel;
    api.listFiles()
      .then((res) => { if (panel === p) renderFiles(startItems(recentList, res.files ?? [])); })
      .catch(() => { /* no list: the New and Open buttons still work */ });
  }
}

export function init(editor) {
  ed = editor;
  ed.on('ready', () => { if (shouldShow()) showStart(); });
  ed.on('doc', dismissStart);
  // Esc closes the panel first (then means cancel / deselect again).
  shortcuts.handle('cancel', () => {
    if (!panel) return false;
    dismissStart();
    return true;
  });
  ed.view.canvas.addEventListener('pointerdown', dismissStart, true);
}
