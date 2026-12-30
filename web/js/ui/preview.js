// Preview panel (#preview-panel): plays one animation (a tag, or all frames) continuously,
// independent of the canvas and its playback. It follows the animation picked in the timeline
// (a click on its bar, a new one, or the one Enter plays: the editor's 'animation' event); the
// dropdown picks one too. Shows the visible layers that are in the game (no guides), with the
// proposals that are in the game and shown in the view (proposal.js previewProposals). Frames are
// composited once into cached 1:1 buffers; 'pixels' events recomposite only the dirty rect of the
// frames that show the edited drawing, so the preview follows painting live. Scale: fit (the
// default; shrinks room-sized sprites) or 1x-4x, remembered per sprite. In a project whose game
// reads strips there is a fourth background, "In the game": dark, with the glow as light (glow.js),
// at the speed the game plays the strip (project.strips), whatever durations the frames have. The picture takes the
// height the side column has left under the palette. Click the picture to pause.

import * as F from '../frames.js';
import { compositeFrame, celShows } from '../doc.js';
import { recolorRect, shownLut } from '../variants.js';
import { applyMood, shownMood } from '../moods.js';
import { previewProposals } from '../proposal.js';
import { unionRect } from '../pixels.js';
import { toHex, luminance } from '../palette.js';
import { lightUp } from '../glow.js';
import { exportNameFor } from '../docio.js';
import { makeBuffer, checkerPattern, makeRoom } from '../canvas.js';
import { clamp, loadJSON, saveJSON, plural } from '../util.js';
import { $, h, segmented } from './dom.js';

const STORE_KEY = 'tq-sprite.preview';
const MAX_H = 360;
const MIN_H = 40;
const SCALES_KEPT = 40; // sprites whose preview scale is remembered
const SCALES = ['fit', 1, 2, 3, 4];
const GAME = { value: 'game', label: 'In the game', title: 'As the game shows it: in the dark, with the Glow layers shining, at the game’s speed' };
const BACKGROUNDS = [
  { value: 'checker', label: 'Checkerboard', title: 'Transparent areas as a checkerboard' },
  { value: 'dark', label: 'Dark', title: 'The palette\'s darkest color' },
  { value: 'light', label: 'Light', title: 'The palette\'s lightest color' },
];

let ed;
let root;
let fill;
let stage;
let canvas;
let ctx;
let select;
let caption;
let scaleSeg;
let bgSeg;
const settings = { scale: 'fit', bg: 'checker', scales: {} }; // scales: sprite path -> scale (not fit)
let choice = { name: null, index: -1 }; // selected tag (name: '' = all frames, null = automatic)
const cache = new Map(); // frame -> {canvas, ctx, image, data, dirty: rect | null, halo: the same of the glow | null}
let player = null;
let raf = 0;
let last = 0;
let paused = false;
let needsDraw = true;
let shownFrame = -1;
let bgCache = { palette: null, dark: '#08060e', light: '#f4efe6' };
let checkerCache = null;

const backgroundChoices = () => (ed.project.strips ? [...BACKGROUNDS, GAME] : BACKGROUNDS);
const inGame = () => settings.bg === GAME.value;

function load() {
  const s = loadJSON(STORE_KEY);
  if (ed.project.strips) settings.bg = GAME.value; // what a game in the dark is drawn for
  if (backgroundChoices().some((b) => b.value === s?.bg)) settings.bg = s.bg;
  if (s?.scales && typeof s.scales === 'object') {
    for (const [path, v] of Object.entries(s.scales)) if (SCALES.includes(v) && v !== 'fit') settings.scales[path] = v;
  }
}

const save = () => saveJSON(STORE_KEY, { bg: settings.bg, scales: settings.scales });

// A room at 2x would not fit the panel: each sprite starts at Fit unless it was set otherwise.
function scaleOfDoc(doc) {
  return (doc?.path && settings.scales[doc.path]) || 'fit';
}

function setScale(v) {
  settings.scale = v;
  const path = ed.doc?.path;
  if (path) {
    delete settings.scales[path];
    if (v !== 'fit') settings.scales[path] = v;
    const keys = Object.keys(settings.scales);
    for (const k of keys.slice(0, Math.max(0, keys.length - SCALES_KEPT))) delete settings.scales[k];
    save();
  }
  scaleSeg.sync(v);
  needsDraw = true;
}

