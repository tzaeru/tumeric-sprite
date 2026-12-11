// Room overlay (the door button in the view controls, R), only in a project that says how its
// room scenes are made (project.rooms; elsewhere there is no button, key or server route for it):
// for a sprite a room scene uses, what that room holds, drawn over the canvas where the game
// puts it: the walkable area (navigation polygons), exits labelled with the room they lead to,
// entrances, NPCs, pickups, obstacles, the spawn, and a player stand-in (the player node's first
// frame) between the layers: right above the topmost layer that is not in front of characters,
// so the front layers cover it as in the game. The server reads the scenes (GET
// /api/room-overlay) by the node and property names in project.rooms.overlay; nothing here
// writes a scene or the sprite.
//
// The chip over the canvas names the room (a menu when several rooms use the sprite), holds the
// stand-in's handle (drag it, or arrow keys while it is focused: 1 px, Shift 10 px; the pointer
// on the canvas stays with the drawing tools), says how many shapes it could not draw, and turns
// the overlay off. On or off, the room and the stand-in's place are view state, remembered per
// file in localStorage, never saved in the sprite. The overlay reloads after a save and when the
// window gets focus back (a scene changed in Godot).
//
// editor.roomOverlay: {path, scene, data (the server's answer), x, y (the stand-in's position,
// the player node's, in canvas pixels), labels: [{kind, text}]} while it is on, else null.
// Emits 'room' when it changes.

import * as api from '../api.js';
import * as shortcuts from '../shortcuts.js';
import { base64ToBytes, inflate } from '../codec.js';
import { dragDelta, nudgeDelta } from '../reference.js';
import { ICONS } from '../icons.js';
import { clamp, loadJSON, plural, saveJSON } from '../util.js';
import { h } from './dom.js';

const STORE_KEY = 'tq-sprite.room-overlay';
const KEEP_FILES = 40;
const COLORS = {
  walkable: [120, 220, 150],
  obstacle: [235, 95, 85],
  exit: [240, 175, 70],
  npc: [205, 135, 245],
  pickup: [250, 225, 90],
  entrance: [110, 200, 240],
  spawn: [255, 255, 255],
};

let ed;
let state = null; // see the top of this file; plus pixels (the stand-in's), player
let seq = 0; // the newest load; older ones that finish late are ignored
let chip;
let els = {};

// ---------- remembered per file ----------

function stored(path) {
  const all = loadJSON(STORE_KEY, {});
  const e = all && typeof all === 'object' ? all[path] : null;
  return e && typeof e === 'object' ? e : null;
}

function remember(on = !!state) {
  const path = state?.path ?? ed.doc?.path;
  if (!path) return;
  const all = { ...loadJSON(STORE_KEY, {}) };
  const was = all[path] ?? {};
  delete all[path];
  all[path] = state ? { on, scene: state.scene, x: state.x, y: state.y } : { ...was, on };
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_FILES))) delete all[k];
  saveJSON(STORE_KEY, all);
}

// ---------- on and off ----------

// Loads the overlay for the open file; asked: the user turned it on (say why when it cannot be).
async function load(asked, scene = null) {
  const doc = ed.doc;
  const my = ++seq;
  if (!doc?.path?.endsWith('.tqsprite')) {
    if (asked) ed.status('Save the sprite first: the room overlay shows the room scenes that use its game files', 'warn');
    return;
  }
  let data;
  try {
    data = await api.roomOverlay(doc.path, scene ?? stored(doc.path)?.scene ?? null);
  } catch (e) {
    if (asked && my === seq) ed.status(`Could not read the room scenes: ${e.message}`, 'error');
    return;
  }
  if (my !== seq || ed.doc !== doc) return;
  if (!data.rooms.length) {
    hide();
    if (asked) {
      ed.status(data.error
        ? `The room overlay has nothing to show: ${data.error}`
        : 'The room overlay has nothing to show: no room scene uses this sprite’s game files yet', 'warn');
    }
    return;
  }
  const pixels = data.player ? new Uint32Array((await inflate(base64ToBytes(data.player.rgba))).buffer) : null;
  if (my !== seq || ed.doc !== doc) return;
  show(doc, data, pixels);
  if (asked) {
    const n = data.rooms.length;
    ed.status(`Room overlay from ${data.scene}${n > 1 ? ` (${n} rooms use this sprite; pick one in the bar)` : ''} · only a guide, never saved`);
  }
}

