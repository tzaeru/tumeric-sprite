// Modal dialogs in #dialog-root, and small form helpers the dialogs share.
//
// A visible child of #dialog-root suspends the global shortcuts (shortcuts.modalOpen), so the
// top dialog owns the keyboard: Esc cancels, Enter presses the default button (unless focus is
// on another button, a textarea or a select), Tab cycles inside the dialog. Dialogs stack: a
// question asked from inside a dialog opens above it and focus returns to it afterwards.

import { ICONS } from '../icons.js';
import { $, h } from './dom.js';

const stack = [];
let seq = 0;
let keysBound = false;

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables(box) {
  return [...box.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
}

export const dialogOpen = () => stack.length > 0;

function onKey(e) {
  const top = stack.at(-1);
  if (!top || e.isComposing) return;
  const t = e.target;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (top.dismissable && !top.busy) top.close(null);
  } else if (e.key === 'Enter') {
    if (t instanceof Element && (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.tagName === 'BUTTON' && t !== top.defaultButton))) return;
    if (t instanceof Element && t.closest('[data-own-enter]')) return;
    e.preventDefault();
    e.stopPropagation();
    const btn = top.defaultButton;
    if (!btn || top.busy) return;
    if (!btn.disabled) btn.click();
    else if (top.whenReady) {
      // The default button waits for a check (a path the server is looking up), e.g. Enter
      // right after typing a name: press it as soon as the check is done and allows it.
      Promise.resolve(top.whenReady()).then(() => {
        if (!top.closed && !top.busy && !btn.disabled) btn.click();
      });
    }
  } else if (e.key === 'Tab') {
    const list = focusables(top.el);
    if (!list.length) return;
    const i = list.indexOf(document.activeElement);
    if (e.shiftKey && (i <= 0)) { e.preventDefault(); list.at(-1).focus(); }
    else if (!e.shiftKey && (i < 0 || i === list.length - 1)) { e.preventDefault(); list[0].focus(); }
  } else if ((e.ctrlKey || e.metaKey) && /^[sonpw]$/i.test(e.key)) {
    e.preventDefault(); // keep the browser's own save/open/print dialogs away while a dialog is up
  }
}

// opts: title, body (Node or array), buttons [{label, value, kind: 'primary'|'danger'|'',
// default, disabled, title, left (place at the left of the footer), onClick(ctrl) -> false keeps
// the dialog open, otherwise its result (or the button value) closes it; may be async}],
// cls, width, dismissable (default true), focus (element), onClose(value), whenReady() -> Promise
// (Enter while the default button is disabled waits for it, then presses the button if enabled).
// Returns ctrl {el, body, result (Promise of the value; null when cancelled), close(value),
// setError(text|null), setBusy(on), button(value)}.
export function openDialog(opts) {
  if (!keysBound) {
    window.addEventListener('keydown', onKey, true);
    keysBound = true;
  }
  const { title, body, buttons = [], cls = '', width, dismissable = true } = opts;
  const root = $('#dialog-root');
  const prevFocus = document.activeElement;
  let resolve;
  const result = new Promise((r) => { resolve = r; });
  const titleId = `dlg-title-${++seq}`;
  const errorEl = h('div', { class: 'dlg-error alert error', role: 'alert', hidden: true });
  const bodyEl = h('div', { class: 'dlg-body' }, body);
  const left = h('div', { class: 'dlg-foot-left' });
  const right = h('div', { class: 'dlg-foot-right' });
  const head = h('header', { class: 'dlg-head' }, h('h2', { id: titleId }, title));
  const box = h('div', {
    class: `dlg ${cls}`.trim(), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId,
    style: width ? { width: typeof width === 'number' ? `${width}px` : width } : null,
  }, head, bodyEl, errorEl, h('footer', { class: 'dlg-foot' }, left, right));
  const backdrop = h('div', { class: 'dlg-backdrop' }, box);

  const ctrl = {
    el: box, body: bodyEl, result, dismissable, busy: false, defaultButton: null, closed: false, whenReady: opts.whenReady ?? null,
    buttons: new Map(),
    close(value = null) {
      if (ctrl.closed) return;
      ctrl.closed = true;
      backdrop.remove();
      const i = stack.indexOf(ctrl);
      if (i >= 0) stack.splice(i, 1);
      const next = stack.at(-1);
      if (next) next.restoreFocus();
      else if (prevFocus instanceof HTMLElement && prevFocus.isConnected && prevFocus !== document.body) prevFocus.focus({ preventScroll: true });
      try { opts.onClose?.(value); } finally { resolve(value); }
    },
    setError(text) {
      errorEl.textContent = text || '';
      errorEl.hidden = !text;
    },
    setBusy(on) {
      ctrl.busy = !!on;
      box.classList.toggle('busy', ctrl.busy);
      for (const b of box.querySelectorAll('.dlg-foot button')) {
        if (on) { b.dataset.wasDisabled = b.disabled ? '1' : ''; b.disabled = true; }
        else { b.disabled = b.dataset.wasDisabled === '1'; delete b.dataset.wasDisabled; }
      }
    },
    button: (value) => ctrl.buttons.get(value) ?? null,
    lastFocus: null,
    restoreFocus() {
      const f = ctrl.lastFocus;
      if (f && f.isConnected && box.contains(f)) f.focus({ preventScroll: true });
      else (focusables(box)[0] ?? box).focus({ preventScroll: true });
    },
  };
  box.tabIndex = -1;
  box.addEventListener('focusin', (e) => { ctrl.lastFocus = e.target; });

  if (dismissable) {
    head.append(h('button', {
      type: 'button', class: 'icon-btn ghost dlg-x', title: 'Close (Esc)', 'aria-label': 'Close',
      html: ICONS.close, onclick: () => { if (!ctrl.busy) ctrl.close(null); },
    }));
  }

  for (const b of buttons) {
    const btn = h('button', {
      type: 'button', class: [b.kind, b.cls].filter(Boolean).join(' '), title: b.title,
      disabled: !!b.disabled, dataset: { value: String(b.value ?? '') },
    }, b.label);
    btn.addEventListener('click', async () => {
      if (ctrl.busy || btn.disabled) return;
      if (!b.onClick) { ctrl.close(b.value ?? null); return; }
      ctrl.setError(null);
      let r;
      try {
        r = b.onClick(ctrl);
        if (r instanceof Promise) {
          ctrl.setBusy(true);
          try { r = await r; } finally { if (!ctrl.closed) ctrl.setBusy(false); }
        }
      } catch (e) {
        ctrl.setError(e?.message ?? String(e));
        return;
      }
      if (r !== false && !ctrl.closed) ctrl.close(r === undefined || r === true ? (b.value ?? null) : r);
    });
    if (b.default) ctrl.defaultButton = btn;
    ctrl.buttons.set(b.value, btn);
    (b.left ? left : right).append(btn);
  }

  root.append(backdrop);
  stack.push(ctrl);
  const first = opts.focus === 'dialog' ? box : opts.focus ?? box.querySelector('[autofocus]') ?? box.querySelector('.dlg-body input:not([type=checkbox]):not([type=radio]), .dlg-body textarea') ?? ctrl.defaultButton ?? focusables(box)[0] ?? box;
  first.focus({ preventScroll: true });
  if (first.select && first.tagName === 'INPUT' && opts.selectText !== false) first.select();
  return ctrl;
}

