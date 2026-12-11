// Toasts: one short message at the bottom of the canvas view, optionally with one action button
// ("Undo & unlink this frame", "Keep it outside"). One at a time: a new toast replaces the old.
// It hides itself after `duration` ms (default 6 s; 0 = until closed), but never while the
// pointer is over it or the keyboard focus is in it. Keyboard: the buttons are ordinary buttons
// (Tab reaches them; F6 jumps to the toast from the canvas), Escape inside it closes it.
//
//   import { toast } from './ui/toast.js';
//   const t = toast('Also changed in frames 1, 7', { kind: 'warn', action: { label: 'Undo', run: () => … } });
//   t.close();
//
// kind: 'info' (default) | 'ok' | 'warn' | 'error'. The action's run() is called once, then the
// toast closes (unless run returns false). Toasts close when another document is opened.

import { h } from './dom.js';
import { ICONS } from '../icons.js';
import * as shortcuts from '../shortcuts.js';

const DEFAULT_DURATION = 6000;
const KIND_ICON = { info: 'info', ok: 'check', warn: 'warn', error: 'error' };

let current = null; // {el, close, timer, ...}

// The element toasts are shown in: the bottom of the canvas view (it never covers the panels or
// the import note under the view), else the canvas area, else the page.
function host() {
  return document.querySelector('#canvas-area .view-box') ?? document.getElementById('canvas-area') ?? document.body;
}

export function toast(text, { action = null, kind = 'info', duration = DEFAULT_DURATION, id = '' } = {}) {
  closeToast();
  const icon = ICONS[KIND_ICON[kind] ?? 'info'];
  const el = h('div', {
    class: `toast ${kind}`, role: kind === 'error' || kind === 'warn' ? 'alert' : 'status',
    'aria-live': 'polite', dataset: id ? { toast: id } : null,
  },
  h('span', { class: 'toast-icon', html: icon }),
  h('span', { class: 'toast-text' }, text));
  const t = { el, timer: 0, hovered: false, closed: false, close: () => close(t) };

  if (action) {
    el.append(h('button', {
      type: 'button', class: 'toast-action', title: `${action.label} (F6 then Enter)`,
      onclick: () => {
        if (t.closed) return;
        let keep = false;
        try { keep = action.run?.() === false; } catch (e) { console.error('toast action failed', e); }
        if (!keep) t.close();
      },
    }, action.label));
  }
  el.append(h('button', {
    type: 'button', class: 'toast-close ghost icon-btn', title: 'Dismiss', 'aria-label': 'Dismiss', html: ICONS.close,
    onclick: () => t.close(),
  }));

  const arm = () => {
    clearTimeout(t.timer);
    if (duration > 0 && !t.hovered && !el.contains(document.activeElement)) t.timer = setTimeout(() => t.close(), duration);
  };
  el.addEventListener('pointerenter', () => { t.hovered = true; clearTimeout(t.timer); });
  el.addEventListener('pointerleave', () => { t.hovered = false; arm(); });
  el.addEventListener('focusin', () => clearTimeout(t.timer));
  el.addEventListener('focusout', () => setTimeout(arm));
  // Pointer presses on the toast stay on it (the canvas below never sees them).
  el.addEventListener('pointerdown', (e) => e.stopPropagation());
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      t.close();
    }
  });

  host().append(el);
  current = t;
  arm();
  return t;
}

function close(t) {
  if (t.closed) return;
  t.closed = true;
  clearTimeout(t.timer);
  t.el.remove(); // focus inside it falls back to the page, where the shortcuts work again
  if (current === t) current = null;
}

export function closeToast() {
  if (current) current.close();
}

export const currentToast = () => current;

// F6 ('toast.focus') moves the keyboard focus into the toast (its first button), and back out.
// Without a toast the key is the browser's again.
function focusToast() {
  if (!current) return false;
  if (current.el.contains(document.activeElement)) document.activeElement.blur();
  else current.el.querySelector('button')?.focus();
  return true;
}

export function init(editor) {
  editor.on('doc', closeToast);
  shortcuts.handle('toast.focus', focusToast);
}
