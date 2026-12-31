// Palette panel (#palette-panel): the palette in its ramp layout (two ramps per row; the
// transparent swatch and the colors that belong to no ramp on a row of their own above) or, for a
// palette without ramps, as a plain grid; primary/secondary colors with swap and reset, a search
// box that dims colors whose name does not match, and a strip of the colors this frame (or the
// whole sprite) already uses.
// Left click = primary, right click = secondary, everywhere in the panel. Ctrl+wheel, here or on
// the canvas, steps the primary color through the palette (Shift: the secondary): 'color.cycle'.

import { RAMP_STEPS, toHex, luminance } from '../palette.js';
import { layerDrawings } from '../doc.js';
import { solid } from '../pixels.js';
import * as shortcuts from '../shortcuts.js';
import { ICONS } from '../icons.js';
import { matchesQuery, plural, loadJSON, saveJSON, WheelSteps } from '../util.js';
import { $, h, segmented } from './dom.js';
import { opacitySlider } from './opacity-slider.js';

export const TRANSPARENT = -2; // layout index of the transparent swatch (-1 = not in the palette)
const USED_MAX = 64;
const USED_ALL_KEY = 'tq-sprite.used-all'; // the used strip shows every row (else two, scrolling)

const PLAIN_COLS = 10; // swatches per row of a palette without ramps

// {special: [index], rows: [[[index], [index]]], cols} — the palette's ramps (palette.ramps) two
// to a row, an odd last one beside an empty group, with the transparent swatch and the colors
// after the ramps in `special`; a palette without ramps is plain rows of PLAIN_COLS. cols: the
// swatches in a full row.
export function paletteLayout(palette) {
  const n = palette.size;
  const rows = [];
  const r = palette.ramps;
  if (r) {
    const ramp = (k) => (k < r.count ? Array.from({ length: r.size }, (_, j) => k * r.size + j) : []);
    for (let k = 0; k < r.count; k += 2) rows.push([ramp(k), ramp(k + 1)]);
    const special = [TRANSPARENT];
    for (let i = r.size * r.count; i < n; i++) special.push(i);
    return { special, rows, cols: 2 * r.size };
  }
  for (let i = 0; i < n; i += PLAIN_COLS) rows.push([Array.from({ length: Math.min(PLAIN_COLS, n - i) }, (_, j) => i + j)]);
  return { special: [TRANSPARENT], rows, cols: PLAIN_COLS };
}

// Fills a .pp-grid with the palette's swatches in that layout; sw(index) makes one.
export function fillPaletteGrid(grid, palette, sw) {
  const layout = paletteLayout(palette);
  grid.classList.toggle('plain', !palette.ramps);
  grid.style.setProperty('--pp-cols', String(layout.cols));
  grid.append(h('div', { class: 'pp-row pp-special' }, layout.special.map(sw)),
    ...layout.rows.map((row) => h('div', { class: 'pp-row' }, row.map((group) => h('div', { class: 'pp-ramp' }, group.map(sw))))));
}

// The name of the ramp a color is in, which is its middle color's ("Candle Glow" for any of the
// five Candle Glow colors); null outside the ramps.
export function rampName(palette, i) {
  const k = palette.rampStart(i);
  if (k < 0) return null;
  const pivot = palette.names[k + Math.floor(palette.ramps.size / 2)];
  if (pivot) return pivot;
  return (palette.names[k] ?? '').replace(new RegExp(`\\s+(${RAMP_STEPS.join('|')})$`), '') || null;
}

// The search box's placeholder: its two example words only for a palette that has such colors.
const SEARCH_EXAMPLES = ['skin', 'moss'];
const searchPlaceholder = (palette) => (palette && SEARCH_EXAMPLES.every((w) => palette.names.some((n) => matchesQuery(n ?? '', w)))
  ? `Find color… (${SEARCH_EXAMPLES.join(', ')})` : 'Find color…');

const colorName = (palette, i) => (i === TRANSPARENT ? 'Transparent' : palette.names[i] || toHex(palette.colors[i]));

// Search: every word must occur in the name, ramp name or hex. Empty query matches everything.
export function colorMatches(palette, i, query) {
  const hay = i === TRANSPARENT
    ? 'transparent erase clear'
    : `${palette.names[i] ?? ''} ${rampName(palette, i) ?? ''} ${toHex(palette.colors[i])}`;
  return matchesQuery(hay, query);
}

