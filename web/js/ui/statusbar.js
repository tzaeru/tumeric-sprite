// Status bar: cursor position, the color under it (current layer, or its proposal) with its opacity
// when it is half-transparent, and the special values of that pixel, the
// current layer and drawing ("Drawing B · shown in frames 2-4", locked / hidden flags, and a
// "proposal" flag while painting on a proposal), selection size, transient messages
// (editor.status(text, kind); click to dismiss), canvas size and zoom.

import { describeCel } from '../doc.js';
import { isGuide } from '../frames.js';
import { proposalVisible } from '../proposal.js';
import { toHex } from '../palette.js';
import { ICONS } from '../icons.js';
import { plural } from '../util.js';
import { text } from '../specials.js';
import { shownSpecials } from './specials.js';
import { $, h } from './dom.js';

const MSG_TIME = { info: 4500, warn: 8000, error: 15000 };

let ed;
let msgTimer = 0;

export function init(editor) {
  ed = editor;
  const root = $('#statusbar');
  const pos = h('span', { class: 'sb-item sb-pos', title: 'Pointer position in pixels (x, y)' });
  const swatch = h('span', { class: 'sb-swatch' });
  const colorName = h('span', { class: 'sb-color-name' });
  const colorHex = h('span', { class: 'sb-color-hex' });
  const color = h('span', { class: 'sb-item sb-color', title: 'Color under the pointer on the current layer (or its proposal, on the proposal side)' }, swatch, colorName, colorHex);
  const special = h('span', { class: 'sb-item sb-special', hidden: true });
  const cel = h('span', { class: 'sb-item sb-cel' });
  const flags = h('span', { class: 'sb-flags' });
  const sel = h('span', { class: 'sb-item sb-sel', title: 'Selection size' });
  const msgIcon = h('span', { class: 'sb-msg-icon' });
  const msgText = h('span', { class: 'sb-msg-text' });
  const msg = h('span', { class: 'sb-msg', role: 'status', 'aria-live': 'polite', title: 'Click to dismiss' }, msgIcon, msgText);
  const size = h('span', { class: 'sb-item sb-size', title: 'Canvas size · frames' });
  const zoom = h('span', { class: 'sb-item sb-zoom', title: 'Zoom · wheel zooms at the pointer · hold Space and drag (or drag with the middle button) to pan · Ctrl+wheel steps the primary color through the palette (Ctrl+Shift: the secondary)' });
  root.append(pos, color, special, h('span', { class: 'sb-item sb-cel-wrap' }, cel, flags), sel, msg, size, zoom);

  let lastCursor = null;
  const showCursor = (c) => {
    lastCursor = c;
    if (!c?.inside || !ed.doc?.contains(c.x, c.y)) {
      pos.textContent = '';
      color.hidden = true;
      special.hidden = true;
      return;
    }
    pos.textContent = `${c.x}, ${c.y}`;
    const p = ed.currentDrawing()?.pixels[c.y * ed.doc.width + c.x] ?? 0;
    const opaque = !!(p >>> 24);
    color.hidden = false;
    const here = shownSpecials(ed).filter((s) => s.x === c.x && s.y === c.y);
    special.hidden = !here.length;
    special.textContent = here.map((s) => text(s.key, s.value)).join(' · ');
    special.title = here.map((s) => `Special value on "${s.layer.name}": ${text(s.key, s.value)}`).join('\n');
    swatch.style.background = opaque ? toHex(p) : '';
    swatch.classList.toggle('transparent', !opaque);
    colorName.textContent = ed.palette.nameOf(p);
    colorHex.textContent = ed.palette.indexOf(p) >= 0 ? toHex(p) : '';
  };

  const showCel = () => {
    const layer = ed.currentLayer();
    flags.textContent = '';
    if (!layer) { cel.textContent = ''; return; }
    const proposal = ed.side === 'proposal';
    cel.textContent = `${layer.name} · ${describeCel(layer, ed.frame, ed.side)}`;
    if (proposal) {
      const game = layer.proposal?.inGame ? 'in the game (flattened over the drawing in the export)' : 'not in the game';
      flags.append(h('span', { class: 'sb-flag proposal', title: `Painting on the proposal of "${layer.name}": machine-made pixels, kept apart from the hand-drawn ones; ${game}. Click the layer's own row to paint the drawing.` }, 'painting on proposal'));
      if (!proposalVisible(ed, layer)) flags.append(h('span', { class: 'sb-flag warn', title: 'This proposal is hidden' }, 'proposal hidden'));
    }
    if (layer.locked) flags.append(h('span', { class: 'sb-flag warn', title: 'This layer is locked: unlock it in the timeline to paint' }, 'locked'));
    if (!layer.visible) flags.append(h('span', { class: 'sb-flag warn', title: 'This layer is hidden' }, 'hidden'));
    if (layer.glow && layer.exported) {
      flags.append(h('span', { class: 'sb-flag', title: 'Glow layer: what is drawn on it shines by itself in the game' }, 'glow'));
    } else if (isGuide(layer)) {
      flags.append(h('span', { class: 'sb-flag', title: 'Guide layer: shown faded, any colors allowed, never in the game' }, 'guide'));
    }
  };

  const showSel = () => {
    const s = ed.selection;
    const r = s?.floating ?? s?.bounds ?? null;
    sel.textContent = r ? `${s?.floating ? 'Floating' : 'Selection'} ${r.w}×${r.h}` : '';
    sel.hidden = !r;
  };

  const showDoc = () => {
    if (!ed.doc) return;
    size.textContent = `${ed.doc.width}×${ed.doc.height} · ${plural(ed.doc.frames.length, 'frame')}`;
    showCel();
  };

  const clearMsg = () => {
    msg.className = 'sb-msg';
    msgText.textContent = '';
    msgIcon.innerHTML = '';
  };
  msg.addEventListener('click', clearMsg);

  ed.on('cursor', showCursor);
  ed.on('doc', showDoc);
  ed.on('structure', showDoc);
  const showPlace = () => { showCel(); showCursor(lastCursor); };
  ed.on('frame', showPlace);
  ed.on('layer', showPlace);
  ed.on('history', showPlace);
  ed.on('specials', showPlace);
  ed.on('proposals', showPlace);
  ed.on('selection', showSel);
  ed.on('view', () => { zoom.textContent = `${ed.view.zoom}×`; });
  ed.on('status', ({ text, kind }) => {
    msgText.textContent = text;
    msgIcon.innerHTML = kind === 'warn' || kind === 'error' ? ICONS[kind] : '';
    msg.className = `sb-msg ${kind}${text ? ' on' : ''}`;
    msg.title = text ? `${text}\n(click to dismiss)` : '';
    clearTimeout(msgTimer);
    msgTimer = setTimeout(clearMsg, MSG_TIME[kind] ?? MSG_TIME.info);
  });
  showCursor(null);
  showSel();
}
