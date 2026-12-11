// App basics: per-tool options, hidden-stroke detection, layer solo, the start panel's choices,
// toasts and Ctrl+wheel color steps.

import { describe, it, assert } from './runner.js';
import { createEditor } from '../editor.js';
import * as D from '../doc.js';
import { rgba } from '../pixels.js';
import { handle } from '../shortcuts.js';
import { Palette } from '../palette.js';
import { View } from '../view.js';
import { WheelSteps } from '../util.js';
import { cycleColor } from '../ui/palette-panel.js';
import { testPaletteJson } from './test-palette.js';
import { coveringLayer } from '../tools/index.js';
import * as solo from '../layer-solo.js';
import { startItems } from '../ui/start.js';
import { toast, currentToast } from '../ui/toast.js';

const RED = rgba(255, 0, 0);
const BLUE = rgba(0, 0, 255);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('app ux', () => {
  it('every tool keeps its own options; setToolOpt can set another tool\'s', () => {
    const ed = createEditor();
    ed.setTool('pencil');
    ed.setToolOpt('size', 5);
    ed.setToolOpt('mirror', true);
    ed.setTool('eraser');
    assert.equal(ed.toolOpts.size, 1, 'the eraser does not get the pencil size');
    assert.equal(ed.toolOpts.mirror, false, 'nor its mirror mode');
    ed.setToolOpt('size', 3);
    ed.setTool('pencil');
    assert.deepEqual([ed.toolOpts.size, ed.toolOpts.mirror, ed.optionsOf('eraser').size], [5, true, 3]);
    ed.setToolOpt('dither', true, 'fill');
    assert.ok(ed.optionsOf('fill').dither === true && ed.toolOpts.dither === false, 'the current tool is untouched');
  });

  it('a stroke nobody can see names the layer above that covers it', () => {
    const doc = D.createDoc(4, 2, { frames: 1, layers: 3 });
    const [, middle, top] = doc.layers;
    for (const l of doc.layers) l.cels[0] = D.newDrawing(doc, l);
    // A history-style pixel edit of the whole 4x2 canvas where `changed` indices differ.
    const edit = (changed) => {
      const after = new Uint32Array(8);
      for (const i of changed) after[i] = RED;
      return { x: 0, y: 0, w: 4, h: 2, before: new Uint32Array(8), after };
    };
    middle.cels[0].pixels.fill(BLUE, 0, 4); // covers the top row
    top.cels[0].pixels[0] = BLUE;
    assert.equal(coveringLayer(doc, 0, 0, edit([0, 1, 2])), middle, 'middle covers most of them');
    assert.equal(coveringLayer(doc, 0, 0, edit([0])), top, 'the topmost cover wins a pixel');
    assert.equal(coveringLayer(doc, 0, 0, edit([1, 5])), null, 'pixel 5 is visible');
    assert.equal(coveringLayer(doc, 2, 0, edit([0])), null, 'nothing is above the top layer');
    top.cels[0].pixels[0] = 0;
    middle.visible = false;
    assert.equal(coveringLayer(doc, 0, 0, edit([0])), null, 'hidden layers do not cover');
    middle.visible = true;
    middle.reference = true;
    middle.opacity = 128;
    assert.equal(coveringLayer(doc, 0, 0, edit([0])), null, 'nor see-through guide layers');
    middle.opacity = 255;
    assert.equal(coveringLayer(doc, 0, 0, edit([0])), middle);
  });

  it('solo shows only that layer, and again restores what was visible unless changed by hand', () => {
    const ed = createEditor();
    const doc = D.createDoc(4, 4, { frames: 1, layers: 4 });
    ed.setDoc(doc);
    solo.init(ed);
    const vis = () => doc.layers.map((l) => l.visible);
    doc.layers[3].visible = false;
    assert.ok(solo.toggleSolo(1));
    assert.deepEqual(vis(), [false, true, false, false]);
    assert.equal(ed.history.undoLabel, `Show only "${doc.layers[1].name}"`);
    assert.ok(solo.toggleSolo(1));
    assert.deepEqual(vis(), [true, true, true, false], 'the hidden one stays hidden');
    assert.equal(ed.history.undoStack.length, 2, 'one undo step each way');
    ed.history.undo();
    assert.deepEqual(vis(), [false, true, false, false]);
    doc.layers[2].visible = true; // shown by hand: not the solo state any more
    solo.toggleSolo(1);
    assert.deepEqual(vis(), [false, true, false, false], 'solo again');
  });

  it('the start panel continues with the newest existing file, then recent ones once each', () => {
    const files = [
      { path: 'sprites/a.tqsprite', kind: 'tqsprite', mtime: 1 },
      { path: 'sprites/b.aseprite', kind: 'aseprite', mtime: 2, native: 'sprites/b.tqsprite' },
      { path: 'sprites/b.tqsprite', kind: 'tqsprite', mtime: 3 },
      { path: 'sprites/c.aseprite', kind: 'aseprite', mtime: 4, native: null },
    ];
    const recent = [
      { path: 'sprites/gone.tqsprite', time: 9 },
      { path: 'sprites/b.aseprite', time: 8 },
      { path: 'sprites/b.tqsprite', time: 7 },
      { path: 'sprites/c.aseprite', time: 6 },
      { path: 'sprites/a.tqsprite', time: 5 },
    ];
    const r = startItems(recent, files);
    assert.equal(r.next.path, 'sprites/b.tqsprite', 'an import continues with its saved .tqsprite');
    assert.equal(r.next.opened, 8);
    assert.deepEqual(r.recent.map((f) => f.path), ['sprites/c.aseprite', 'sprites/a.tqsprite']);
    assert.equal(startItems(recent, files, 1).recent.length, 1);
    assert.deepEqual(startItems(null, null), { next: null, recent: [] });
  });

  it('toast: one at a time; its action runs once; it hides after its duration, not while hovered', async () => {
    let runs = 0;
    const a = toast('first');
    const b = toast('second', { kind: 'warn', action: { label: 'Do it', run: () => { runs++; } } });
    assert.ok(a.closed && !a.el.isConnected, 'the first one is replaced');
    assert.equal(document.querySelectorAll('.toast').length, 1);
    const btn = b.el.querySelector('.toast-action');
    btn.click();
    btn.click();
    assert.equal(runs, 1);
    assert.ok(b.closed && currentToast() === null);
    const keep = toast('keep', { action: { label: 'Not yet', run: () => false }, duration: 0 });
    keep.el.querySelector('.toast-action').click();
    assert.ok(!keep.closed, 'an action returning false keeps it open');
    keep.el.querySelector('.toast-action').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.ok(keep.closed, 'Escape inside it closes it');
    const t = toast('soon', { duration: 30 });
    await tick(80);
    assert.ok(t.closed);
    const u = toast('hover me', { duration: 30 });
    u.el.dispatchEvent(new PointerEvent('pointerenter'));
    await tick(80);
    assert.ok(!u.closed, 'stays while the pointer is on it');
    u.el.dispatchEvent(new PointerEvent('pointerleave'));
    await tick(80);
    assert.ok(u.closed);
  });
});

