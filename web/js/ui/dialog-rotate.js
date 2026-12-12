// Rotate dialog (Edit › Rotate by angle…, Ctrl+Shift+R): turns the floating pixels, the selected
// pixels or the whole current drawing by any angle around their centre. The two methods of
// rotate.js are shown side by side, each with the result at the angle typed, so the one that
// reads better is picked by eye; the method and the angle are remembered. Enter applies.
//
// The turned pixels float. Opening the dialog on them again shows their angle, and another angle
// turns the pixels as they were before: trying angles wears nothing out. A locked or hidden
// layer or an empty drawing never opens the dialog: the status bar says why, as painting does.

import * as shortcuts from '../shortcuts.js';
import { guarded } from '../tools/index.js';
import * as sel from '../selection.js';
import { describeDrawing } from '../edit-ops.js';
import { METHODS, DEFAULT_METHOD, rotatePixels, normalizeAngle } from '../rotate.js';
import { makeBuffer } from '../canvas.js';
import { loadJSON, saveJSON, thumbFit, plural } from '../util.js';
import { openDialog, dialogOpen, choiceCards } from './dialog-base.js';
import { h, numberText } from './dom.js';

const STORE_KEY = 'tq-sprite.rotate';
const FIRST_ANGLE = 30;
const STEP = 15;
const PREVIEW_BOX = 176; // CSS pixels a preview may take, each way

const METHOD_INFO = {
  smooth: { title: 'Smooth', text: 'Clean edges and lines at any angle. A detail of a pixel or two can change.' },
  shear: { title: 'Keep every pixel', text: 'Rows and columns slide; no pixel is lost or made. Best for a slight tilt, rough near 45°.' },
};

function remembered() {
  const o = loadJSON(STORE_KEY) ?? {};
  const angle = Number.isFinite(o.angle) ? normalizeAngle(o.angle) : 0;
  return { angle: angle || FIRST_ANGLE, method: METHODS.includes(o.method) ? o.method : DEFAULT_METHOD };
}

// The angle typed: {angle} (-180 < angle <= 180) or {problem}.
function readAngle(input) {
  const text = numberText(input).trim();
  if (!text) return { problem: 'Type an angle in degrees' };
  const v = Number(text);
  if (!Number.isFinite(v)) return { problem: 'The angle must be a number' };
  if (Math.abs(v) > 360) return { problem: 'The angle must be from -360 to 360' };
  return { angle: normalizeAngle(v) };
}

// A picture of src turned with one method: a canvas as wide and high as the source's diagonal, so
// the zoom stays put while the angle changes. draw(angle) -> the turned pixels' {w, h}.
function preview(src, method, cache) {
  const side = Math.ceil(Math.hypot(src.w, src.h)) + 4;
  const buf = makeBuffer(side, side);
  const fit = thumbFit(side, side, PREVIEW_BOX, PREVIEW_BOX);
  Object.assign(buf.canvas.style, { width: `${fit.width}px`, height: `${fit.height}px` });
  buf.canvas.dataset.method = method;
  const ox = Math.floor((side - src.w) / 2);
  const oy = Math.floor((side - src.h) / 2);
  const draw = (angle) => {
    const r = rotatePixels(src, angle, method, cache);
    buf.data.fill(0);
    for (let y = 0; y < r.h; y++) {
      const Y = oy + r.y + y;
      if (Y < 0 || Y >= side) continue;
      for (let x = 0; x < r.w; x++) {
        const X = ox + r.x + x;
        if (X >= 0 && X < side) buf.data[Y * side + X] = r.pixels[y * r.w + x];
      }
    }
    buf.ctx.putImageData(buf.image, 0, 0);
    return r;
  };
  return { el: h('span', { class: 'ro-preview' }, buf.canvas), draw };
}