function show(doc, data, pixels) {
  const e = stored(doc.path);
  const keep = state?.doc === doc && state.scene === data.scene ? state : e?.scene === data.scene ? e : null;
  const at = Number.isFinite(keep?.x) && Number.isFinite(keep?.y) ? keep : data.spawn ?? { x: doc.width / 2, y: doc.height / 2 };
  state = {
    doc, path: doc.path, scene: data.scene, data, pixels, player: data.player,
    x: Math.round(at.x), y: Math.round(at.y), labels: labels(data),
  };
  ed.roomOverlay = state;
  ed.view.setDecor(draw);
  placeStandIn();
  renderChip();
  remember(true);
  ed.emit('room', state);
}

function hide() {
  seq++;
  const had = !!state;
  state = null;
  ed.roomOverlay = null;
  ed.view.setStandIn(null);
  ed.view.setDecor(null);
  if (chip) chip.hidden = true;
  if (had) ed.emit('room', null);
}

function toggle() {
  if (!ed.doc) return;
  if (state) {
    remember(false);
    hide();
    ed.status('Room overlay off');
    return;
  }
  load(true);
}

// ---------- the stand-in ----------

function placeStandIn() {
  const p = state?.player;
  if (!p || !state.pixels) {
    ed.view.setStandIn(null);
    return;
  }
  ed.view.setStandIn({
    pixels: state.pixels, w: p.w, h: p.h,
    x: Math.round(state.x + p.anchor[0]), y: Math.round(state.y + p.anchor[1]),
  });
}

function moveTo(x, y, save = true) {
  if (!state) return;
  const nx = clamp(Math.round(x), 0, ed.doc.width - 1);
  const ny = clamp(Math.round(y), 0, ed.doc.height - 1);
  if (nx !== state.x || ny !== state.y) {
    state.x = nx;
    state.y = ny;
    placeStandIn();
    syncChip();
    ed.emit('room', state);
  }
  if (save) remember(true);
}

// ---------- drawing ----------

const rgba = ([r, g, b], a) => `rgba(${r}, ${g}, ${b}, ${a})`;

// An entrance is a node named <the project's prefix><the room it comes from>: "from <room>".
function entranceText(label) {
  const prefix = ed.project.rooms?.overlay?.entrance?.name_prefix;
  return prefix && label.startsWith(prefix) ? `from ${label.slice(prefix.length)}` : label;
}

function labels(d) {
  return [
    ...d.exits.map((o) => ({ kind: 'exit', text: `→ ${o.label}` })),
    ...d.entrances.map((o) => ({ kind: 'entrance', text: entranceText(o.label) })),
    ...d.npcs.map((o) => ({ kind: 'npc', text: o.label })),
    ...d.pickups.map((o) => ({ kind: 'pickup', text: o.label })),
    ...(d.spawn ? [{ kind: 'spawn', text: 'spawn' }] : []),
  ];
}