describe('app ux: Ctrl+wheel color steps', () => {
  const LINE = 1; // WheelEvent.DOM_DELTA_LINE
  // Plain objects with what WheelSteps reads; timeStamp in ms.
  const ev = (init) => ({ deltaMode: 0, deltaX: 0, deltaY: 0, ctrlKey: false, metaKey: false, shiftKey: false, timeStamp: 0, ...init });
  const steps = (w, events) => events.map((e) => w.step(e, w.kind(e)));

  it('a mouse notch is one step (lines or whole pixels); Ctrl the primary, Ctrl+Shift the secondary', () => {
    const w = new WheelSteps();
    assert.deepEqual(steps(w, [ev({ deltaY: -3, deltaMode: LINE }), ev({ deltaY: 3, deltaMode: LINE }), ev({ deltaY: 100 }), ev({ deltaY: -120 })]), [-1, 1, 1, -1]);
    assert.equal(w.kind(ev({ deltaY: 3, deltaMode: LINE })), 'zoom');
    assert.equal(w.kind(ev({ deltaY: 3, deltaMode: LINE, ctrlKey: true })), 'primary');
    assert.equal(w.kind(ev({ deltaY: 3, deltaMode: LINE, ctrlKey: true, shiftKey: true })), 'secondary');
    assert.equal(w.kind(ev({ deltaY: 100, metaKey: true })), 'primary', 'Cmd on macOS');
  });
  it('touchpad deltas add up to a step; sideways Ctrl+Shift scrolls step; a pinch zooms', () => {
    const w = new WheelSteps();
    const ctrl = (deltaY, more) => ev({ deltaY, ctrlKey: true, ...more });
    assert.deepEqual(steps(w, [ctrl(15), ctrl(15), ctrl(15), ctrl(15)]), [0, 0, 1, 0]);
    assert.deepEqual(steps(w, [ctrl(30, { shiftKey: true })]), [0], 'the primary\'s 15 does not count for the secondary');
    assert.deepEqual(steps(w, [ctrl(30, { shiftKey: true })]), [1]);
    assert.deepEqual(steps(new WheelSteps(), [ev({ deltaX: 3, deltaMode: LINE, ctrlKey: true, shiftKey: true })]), [1]);
    assert.deepEqual(steps(new WheelSteps(), [ev({ deltaX: 3, deltaMode: LINE })]), [0], 'a sideways scroll never zooms');
    const p = new WheelSteps();
    const pinch = (deltaY, timeStamp) => ev({ deltaY, timeStamp, ctrlKey: true });
    assert.equal(p.kind(pinch(-2.5, 1000)), 'zoom');
    assert.equal(p.kind(pinch(-3, 1100)), 'zoom', 'a whole delta right after a fractional one');
    assert.equal(p.kind(pinch(-3, 1350)), 'zoom', 'each one extends the gesture');
    assert.equal(p.kind(pinch(-3, 2000)), 'primary', 'long after the gesture: a color step');
    assert.equal(p.kind(ev({ deltaY: -0.5, deltaMode: LINE, ctrlKey: true })), 'primary', 'fractional lines are a fine mouse wheel');
  });
  it('cycleColor steps a color through setColor and names it; off-palette starts at the nearest', () => {
    const ed = createEditor();
    ed.palette = new Palette(testPaletteJson());
    const C = (i) => ed.palette.colors[i];
    const statuses = [];
    let colorEvents = 0;
    ed.on('status', (s) => statuses.push(s.text));
    ed.on('color', () => { colorEvents++; });
    ed.setColor('primary', C(4));
    ed.setColor('secondary', C(255));
    const n = colorEvents;
    assert.equal(cycleColor(ed, 'primary', 1), C(5));
    assert.equal(ed.primary, C(5));
    assert.equal(colorEvents, n + 1, 'through setColor, so every panel hears it');
    assert.equal(statuses.at(-1), 'Primary color: Hue1 Bright');
    cycleColor(ed, 'secondary', 1);
    assert.deepEqual([ed.secondary, ed.primary], [C(0), C(5)], 'wraps; the primary is untouched');
    assert.equal(statuses.at(-1), 'Secondary color: Hue0 Bright');
    ed.setColor('primary', rgba(254, 1, 1));
    cycleColor(ed, 'primary', -1);
    assert.equal(ed.primary, C(252));
    assert.equal(statuses.at(-1), 'Primary color: True Red (nearest palette color)');
  });
  it('on the canvas: Ctrl(+Shift)+wheel steps the colors, never the page zoom; a plain wheel and a pinch zoom', () => {
    // A real View in a hidden box (styled as style.css does: this page has none of it).
    const ed = createEditor();
    ed.palette = new Palette(testPaletteJson());
    const area = document.createElement('div');
    area.style.cssText = 'position: fixed; left: 0; top: 0; width: 320px; height: 240px; display: flex; flex-direction: column; visibility: hidden';
    document.body.append(area);
    const view = new View(ed, area);
    view.container.style.cssText = 'position: relative; flex: 1 1 0; min-height: 0; overflow: hidden';
    view.canvas.style.cssText = 'position: absolute; inset: 0; width: 100%; height: 100%; display: block';
    ed.setDoc(D.createDoc(16, 16, { frames: 1, layers: 1 }));
    const calls = [];
    const off = handle('color.cycle', (info) => { calls.push({ dir: info.dir, secondary: info.secondary }); });
    const r = view.canvas.getBoundingClientRect();
    // dispatchEvent is false when the page prevented the browser's own action (page zoom).
    const wheel = (init) => view.canvas.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, clientX: r.left + 100, clientY: r.top + 80, ...init,
    }));
    try {
      const zoom = view.zoom;
      assert.ok(zoom > 1, `fitted at ${zoom}x`);
      assert.equal(wheel({ deltaY: -3, deltaMode: LINE, ctrlKey: true }), false, 'never the page zoom');
      wheel({ deltaY: 3, deltaMode: LINE, ctrlKey: true, shiftKey: true });
      assert.deepEqual(calls, [{ dir: -1, secondary: false }, { dir: 1, secondary: true }]);
      assert.equal(view.zoom, zoom, 'and no zooming');
      calls.length = 0;
      assert.equal(wheel({ deltaY: -3, deltaMode: LINE }), false);
      const zoomedIn = view.zoom;
      assert.ok(zoomedIn > zoom, `wheel up zooms in (${zoom}x -> ${zoomedIn}x)`);
      wheel({ deltaY: 100 });
      assert.ok(view.zoom < zoomedIn, 'a pixel-mode notch down zooms out');
      const before = view.zoom;
      for (let k = 0; k < 20; k++) wheel({ deltaY: -2.75, ctrlKey: true }); // 55 px of pinch
      assert.ok(view.zoom > before, 'pinching out zooms in');
      assert.deepEqual(calls, [], 'no color steps');
    } finally {
      off();
      area.remove();
    }
  });
});