// ---------- frames ----------

const filter = (l) => l.visible && !F.isGuide(l);
const shines = (l) => l.visible && l.glow && l.exported;

function frameBuffer(f) {
  const doc = ed.doc;
  let b = cache.get(f);
  if (!b) {
    makeRoom(cache, doc.width, doc.height);
    b = { ...makeBuffer(doc.width, doc.height), dirty: { x: 0, y: 0, w: doc.width, h: doc.height }, halo: null };
    cache.set(f, b);
  }
  if (b.dirty) {
    const r = b.dirty;
    b.dirty = null;
    compositeFrame(doc, f, { out: b.data, rect: r, filter, proposals: previewProposals(ed) });
    const lut = shownLut(ed); // the color variant the canvas shows
    if (lut) recolorRect(b.data, doc.width, r, lut);
    const mood = shownMood(ed, f); // and the mood, lit where the Light layer is
    if (mood) applyMood(b.data, doc.width, r, mood.lut, mood.light, mood.progress);
    if (inGame()) glowUp(b, f, r, lut);
    b.ctx.putImageData(b.image, 0, 0, r.x, r.y, r.w, r.h);
  }
  return b;
}

// Makes rect of a frame's picture what the game shows, with the glow alone in b.halo.
function glowUp(b, f, r, lut) {
  const doc = ed.doc;
  const glow = compositeFrame(doc, f, { rect: r, filter: shines, mode: 'export' });
  if (lut) recolorRect(glow, doc.width, r, lut);
  if (!b.halo && doc.layers.some(shines)) b.halo = makeBuffer(doc.width, doc.height);
  lightUp(b.data, glow, b.halo?.data ?? null, doc.width, r);
  b.halo?.ctx.putImageData(b.halo.image, 0, 0, r.x, r.y, r.w, r.h);
}

function onPixels({ drawing, rect }) {
  const doc = ed.doc;
  if (!doc) return;
  for (const [f, b] of cache) {
    if (doc.layers.some((l) => celShows(l, f, drawing) && (filter(l) || (l.light && ed.mood) || (inGame() && shines(l))))) {
      b.dirty = unionRect(b.dirty, rect);
      if (f === shownFrame) needsDraw = true;
    }
  }
}

function invalidateAll() {
  const doc = ed.doc;
  for (const b of cache.values()) {
    if (b.canvas.width !== doc.width || b.canvas.height !== doc.height) {
      cache.clear();
      break;
    }
    b.dirty = { x: 0, y: 0, w: doc.width, h: doc.height };
  }
  needsDraw = true;
}

// ---------- animation choice ----------

function currentTag() {
  const doc = ed.doc;
  if (!doc || choice.name === '') return null;
  if (choice.name == null) return doc.tags[0] ?? null;
  return doc.tags.find((t) => t.name === choice.name) ?? doc.tags[choice.index] ?? null;
}

// Frames a second the game plays this sprite's strip at, while the preview is as in the game (else null).
function gameSpeed() {
  if (!inGame() || ed.doc.exportSettings.mode !== 'strip') return null;
  const { fps, speeds } = ed.project.strips;
  return speeds[ed.doc.exportSettings.name || exportNameFor(ed.doc.path)] ?? fps;
}

function playerFor(doc, tag, start) {
  const p = F.Player.for(doc, tag, start);
  const fps = gameSpeed();
  if (fps) p.durations = p.durations.map(() => 1000 / fps);
  return p;
}

function rebuildPlayer(keepPosition = true) {
  const doc = ed.doc;
  if (!doc) return;
  const tag = currentTag();
  if (tag) choice = { name: choice.name == null ? null : tag.name, index: doc.tags.indexOf(tag) };
  const start = keepPosition && player ? player.frame : null;
  const p = playerFor(doc, tag, start);
  if (keepPosition && player) p.acc = player.acc;
  player = p;
  needsDraw = true;
  renderSelect();
  renderCaption();
}

// The timeline picked an animation (name), or all frames (null): play it from its start.
function showAnimation(name) {
  const doc = ed.doc;
  if (!doc) return;
  const i = name == null ? -1 : doc.tags.findIndex((t) => t.name === name);
  if (name != null && i < 0) return;
  const same = i < 0 ? choice.name === '' : currentTag() === doc.tags[i];
  choice = i < 0 ? { name: '', index: -1 } : { name, index: i };
  if (same && !paused) return; // already showing it: no restart
  paused = false;
  rebuildPlayer(false);
}