// Distinct colors, whatever their opacity (as solid pixels), in one frame (frame = index) or in every drawing (frame = null) of the
// layers that are not guides, their proposals included, in palette order (off-palette colors last).
export function usedColors(doc, palette, frame = null) {
  const seen = new Set();
  const visit = (px) => {
    let last = 0;
    for (let i = 0; i < px.length; i++) {
      const p = px[i];
      if (p === last) continue;
      last = p;
      if (p >>> 24) seen.add(solid(p));
    }
  };
  for (const l of doc.layers) {
    if (l.reference) continue;
    const drawings = frame == null ? layerDrawings(l) : l.cels[frame] ? [l.cels[frame]] : [];
    for (const d of drawings) {
      visit(d.pixels);
      if (l.proposal && d.proposal) visit(d.proposal.pixels);
    }
  }
  const rank = (c) => {
    const i = palette.indexOf(c);
    return i >= 0 ? i : 1e6 + (c & 0xffffff);
  };
  return [...seen].sort((a, b) => rank(a) - rank(b));
}

function describe(palette, i) {
  if (i === TRANSPARENT) return 'Transparent\nPaints transparent (erases)';
  const ramp = rampName(palette, i);
  return `${colorName(palette, i)}\n${toHex(palette.colors[i])}${ramp ? ` · ramp: ${ramp}` : ''}`;
}

let ed;
let root;
let builtFor = null; // palette the grid was built for
let swatches = new Map(); // layout index -> element
let marks = { primary: null, secondary: null, used: [] };
let usedScope = 'frame';
let usedTimer = 0;
const el = {};

const indexOfColor = (c) => ((c >>> 24) === 0 ? TRANSPARENT : ed.palette?.indexOf(c) ?? -1);
const colorOf = (i) => (i === TRANSPARENT ? 0 : ed.palette.colors[i]);

// Very dark colors get a faint light edge, or they melt into the dark panel.
const DARK = 0.07;
export const isDarkColor = (c) => luminance(c) / 255 < DARK;

function swatch(i) {
  const pal = ed.palette;
  const s = h('div', { class: i === TRANSPARENT ? 'sw transparent' : 'sw', dataset: { i: String(i) }, title: describe(pal, i) });
  if (i !== TRANSPARENT) {
    s.style.background = toHex(pal.colors[i]);
    if (isDarkColor(pal.colors[i])) s.classList.add('dark');
  }
  swatches.set(i, s);
  return s;
}

function buildGrid() {
  const pal = ed.palette;
  builtFor = pal;
  swatches = new Map();
  el.grid.textContent = '';
  if (!pal) return;
  fillPaletteGrid(el.grid, pal, swatch);
  el.search.placeholder = searchPlaceholder(pal);
  marks = { primary: null, secondary: null, used: [] };
  applySearch();
}

function syncColors() {
  if (!ed.palette) return;
  if (builtFor !== ed.palette) buildGrid();
  const pal = ed.palette;
  for (const which of ['primary', 'secondary']) {
    const c = ed[which];
    const i = indexOfColor(c);
    const big = el[which];
    big.classList.toggle('transparent', i === TRANSPARENT);
    // Painting half-transparent: the swatch's lower corner is as the paint will be.
    const faint = `${toHex(c)}${ed.paintAlpha.toString(16).padStart(2, '0')}`;
    big.style.background = i === TRANSPARENT ? '' : ed.paintAlpha === 255 ? toHex(c) : `linear-gradient(135deg, ${toHex(c)} 50%, ${faint} 50%), var(--checker) 50% / 8px 8px`;
    const name = i === TRANSPARENT ? 'Transparent' : pal.nameOf(c);
    el[`${which}Name`].textContent = name;
    el[`${which}Name`].title = i >= 0 ? describe(pal, i) : name;
    big.title = `${which === 'primary' ? 'Primary color (left button)' : 'Secondary color (right button)'}: ${name}`;
    marks[which]?.classList.remove(`is-${which}`);
    marks[which] = swatches.get(i) ?? null;
    marks[which]?.classList.add(`is-${which}`);
  }
  el.opacity.sync();
  for (const s of el.used.querySelectorAll('.sw')) {
    const c = Number(s.dataset.c);
    s.classList.toggle('is-primary', c === ed.primary);
    s.classList.toggle('is-secondary', c === ed.secondary);
  }
  // The used strip scrolls: keep the primary color's row in view.
  const mark = el.used.querySelector('.sw.is-primary');
  if (mark) {
    const top = mark.offsetTop - el.used.offsetTop;
    if (top < el.used.scrollTop) el.used.scrollTop = top - 3;
    else if (top + mark.offsetHeight > el.used.scrollTop + el.used.clientHeight) el.used.scrollTop = top + mark.offsetHeight - el.used.clientHeight + 3;
  }
}

// The primary or secondary color one palette entry back (dir -1) or on (1), wrapping around
// (Palette.cycle), named in the status bar. Returns the new color.
export function cycleColor(editor, which, dir) {
  const pal = editor.palette;
  const from = editor[which];
  const color = pal.cycle(from, dir);
  editor.setColor(which, color);
  const near = (from >>> 24) && pal.indexOf(from) < 0 ? ' (nearest palette color)' : '';
  editor.status(`${which === 'primary' ? 'Primary' : 'Secondary'} color: ${pal.nameOf(color)}${near}`);
  return color;
}

