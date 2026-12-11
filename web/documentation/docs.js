// The documentation page: the keys table (built from the editor's own key map, so it can never
// drift from the real keys), the table of contents (open beside the text on wide windows, a
// drop-down bar on narrow ones, marking the section in view) and screenshots that open at full
// size. Imports only shortcuts.js, which needs none of the editor's DOM. The page shows the same
// in every project: it never asks the server for the project's settings.

import { SHORTCUTS, GROUPS, displayKey } from '../js/shortcuts.js';

const NARROW = window.matchMedia('(max-width: 900px)');

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) el.append(c);
  return el;
}

// ---------- keys table ----------
// An entry of a part of the editor that only some projects have (its `feature` in shortcuts.js)
// says so in its row, with a link to what turns that part on. The row is there in every project:
// this page documents all of the editor.
const OPTIONAL = {
  rooms: { text: 'only with rooms', href: '#settings-rooms' },
  moods: { text: 'only with moods', href: '#settings-moods' },
  ramps: { text: 'only with ramps', href: '#palette' },
};

// The entries the keyboard shortcuts window lists in a project that has every feature: those with
// keys, or a written-out `display`.
export function keyGroups() {
  return GROUPS.map((group) => ({
    group,
    items: SHORTCUTS.filter((s) => s.group === group && (s.keys.length || s.display)),
  })).filter((g) => g.items.length);
}

// "Ctrl+Shift+Z or Ctrl+Y" as <kbd> pieces; punctuation and arrows get the bigger glyph style. A
// written-out `display` ("Ctrl+wheel · Ctrl+Shift+wheel") is one <kbd> per part, each on its own
// line, so the column stays narrow.
function keyNodes(entry) {
  if (entry.display) return entry.display.split(' · ').flatMap((part, i) => [i ? h('br') : null, h('kbd', {}, part)]);
  const out = [];
  entry.keys.forEach((combo, i) => {
    if (i) out.push(h('span', { class: 'or' }, 'or'));
    displayKey(combo).split(/\+(?!$)/).forEach((part, j) => {
      if (j) out.push(h('span', { class: 'plus' }, '+'));
      out.push(h('kbd', part.length === 1 && !/[a-z0-9]/i.test(part) ? { class: 'glyph' } : {}, part));
    });
  });
  return out;
}

function renderKeys() {
  const root = document.getElementById('keys-table');
  if (!root) return;
  root.textContent = '';
  for (const { group, items } of keyGroups()) {
    root.append(h('section', { class: 'keys-group', dataset: { group } },
      h('h3', {}, group),
      h('table', {}, h('tbody', {}, items.map((s) => {
        const optional = OPTIONAL[s.feature];
        return h('tr', { dataset: optional ? { id: s.id, feature: s.feature } : { id: s.id } },
          h('td', { class: 'k' }, keyNodes(s)),
          h('td', {}, s.label, optional ? ' ' : null,
            optional ? h('a', { class: 'optional-tag key-optional', href: optional.href }, optional.text) : null));
      })))));
  }
}

// ---------- table of contents ----------
function initToc() {
  const details = document.querySelector('.toc details');
  if (!details) return;
  const current = details.querySelector('.toc-current');
  const links = [...details.querySelectorAll('a[href^="#"]')];
  const targets = links.map((a) => document.getElementById(a.hash.slice(1)));

  // Wide: always open beside the text. Narrow: closed until the bar is clicked.
  const fit = () => { details.open = !NARROW.matches; };
  NARROW.addEventListener('change', fit);
  fit();
  for (const a of links) {
    a.addEventListener('click', () => { if (NARROW.matches) details.open = false; });
  }
  document.addEventListener('click', (e) => {
    if (NARROW.matches && details.open && !details.contains(e.target)) details.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && NARROW.matches && details.open) {
      details.open = false;
      details.querySelector('summary').focus();
    }
  });

  // The section in view: the last one whose heading has passed a line near the top.
  let shown = -1;
  let queued = false;
  const spy = () => {
    queued = false;
    const line = Math.min(160, window.innerHeight * 0.3);
    let at = 0;
    targets.forEach((t, i) => { if (t && t.getBoundingClientRect().top <= line) at = i; });
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) at = targets.length - 1;
    if (at === shown) return;
    links[shown]?.removeAttribute('aria-current');
    shown = at;
    links[at].setAttribute('aria-current', 'true');
    if (current) current.textContent = links[at].textContent;
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(spy);
  };
  window.addEventListener('scroll', queue, { passive: true });
  window.addEventListener('resize', queue);
  spy();
}

// ---------- screenshots at full size ----------
function initLightbox() {
  const box = document.querySelector('dialog.lightbox');
  if (!box || typeof box.showModal !== 'function') return; // the links still open the image
  for (const a of document.querySelectorAll('figure.shot a')) {
    a.addEventListener('click', (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return; // new tab
      e.preventDefault();
      box.append(h('img', { src: a.href, alt: a.querySelector('img')?.alt ?? '' }));
      box.showModal();
      box.querySelector('.lightbox-close').focus();
    });
  }
  // Any click closes it (the picture, the button or around it); Esc closes it natively.
  box.addEventListener('click', () => box.close());
  box.addEventListener('close', () => box.querySelector('img')?.remove());
}

renderKeys();
initToc();
initLightbox();