function renderSelect() {
  const doc = ed.doc;
  const tag = currentTag();
  select.textContent = '';
  select.append(h('option', { value: '' }, 'All frames'));
  doc.tags.forEach((t, i) => select.append(h('option', { value: String(i) }, t.name)));
  select.value = tag ? String(doc.tags.indexOf(tag)) : '';
}

function renderCaption() {
  const doc = ed.doc;
  if (!doc || !player) return;
  const tag = currentTag();
  const n = player.frames.length;
  const fps = gameSpeed();
  const time = fps ? `${+fps.toFixed(1)} fps in the game` : `${F.sequenceDuration(doc, player.frames)} ms`;
  const mode = player.loop ? 'loops' : 'plays once';
  caption.textContent = `${tag ? tag.name : 'All frames'} · ${plural(n, 'frame')} · ${time} · ${paused ? 'paused' : mode}`;
  caption.title = `${doc.width}×${doc.height}. Shows the visible layers that are in the game (not guide layers), and their proposals that are in the game. Click the picture to ${paused ? 'resume' : 'pause'}.`;
}

// ---------- drawing ----------

function backgrounds() {
  const pal = ed.palette;
  if (pal && bgCache.palette !== pal && pal.colors.length) {
    let dark = pal.colors[0];
    let light = pal.colors[0];
    for (const c of pal.colors) {
      if (luminance(c) < luminance(dark)) dark = c;
      if (luminance(c) > luminance(light)) light = c;
    }
    bgCache = { palette: pal, dark: toHex(dark), light: toHex(light) };
    root.style.setProperty('--pv-dark', bgCache.dark);
    root.style.setProperty('--pv-light', bgCache.light);
  }
  return bgCache;
}

function checker(dpr) {
  if (checkerCache?.dpr !== dpr) checkerCache = { dpr, pattern: checkerPattern(ctx, Math.max(3, Math.round(6 * dpr))) };
  return checkerCache.pattern;
}

// Art pixels -> CSS px. Fit: integer when the sprite fits, fractional when it must shrink.
function scaleFor(availW, availH) {
  const doc = ed.doc;
  if (settings.scale !== 'fit') return settings.scale;
  const s = Math.min(availW / doc.width, availH / doc.height);
  return s >= 1 ? Math.floor(s) : s;
}

// The picture's height may use what is left of the panel (stage border and caption aside).
function availableHeight() {
  const free = fill.clientHeight - 2 - caption.offsetHeight - 6;
  return clamp(free, MIN_H, MAX_H);
}

function layout() {
  const doc = ed.doc;
  if (!doc) return null;
  const availW = Math.max(40, stage.clientWidth);
  const availH = availableHeight();
  const s = scaleFor(availW, availH);
  const cssH = clamp(Math.round(doc.height * s), MIN_H, availH);
  const dpr = window.devicePixelRatio || 1;
  const bw = Math.round(availW * dpr);
  const bh = Math.round(cssH * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
    canvas.style.height = `${cssH}px`;
  }
  return { s, dpr };
}

function draw() {
  const doc = ed.doc;
  if (!doc || !player) return;
  const lay = layout();
  if (!lay) return;
  const { s, dpr } = lay;
  const f = player.frame;
  shownFrame = f;
  canvas.dataset.frame = String(f); // the frame on show, for tests and the curious
  const buf = frameBuffer(f);
  const W = canvas.width;
  const H = canvas.height;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const bg = settings.bg;
  ctx.fillStyle = bg === 'checker' ? checker(dpr) : backgrounds()[inGame() ? 'dark' : bg];
  ctx.fillRect(0, 0, W, H);
  const dw = Math.round(doc.width * s * dpr);
  const dh = Math.round(doc.height * s * dpr);
  ctx.imageSmoothingEnabled = s < 1;
  const x = Math.round((W - dw) / 2);
  const y = Math.round((H - dh) / 2);
  ctx.drawImage(buf.canvas, x, y, dw, dh);
  if (inGame() && buf.halo && 'filter' in ctx) { // light spills over: the glow again, blurred, added
    ctx.globalCompositeOperation = 'lighter';
    for (const [px, strength] of [[0.8, 0.5], [2.5, 0.9]]) {
      ctx.filter = `blur(${px * s * dpr}px)`;
      ctx.globalAlpha = strength;
      ctx.drawImage(buf.halo.canvas, x, y, dw, dh);
    }
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }
  needsDraw = false;
}

