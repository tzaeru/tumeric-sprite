// DOM helpers shared by the UI modules: element builder, HTML escaping, action buttons and
// segmented button groups.

import * as shortcuts from '../shortcuts.js';

export const $ = (sel, root = document) => root.querySelector(sel);

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// What was typed into a number field; '?' when the browser could not read it as a number
// (Firefox keeps 'abc' on screen but reports value ''), so validation can say so.
export const numberText = (input) => (input.validity?.badInput ? '?' : input.value);

// h('button', {class: 'x', title: 'y', onclick: fn, html: '<svg…>'}, 'text', childNode)
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (typeof v !== 'string' && k in el) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

// A button that runs a shortcuts.js action. Its tooltip shows the action's keys, and it is
// disabled until some module registers a handler for the action (and while isEnabled() says no).
export function actionButton(id, { label, icon, cls = '', title, isEnabled } = {}) {
  const btn = h('button', { type: 'button', class: cls, dataset: { action: id }, html: icon, onclick: () => shortcuts.run(id, { source: 'button' }) },
    label ? h('span', { class: 'btn-label' }, label) : null);
  btn.update = () => {
    btn.title = shortcuts.tooltip(id, title);
    btn.setAttribute('aria-label', shortcuts.entry(id)?.label ?? label ?? id);
    btn.disabled = !shortcuts.has(id) || (isEnabled ? !isEnabled() : false);
  };
  shortcuts.onChange(btn.update);
  btn.update();
  return btn;
}

// A row of toggle buttons for one value: items [{value, label, title, html}]. Returns the group
// element; group.sync(value) marks the current item.
export function segmented(items, value, onPick, { cls = '', label, title } = {}) {
  const seg = h('div', { class: `seg ${cls}`.trim(), role: 'group', 'aria-label': label, title });
  for (const it of items) {
    seg.append(h('button', {
      type: 'button', class: it.html ? 'seg-btn' : 'seg-btn text', html: it.html,
      title: it.title ?? it.label, 'aria-label': it.title ?? it.label, dataset: { value: String(it.value) },
      onclick: () => onPick(it.value),
    }, it.html ? null : it.label));
  }
  seg.sync = (v) => { for (const b of seg.children) b.classList.toggle('active', b.dataset.value === String(v)); };
  seg.sync(value);
  return seg;
}