// 'color.cycle' ({dir, secondary}): also scrolls the side panel to the color's swatch.
function cycle(dir, secondary) {
  if (!ed.palette) return;
  const which = secondary ? 'secondary' : 'primary';
  cycleColor(ed, which, dir < 0 ? -1 : 1);
  marks[which]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// ---------- hover info ----------
function showInfo(i) {
  const pal = ed.palette;
  el.info.textContent = '';
  el.info.title = '';
  if (i == null || !pal) {
    const q = el.search.value.trim();
    if (q) {
      const n = [...swatches.keys()].filter((k) => colorMatches(pal, k, q)).length;
      el.info.append(h('span', { class: 'muted' }, n ? `${plural(n, 'color')} match “${q}” · Enter picks the first` : `No color matches “${q}”`));
    } else {
      el.info.append(h('span', { class: 'muted' }, 'Left click: primary · Right click: secondary'));
    }
    return;
  }
  // The name comes first and is not cut short; the ramp only when the name does not say it.
  const name = colorName(pal, i);
  const ramp = i === TRANSPARENT ? null : rampName(pal, i);
  el.info.title = describe(pal, i);
  // (Element.append would write a null child out as the text "null".)
  el.info.append(...[
    h('span', { class: 'pp-info-name' }, name),
    i === TRANSPARENT ? null : h('span', { class: 'pp-info-hex' }, toHex(pal.colors[i])),
    ramp && !name.toLowerCase().startsWith(ramp.toLowerCase()) ? h('span', { class: 'pp-info-ramp' }, `ramp: ${ramp}`) : null,
  ].filter(Boolean));
}

// ---------- search ----------
function applySearch() {
  const q = el.search.value;
  const active = !!q.trim();
  el.grid.classList.toggle('searching', active);
  for (const [i, s] of swatches) s.classList.toggle('dim', active && !colorMatches(ed.palette, i, q));
  showInfo(null);
}

// ---------- used colors ----------
function scheduleUsed() {
  clearTimeout(usedTimer);
  usedTimer = setTimeout(renderUsed, 120);
}

function renderUsed() {
  if (!ed.doc || !ed.palette) return;
  const colors = usedColors(ed.doc, ed.palette, usedScope === 'frame' ? ed.frame : null);
  el.used.textContent = '';
  for (const c of colors.slice(0, USED_MAX)) {
    const i = ed.palette.indexOf(c);
    const s = h('div', { class: 'sw', dataset: { c: String(c), i: String(i) }, title: i >= 0 ? describe(ed.palette, i) : `${ed.palette.nameOf(c)}\nNot a palette color` });
    s.style.background = toHex(c);
    if (i < 0) s.classList.add('off');
    if (isDarkColor(c)) s.classList.add('dark');
    el.used.append(s);
  }
  if (colors.length > USED_MAX) el.used.append(h('span', { class: 'pp-more muted' }, `+${colors.length - USED_MAX}`));
  if (!colors.length) el.used.append(h('span', { class: 'pp-none muted' }, usedScope === 'frame' ? 'Nothing painted in this frame yet' : 'Nothing painted yet'));
  el.usedCount.textContent = colors.length ? String(colors.length) : '';
  syncUsedRows();
  syncColors();
}

// Two rows of used colors (scrolling), or all of them; the toggle shows only when they overflow.
function syncUsedRows() {
  const all = !!loadJSON(USED_ALL_KEY, false);
  el.used.classList.toggle('all', all);
  const more = all || el.used.scrollHeight > el.used.clientHeight + 1;
  el.usedMore.hidden = !more;
  el.usedMore.textContent = all ? 'Fewer' : 'Show all';
  el.usedMore.title = all ? 'Show two rows of used colors' : 'Show every used color (no scrolling)';
  el.usedMore.setAttribute('aria-expanded', String(all));
}

export function init(editor) {
  ed = editor;
  root = $('#palette-panel');
  root.classList.add('palette-panel');
  root.textContent = '';

  el.search = h('input', { type: 'search', class: 'pp-search', placeholder: searchPlaceholder(ed.palette), spellcheck: false, autocomplete: 'off', 'aria-label': 'Find a palette color by name' });
  el.primary = h('div', { class: 'pp-big pp-primary' });
  el.secondary = h('div', { class: 'pp-big pp-secondary' });
  el.opacity = opacitySlider(ed);
  el.primaryName = h('span', { class: 'pp-cname' });
  el.secondaryName = h('span', { class: 'pp-cname' });
  const swap = h('button', {
    type: 'button', class: 'icon-btn ghost pp-swap', title: shortcuts.tooltip('color.swap', 'Swap primary and secondary'), 'aria-label': 'Swap colors',
    html: ICONS.swap, onclick: () => ed.swapColors(),
  });
  const reset = h('button', {
    type: 'button', class: 'icon-btn ghost pp-reset', title: 'Reset: dark primary, transparent secondary, 100% opacity', 'aria-label': 'Reset colors',
    html: ICONS.reset,
    onclick: () => {
      ed.setColor('primary', ed.palette.defaultPrimary());
      ed.setColor('secondary', 0);
      ed.setPaintAlpha(255);
    },
  });
  el.grid = h('div', { class: 'pp-grid', 'aria-label': 'Palette colors' });
  el.info = h('div', { class: 'pp-info' });
  el.used = h('div', { class: 'pp-used-strip' });
  el.usedCount = h('span', { class: 'pp-used-count' });
  el.usedMore = h('button', {
    type: 'button', class: 'link pp-used-more', hidden: true,
    onclick: () => { saveJSON(USED_ALL_KEY, !loadJSON(USED_ALL_KEY, false)); syncUsedRows(); syncColors(); },
  });
  const scope = segmented([
    { value: 'frame', label: 'Frame', title: 'Colors in the current frame' },
    { value: 'sprite', label: 'Sprite', title: 'Colors anywhere in the sprite' },
  ], usedScope, (v) => {
    usedScope = v;
    scope.sync(v);
    renderUsed();
  }, { cls: 'pp-scope' });

  root.append(
    h('div', { class: 'pp-head' }, h('h2', {}, 'Palette'), el.search),
    h('div', { class: 'pp-colors' },
      h('div', { class: 'pp-pair' }, el.secondary, el.primary),
      h('div', { class: 'pp-names' },
        h('div', { class: 'pp-name-row' }, h('span', { class: 'pp-tag' }, 'Primary'), el.primaryName),
        h('div', { class: 'pp-name-row' }, h('span', { class: 'pp-tag' }, 'Secondary'), el.secondaryName),
        el.opacity.el),
      h('div', { class: 'pp-btns' }, swap, reset)),
    el.grid,
    el.info,
    h('div', { class: 'pp-used' },
      h('div', { class: 'pp-used-head' }, h('span', { class: 'pp-used-title caps' }, 'Used ', el.usedCount), el.usedMore, h('span', { class: 'pp-spacer' }), scope),
      el.used));

  // Left = primary, right = secondary, on the grid and the used strip.
  const pick = (e) => {
    const s = e.target.closest('.sw');
    if (!s || (e.button !== 0 && e.button !== 2)) return;
    e.preventDefault();
    ed.setColor(e.button === 2 ? 'secondary' : 'primary', s.dataset.c ? Number(s.dataset.c) : colorOf(Number(s.dataset.i)));
  };
  el.grid.addEventListener('pointerdown', pick);
  el.used.addEventListener('pointerdown', pick);
  root.addEventListener('contextmenu', (e) => { if (e.target.closest('.sw, .pp-big')) e.preventDefault(); });
  // Ctrl+wheel steps the colors as on the canvas and never zooms the page; a plain wheel scrolls.
  const wheel = new WheelSteps();
  root.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const kind = wheel.kind(e);
    const dir = kind === 'zoom' ? 0 : wheel.step(e, kind); // a pinch does nothing here
    if (dir) cycle(dir, kind === 'secondary');
  }, { passive: false });
  el.grid.addEventListener('pointerover', (e) => {
    const s = e.target.closest('.sw');
    if (s) showInfo(Number(s.dataset.i));
  });
  el.grid.addEventListener('pointerleave', () => showInfo(null));
  el.used.addEventListener('pointerover', (e) => {
    const s = e.target.closest('.sw');
    if (s && Number(s.dataset.i) >= 0) showInfo(Number(s.dataset.i));
  });
  el.used.addEventListener('pointerleave', () => showInfo(null));

  el.search.addEventListener('input', applySearch);
  el.search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = [...swatches.entries()].find(([i]) => colorMatches(ed.palette, i, el.search.value));
      if (first && el.search.value.trim()) {
        ed.setColor(e.shiftKey ? 'secondary' : 'primary', colorOf(first[0]));
        ed.status(`${e.shiftKey ? 'Secondary' : 'Primary'} color: ${colorName(ed.palette, first[0])}`);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      el.search.value = '';
      applySearch();
      el.search.blur();
    }
  });

  shortcuts.handle('color.cycle', (info) => cycle(info?.dir ?? 1, !!info?.secondary));
  ed.on('color', syncColors);
  ed.on('doc', scheduleUsed);
  ed.on('structure', scheduleUsed);
  ed.on('history', scheduleUsed);
  ed.on('frame', () => { if (usedScope === 'frame') scheduleUsed(); });
  syncColors();
  showInfo(null);
}