function tick(now) {
  raf = requestAnimationFrame(tick);
  const dt = clamp(now - last, 0, 1000);
  last = now;
  if (!ed.doc || !player) return;
  if (!paused) {
    const before = player.frame;
    player.advance(dt);
    if (player.done) {
      // A non-looping animation rests on its last frame for a moment, then starts over.
      player.restAcc = (player.restAcc ?? 0) + dt;
      if (player.restAcc > 900) player = playerFor(ed.doc, currentTag(), null);
    }
    if (player.frame !== before) needsDraw = true;
  }
  if (needsDraw) draw();
}

// ---------- controls ----------

function setBackground(v) {
  const before = inGame();
  settings.bg = v;
  save();
  bgSeg.sync(v);
  needsDraw = true;
  if (before === inGame() || !ed.doc) return;
  invalidateAll(); // the frames are lit, or no longer
  rebuildPlayer(true);
}

export function init(editor) {
  ed = editor;
  load();
  root = $('#preview-panel');
  root.textContent = '';
  root.classList.add('pv-root');
  select = h('select', { class: 'pv-anim', title: 'Animation to preview (also follows the animation you click or play in the timeline)', 'aria-label': 'Animation to preview' });
  select.addEventListener('change', () => {
    const i = select.value === '' ? -1 : Number(select.value);
    choice = i < 0 ? { name: '', index: -1 } : { name: ed.doc.tags[i].name, index: i };
    paused = false;
    rebuildPlayer(false);
    select.blur();
  });
  scaleSeg = segmented(
    SCALES.map((s) => ({ value: s, label: s === 'fit' ? 'Fit' : `${s}×`, title: s === 'fit' ? 'Fit the panel (shrinks big sprites)' : `${s}× pixels (this sprite)` })),
    settings.scale, setScale, { cls: 'pv-scale' });
  bgSeg = segmented(
    backgroundChoices().map((b) => ({ ...b, html: `<span class="pv-bg-sw ${b.value}"></span>` })),
    settings.bg, setBackground, { cls: 'pv-bg' });
  canvas = h('canvas', { class: 'pv-canvas', title: 'Click to pause / resume' });
  ctx = canvas.getContext('2d');
  stage = h('div', { class: 'pv-stage' }, canvas);
  stage.addEventListener('click', () => {
    paused = !paused;
    renderCaption();
  });
  caption = h('div', { class: 'pv-caption' });
  fill = h('div', { class: 'pv-fill' }, stage, caption);
  root.append(
    h('div', { class: 'pv-head' }, h('h2', {}, 'Preview'), bgSeg),
    h('div', { class: 'pv-controls' }, select, scaleSeg),
    fill,
  );

  const observer = new ResizeObserver(() => { needsDraw = true; });
  observer.observe(stage);
  observer.observe(fill);
  // A focused dropdown would keep the keyboard after a press on the canvas (which keeps focus).
  window.addEventListener('pointerdown', (e) => {
    if (document.activeElement === select && e.target !== select) select.blur();
  }, true);
  ed.on('doc', (doc) => {
    cache.clear();
    choice = { name: null, index: -1 };
    paused = false;
    player = null;
    settings.scale = scaleOfDoc(doc);
    scaleSeg.sync(settings.scale);
    rebuildPlayer(false);
  });
  // A sprite saved for the first time keeps the scale chosen while it was untitled.
  ed.on('saved', () => { if (settings.scale !== 'fit' && ed.doc?.path && !settings.scales[ed.doc.path]) setScale(settings.scale); });
  ed.on('structure', () => {
    invalidateAll();
    rebuildPlayer(true);
  });
  ed.on('pixels', onPixels);
  ed.on('proposals', invalidateAll);
  ed.on('variant', invalidateAll);
  ed.on('mood', invalidateAll);
  ed.on('animation', showAnimation);
  ed.on('color', () => { backgrounds(); if (settings.bg !== 'checker') needsDraw = true; });
  if (ed.doc) rebuildPlayer(false);
  last = performance.now();
  raf = requestAnimationFrame(tick);
}
