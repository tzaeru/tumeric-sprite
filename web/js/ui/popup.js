// Menus and popovers in #popup-root: top-bar drop-downs, the timeline's right-click menus, the
// save details and the timeline's small editors. One popup at a time; it closes on a press
// outside it and on Escape (which goes no further, so it does not also cancel in the editor).
// A menu also closes on window blur and resize and on any key it does not use itself; a popover
// stays open then, so what is being typed in it is not lost. A popover's onClose(reason) runs
// as it closes: 'escape', 'outside' (a press elsewhere) or 'close' (closePopup or another popup).
//
// at: a button (the popup opens below it and the button shows as open meanwhile; pressing it
// again is up to its click handler, see popupAnchor), a rect {left, top, bottom} (below it, or
// above it when there is no room) or a point {x, y}.

import { h } from './dom.js';

const MENU_KEYS = ['ArrowUp', 'ArrowDown', 'Enter', ' ', 'Shift'];
const MARGIN = 6;

let current = null; // {el, anchor: button or null, menu: bool, onClose}

export const popupAnchor = () => current?.anchor ?? null;

export function closePopup(reason = 'close') {
  const c = current;
  if (!c) return;
  current = null;
  try {
    c.onClose?.(typeof reason === 'string' ? reason : 'close'); // also used as a click handler
  } finally {
    c.el.remove();
    c.anchor?.classList.remove('open');
    c.anchor?.setAttribute('aria-expanded', 'false');
  }
}

function show(el, at, { menu = false, align = 'left', onClose = null } = {}) {
  closePopup();
  const anchor = at instanceof Element ? at : null;
  current = { el, anchor, menu, onClose };
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  document.getElementById('popup-root').append(el);
  const r = anchor ? anchor.getBoundingClientRect() : at;
  const point = r.bottom == null;
  const { width, height } = el.getBoundingClientRect();
  const left = point ? r.x : align === 'right' ? r.right - width : r.left;
  let top = point ? r.y : r.bottom + 4;
  if (top + height > innerHeight - MARGIN) top = point ? innerHeight - height - MARGIN : r.top - 4 - height;
  el.style.left = `${Math.max(MARGIN, Math.min(left, innerWidth - width - MARGIN))}px`;
  el.style.top = `${Math.max(MARGIN, top)}px`;
  if (anchor) {
    anchor.classList.add('open');
    anchor.setAttribute('aria-expanded', 'true');
  }
}

// items: {label, action, id (data-action), keys, checked (true/false = checkable), disabled,
// danger, hint}, 'sep' or {heading}. A check column (and heading indent) appears when some item
// is checkable or a heading. Arrow keys move, Enter / Space run; focusFirst for keyboard opens.
export function openMenu(at, items, { focusFirst = false } = {}) {
  const checks = items.some((it) => it?.heading || it?.checked != null);
  const menu = h('div', { class: checks ? 'menu with-checks' : 'menu', role: 'menu', tabindex: '-1' });
  for (const it of items) {
    if (!it) continue;
    if (it === 'sep') {
      if (menu.lastChild && !menu.lastChild.classList.contains('menu-sep')) menu.append(h('div', { class: 'menu-sep', role: 'separator' }));
    } else if (it.heading) {
      menu.append(h('div', { class: 'menu-heading' }, it.heading));
    } else {
      const checkable = it.checked != null;
      const b = h('button', {
        type: 'button', class: `menu-item${it.danger ? ' danger' : ''}`, role: checkable ? 'menuitemcheckbox' : 'menuitem',
        'aria-checked': checkable ? String(!!it.checked) : null, disabled: !!it.disabled, title: it.hint,
        dataset: it.id ? { action: it.id } : null,
        onclick: () => { closePopup(); it.action?.(); },
        onpointerenter: () => b.focus({ preventScroll: true }),
      },
      checks ? h('span', { class: 'menu-check', 'aria-hidden': 'true' }, it.checked ? '✓' : '') : null,
      h('span', { class: 'menu-label' }, it.label),
      h('span', { class: 'menu-keys' }, it.keys ?? ''));
      menu.append(b);
    }
  }
  if (menu.lastChild?.classList.contains('menu-sep')) menu.lastChild.remove();
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const list = [...menu.querySelectorAll('.menu-item:not(:disabled)')];
      const i = list.indexOf(document.activeElement);
      const d = e.key === 'ArrowDown' ? 1 : -1;
      list[i < 0 ? (d > 0 ? 0 : list.length - 1) : (i + d + list.length) % list.length]?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.stopPropagation(); // the focused item clicks; the editor's shortcuts do not see the key
    }
  });
  show(menu, at, { menu: true });
  (focusFirst && menu.querySelector('.menu-item:not(:disabled)') || menu).focus({ preventScroll: true });
  return menu;
}

// content: element(s). focus: the element to focus (default: the first field or button).
// onClose(reason): see the top of this file.
export function openPopover(at, content, { cls = '', label, align = 'left', focus, onClose } = {}) {
  const el = h('div', { class: `popover ${cls}`.trim(), role: 'dialog', 'aria-label': label }, content);
  show(el, at, { align, onClose });
  const f = focus ?? el.querySelector('input, select, button');
  if (f) {
    f.focus();
    if (f.select && f.type !== 'range') f.select();
  }
  return el;
}

window.addEventListener('pointerdown', (e) => {
  if (current && !current.el.contains(e.target) && !current.anchor?.contains(e.target)) closePopup('outside');
}, true);
window.addEventListener('keydown', (e) => {
  if (!current) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    const back = current.anchor && current.el.contains(document.activeElement) ? current.anchor : null;
    closePopup('escape');
    back?.focus();
  } else if (current.menu && (!current.el.contains(e.target) || !MENU_KEYS.includes(e.key))) {
    closePopup();
  }
}, true);
const closeMenu = () => { if (current?.menu) closePopup(); };
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);