function openRotateDialog(ed) {
  const src = sel.turnSource();
  if (src.problem) {
    ed.status(src.problem, 'warn');
    return null;
  }
  const last = remembered();
  const turned = src.angle !== 0;
  let method = src.method ?? last.method;
  const start = turned ? src.angle : last.angle;
  const cache = {};

  const num = h('input', { type: 'number', id: 'ro-angle', class: 'num', min: -360, max: 360, step: 'any', value: String(start), 'aria-label': 'Angle in degrees, clockwise' });
  const slider = h('input', { type: 'range', min: -180, max: 180, step: 1, value: String(start), 'aria-label': 'Angle', tabIndex: -1 });
  const error = h('span', { class: 'fld-error', hidden: true });
  const stepButton = (d) => h('button', {
    type: 'button', class: 'ro-step', title: `${STEP}° ${d < 0 ? 'counter-clockwise' : 'clockwise'}`,
    onclick: () => setAngle((readAngle(num).angle ?? 0) + d),
  }, `${d < 0 ? '−' : '+'}${STEP}°`);

  const views = Object.fromEntries(METHODS.map((m) => [m, { ...preview(src, m, cache), sub: h('span', { class: 'card-sub' }) }]));
  const cards = choiceCards('ro-method', METHODS.map((m) => ({
    value: m, title: METHOD_INFO[m].title, text: METHOD_INFO[m].text,
    extra: h('span', { class: 'ro-extra' }, views[m].el, views[m].sub),
  })), method, (v) => { method = v; }, 'ro-methods');

  let ctrl = null;
  let raf = 0;
  const redraw = () => {
    raf = 0;
    const p = readAngle(num);
    num.classList.toggle('invalid', !!p.problem);
    error.textContent = p.problem ?? '';
    error.hidden = !p.problem;
    const btn = ctrl?.button('rotate');
    if (btn) {
      btn.disabled = !!p.problem || (!turned && p.angle === 0);
      btn.title = !p.problem && !turned && p.angle === 0 ? 'An angle of 0° turns nothing' : 'Turn the pixels (they stay floating)';
    }
    if (p.problem) return;
    for (const m of METHODS) {
      const r = views[m].draw(p.angle);
      views[m].sub.textContent = `${r.w}×${r.h}`;
    }
  };
  const schedule = () => { raf ||= requestAnimationFrame(redraw); };
  function setAngle(v) {
    const a = normalizeAngle(v);
    num.value = String(a);
    slider.value = String(a);
    schedule();
  }
  num.addEventListener('input', () => {
    const p = readAngle(num);
    if (!p.problem) slider.value = String(p.angle);
    schedule();
  });
  slider.addEventListener('input', () => {
    num.value = slider.value;
    schedule();
  });

  const layerName = src.layer ? ` on "${src.layer.name}"` : '';
  const what = src.target === 'floating' ? 'the floating pixels'
    : src.target === 'selection' ? 'the selected pixels' : describeDrawing(src.layer, src.drawing, ed.frame);
  const keys = shortcuts.keysLabel('edit.rotate-by');

  ctrl = openDialog({
    title: 'Rotate',
    cls: 'dlg-rotate',
    width: 520,
    focus: num,
    onClose: () => cancelAnimationFrame(raf),
    body: [
      h('p', { class: 'ro-what' }, 'Turns ', h('b', {}, what), layerName, ` (${src.w}×${src.h}) around ${src.target === 'drawing' ? 'its' : 'their'} centre.`),
      h('div', { class: 'fld' },
        h('label', { class: 'fld-label', for: 'ro-angle' }, 'Angle, clockwise'),
        h('div', { class: 'ro-angle' }, h('span', { class: 'with-unit' }, num, '°'), stepButton(-STEP), stepButton(STEP), slider),
        error,
        turned ? h('span', { class: 'fld-hint ro-turned' }, `These pixels are turned ${src.angle}° already. The angle counts from how they were before, so another angle wears nothing out; 0 gives them back.`) : null),
      cards.el,
      h('p', { class: 'fld-hint' }, `The turned pixels float: move them, press ${keys} again for another angle, Enter to drop them. No color is made up, so they stay in the palette.`),
    ],
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Rotate', value: 'rotate', kind: 'primary', default: true,
        onClick: (c) => {
          const p = readAngle(num);
          if (p.problem) {
            c.setError(p.problem);
            return false;
          }
          const done = sel.turn(p.angle, method);
          if (!done) {
            c.setError('These pixels cannot be rotated now');
            return false;
          }
          saveJSON(STORE_KEY, { angle: p.angle || last.angle, method });
          const name = METHOD_INFO[method].title;
          if (done.lost) {
            ed.status(`Rotated to ${p.angle}° (${name}): ${plural(done.lost, 'pixel')} off the canvas ${done.lost === 1 ? 'is' : 'are'} cut off when the pixels drop — move them, or ${keys} for another angle`, 'warn');
          } else if (p.angle === 0) {
            ed.status('Back to the pixels as they were before turning — Enter drops them');
          } else {
            ed.status(`Rotated to ${p.angle}° (${name}) — move the floating pixels, ${keys} for another angle, Enter drops them`);
          }
          return true;
        },
      },
    ],
  });
  redraw();
  return ctrl;
}

export function init(ed) {
  shortcuts.handle('edit.rotate-by', guarded(() => { if (!dialogOpen()) openRotateDialog(ed); }));
}