// Draws the room over the art: view coordinates are device pixels, (v.ox, v.oy) the canvas's
// top-left and v.scale device pixels per art pixel.
function draw(ctx, v) {
  const d = state?.data;
  if (!d) return;
  const s = v.scale;
  const X = (x) => v.ox + x * s;
  const Y = (y) => v.oy + y * s;
  const lw = Math.max(1, Math.round(1.5 * v.dpr));
  ctx.lineJoin = 'round';

  // A path filled faintly and outlined in color over a dark halo, so it shows on any art.
  const paint = (color, fill = true, rule = 'nonzero') => {
    if (fill) {
      ctx.fillStyle = rgba(color, 0.18);
      ctx.fill(rule);
    }
    ctx.lineWidth = lw + 2 * Math.max(1, Math.round(v.dpr));
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
    ctx.stroke();
    ctx.lineWidth = lw;
    ctx.strokeStyle = rgba(color, 0.95);
    ctx.stroke();
  };
  const poly = (pts) => {
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y))));
    ctx.closePath();
  };
  // Shapes, and the top-left of their bounds (device px) for a label.
  const shapes = (list, color) => {
    let top = null;
    for (const sh of list) {
      ctx.beginPath();
      let bx;
      let by;
      if (sh.kind === 'polygon') {
        poly(sh.points);
        bx = Math.min(...sh.points.map((p) => p[0]));
        by = Math.min(...sh.points.map((p) => p[1]));
      } else if (sh.kind === 'circle') {
        ctx.arc(X(sh.x), Y(sh.y), sh.r * s, 0, Math.PI * 2);
        bx = sh.x - sh.r;
        by = sh.y - sh.r;
      } else {
        ctx.rect(X(sh.x), Y(sh.y), sh.w * s, sh.h * s);
        bx = sh.x;
        by = sh.y;
      }
      paint(color, !sh.segments);
      if (!top || by < top[1]) top = [bx, by];
    }
    return top && [X(top[0]), Y(top[1])];
  };
  const marker = (x, y, color) => {
    const r = 4 * v.dpr;
    ctx.beginPath();
    ctx.moveTo(X(x), Y(y) - r);
    ctx.lineTo(X(x) + r, Y(y));
    ctx.lineTo(X(x), Y(y) + r);
    ctx.lineTo(X(x) - r, Y(y));
    ctx.closePath();
    paint(color);
    return [X(x) + r + 2 * v.dpr, Y(y) - r];
  };
  const font = Math.round(11 * v.dpr);
  const label = (text, at, color) => {
    if (!at) return;
    ctx.font = `600 ${font}px system-ui, sans-serif`;
    const w = ctx.measureText(text).width + 8 * v.dpr;
    const hgt = font + 6 * v.dpr;
    const x = clamp(at[0] + 2 * v.dpr, 0, Math.max(0, v.canvas.width - w));
    const y = clamp(at[1] + 2 * v.dpr, 0, Math.max(0, v.canvas.height - hgt));
    ctx.fillStyle = 'rgba(20, 19, 24, 0.82)';
    ctx.fillRect(x, y, w, hgt);
    ctx.fillStyle = rgba(color, 1);
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + 4 * v.dpr, y + hgt / 2);
  };

  if (d.walkable.length) {
    ctx.beginPath();
    for (const p of d.walkable) poly(p);
    paint(COLORS.walkable, true, 'evenodd');
  }
  for (const o of d.obstacles) shapes(o.shapes, COLORS.obstacle);
  const named = [];
  for (const [list, kind] of [[d.exits, 'exit'], [d.npcs, 'npc'], [d.pickups, 'pickup']]) {
    for (const o of list) named.push([kind === 'exit' ? `→ ${o.label}` : o.label, shapes(o.shapes, COLORS[kind]), COLORS[kind]]);
  }
  for (const e of d.entrances) named.push([entranceText(e.label), marker(e.x, e.y, COLORS.entrance), COLORS.entrance]);
  if (d.spawn) named.push(['spawn', marker(d.spawn.x, d.spawn.y, COLORS.spawn), COLORS.spawn]);
  if (state.player) {
    // The stand-in's feet: where the game measures walking from.
    const fx = X(state.x + state.player.feet[0]);
    const fy = Y(state.y + state.player.feet[1]);
    const r = 5 * v.dpr;
    ctx.beginPath();
    ctx.moveTo(fx - r, fy);
    ctx.lineTo(fx + r, fy);
    ctx.moveTo(fx, fy - r);
    ctx.lineTo(fx, fy + r);
    paint(COLORS.spawn, false);
  }
  for (const [text, at, color] of named) label(text, at, color);
}

// ---------- the chip ----------