// A question with buttons. Resolves with the chosen button's value, or null (Esc / close).
// message and detail may be strings or nodes.
export function ask({ title, message, detail, buttons, cls = '', icon = null, width = 440 }) {
  const body = h('div', { class: 'ask' },
    icon ? h('span', { class: `ask-icon ${icon}`, html: ICONS[icon] }) : null,
    h('div', { class: 'ask-text' },
      message ? h('p', { class: 'ask-msg' }, message) : null,
      detail ? h('div', { class: 'ask-detail' }, detail) : null));
  return openDialog({ title, body, buttons, cls: `dlg-ask ${cls}`, width }).result;
}

// "<path> already exists": resolves to true when the user chose to replace it.
export async function askReplace(path, detail, title = 'Replace the existing file?') {
  const choice = await ask({
    title,
    icon: 'warn',
    message: h('span', {}, h('code', {}, path), ' already exists.'),
    detail,
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'Replace', value: 'replace', kind: 'danger primary', default: true },
    ],
  });
  return choice === 'replace';
}

// ---------- form helpers ----------
// A labelled row: label text, the control, optional hint below.
export function field(label, control, hint = null) {
  return h('label', { class: 'fld' },
    h('span', { class: 'fld-label' }, label),
    control,
    hint ? h('span', { class: 'fld-hint' }, hint) : null);
}

// Radio cards: choices [{value, title, text, extra}] -> {el, value, set(v), onChange}.
export function choiceCards(name, choices, value, onChange, cls = '') {
  const el = h('div', { class: `cards ${cls}`.trim(), role: 'radiogroup' });
  const state = { el, value };
  const inputs = [];
  for (const c of choices) {
    const input = h('input', { type: 'radio', name, value: String(c.value), checked: c.value === value });
    input.addEventListener('change', () => {
      if (!input.checked) return;
      state.value = c.value;
      sync();
      onChange?.(c.value);
    });
    inputs.push([input, c]);
    el.append(h('label', { class: 'card', dataset: { value: String(c.value) } },
      input,
      h('span', { class: 'card-title' }, c.title),
      c.text ? h('span', { class: 'card-text' }, c.text) : null,
      c.extra ?? null));
  }
  const sync = () => {
    for (const [input, c] of inputs) {
      input.checked = c.value === state.value;
      input.parentElement.classList.toggle('on', input.checked);
    }
  };
  state.set = (v) => { state.value = v; sync(); };
  sync();
  return state;
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// "14:05" today, "yesterday 14:05", "12 Oct 14:05", "12 Oct 2025".
export function formatTime(ms, now = Date.now()) {
  const d = new Date(ms);
  const n = new Date(now);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(n) - day(d)) / 86400000);
  if (diff === 0) return `today ${hm}`;
  if (diff === 1) return `yesterday ${hm}`;
  const md = d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return d.getFullYear() === n.getFullYear() ? `${md} ${hm}` : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}