function buildChip() {
  const name = h('span', { class: 'room-name' });
  const pick = h('select', { class: 'room-pick', 'aria-label': 'Room scene', title: 'Several room scenes use this sprite: which one to show' });
  pick.addEventListener('change', () => {
    load(true, pick.value);
    pick.blur();
  });
  const pos = h('span', { class: 'room-pos' });
  const grip = h('div', {
    class: 'room-grip', tabindex: '0', 'aria-label': 'Move the stand-in player',
    title: 'Drag to move the stand-in player (only a guide, never saved)\nArrow keys nudge it 1 px (Shift: 10 px) while this is focused',
    html: ICONS.move,
  }, h('span', {}, 'Stand-in'), pos);
  const skipped = h('span', { class: 'room-skipped' });
  const close = h('button', {
    type: 'button', class: 'icon-btn ghost room-close', html: ICONS.close,
    title: shortcuts.tooltip('view.room', 'Turn the room overlay off'), 'aria-label': 'Turn the room overlay off',
    onclick: () => toggle(),
  });
  chip = h('div', { class: 'room-chip', role: 'toolbar', 'aria-label': 'Room overlay', hidden: true },
    h('span', { class: 'room-icon', html: ICONS.room, 'aria-hidden': 'true' }),
    h('span', { class: 'room-label caps', title: 'The room scene that uses this sprite, drawn over it: never saved' }, 'Room'),
    name, pick, grip, skipped, close);
  els = { name, pick, pos, grip, skipped };
  ed.view.container.append(chip);

  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    if (!state || e.button !== 0) return;
    e.preventDefault();
    grip.focus({ preventScroll: true });
    grip.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, cx: e.clientX, cy: e.clientY, x: state.x, y: state.y };
    chip.classList.add('dragging');
  });
  grip.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const [dx, dy] = dragDelta(e.clientX - drag.cx, e.clientY - drag.cy, ed.view.scale, ed.view.dpr);
    moveTo(drag.x + dx, drag.y + dy, false);
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    chip.classList.remove('dragging');
    remember(true);
  };
  grip.addEventListener('pointerup', endDrag);
  grip.addEventListener('pointercancel', endDrag);
  grip.addEventListener('keydown', (e) => {
    const d = nudgeDelta(e.key, e.shiftKey);
    if (d && !e.ctrlKey && !e.altKey && !e.metaKey && state) {
      e.preventDefault();
      e.stopPropagation(); // not the frame / layer / selection keys
      moveTo(state.x + d[0], state.y + d[1]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      grip.blur();
    }
  });
  // The handle keeps the arrow keys only until the user works elsewhere.
  window.addEventListener('pointerdown', (e) => {
    if (document.activeElement === grip && !chip.contains(e.target)) grip.blur();
  }, true);
}

function renderChip() {
  const d = state.data;
  const many = d.rooms.length > 1;
  els.name.hidden = many;
  els.name.textContent = d.rooms.find((r) => r.path === d.scene)?.name ?? d.scene;
  els.name.title = d.scene;
  els.pick.hidden = !many;
  els.pick.textContent = '';
  for (const r of d.rooms) els.pick.append(h('option', { value: r.path }, r.name));
  els.pick.value = d.scene;
  els.grip.hidden = !state.player;
  const n = d.skipped.length;
  els.skipped.hidden = !n;
  els.skipped.textContent = `${plural(n, 'shape')} not shown`;
  els.skipped.title = d.skipped.map((k) => `${k.node}: ${k.reason}`).join('\n');
  chip.hidden = false;
  syncChip();
}

function syncChip() {
  if (!state) return;
  els.pos.textContent = `${state.x}, ${state.y}`;
}

// ---------- init ----------

export function init(editor) {
  ed = editor;
  ed.roomOverlay = null;
  if (!ed.project.rooms) return; // no rooms: no overlay, and nothing handles view.room
  buildChip();
  shortcuts.handle('view.room', () => {
    toggle();
    return true;
  });
  ed.on('doc', (doc) => {
    hide();
    if (doc?.path && stored(doc.path)?.on) load(false);
  });
  ed.on('saved', () => { if (state) load(false, state.scene); });
  window.addEventListener('focus', () => { if (state) load(false, state.scene); });
  ed.on('structure', () => { if (state) moveTo(state.x, state.y, false); }); // the canvas may have shrunk
}
