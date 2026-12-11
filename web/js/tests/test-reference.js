// Scale reference ("Compare with…"): placement, grabbing it outside the canvas, the blits the view
// draws (inside the canvas and dimmed around it), animation choices and what is remembered per
// edited file.
import { describe, it, assert } from './runner.js';
import { createDoc } from '../doc.js';
import * as R from '../reference.js';

const ROOM = { w: 480, h: 270 };
const CHAR = { w: 70, h: 70 };

describe('reference: placement', () => {
  it('a character stands at the bottom centre of a room, in front; a room goes behind a character, fitted', () => {
    assert.deepEqual(R.defaultPlacement(ROOM, CHAR), { x: 205, y: 200, mode: 'front', fit: false });
    assert.deepEqual(R.defaultPlacement(CHAR, ROOM), { x: -205, y: -200, mode: 'behind', fit: true });
    assert.deepEqual(R.defaultPlacement({ w: 71, h: 70 }, ROOM), { x: -204, y: -200, mode: 'behind', fit: true }, 'whole pixels');
    assert.deepEqual(R.defaultPlacement(ROOM, ROOM), { x: 0, y: 0, mode: 'behind', fit: true }, 'same size covers');
    assert.deepEqual(R.defaultPlacement({ w: 32, h: 32 }, { w: 16, h: 48 }), { x: 8, y: -16, mode: 'front', fit: false }, 'taller but narrower is not a backdrop');
  });
  it('is grabbed only where it sticks out of the canvas', () => {
    assert.equal(R.sticksOut({ x: 205, y: 200, ...CHAR }, ROOM), false);
    assert.equal(R.sticksOut({ x: 0, y: 0, ...ROOM }, ROOM), false, 'exactly covering');
    assert.equal(R.sticksOut({ x: 411, y: 200, ...CHAR }, ROOM), true, 'one pixel past the right edge');
    const room = { x: -200, y: -150, ...ROOM }; // behind a 70x70 character
    assert.equal(R.grabsReference({ x: -1, y: 10 }, room, CHAR), true, 'left of the canvas');
    assert.equal(R.grabsReference({ x: 70, y: 69 }, room, CHAR), true, 'right of the canvas');
    assert.equal(R.grabsReference({ x: 30, y: -150 }, room, CHAR), true, 'its top row');
    assert.equal(R.grabsReference({ x: 0, y: 0 }, room, CHAR), false, 'inside the canvas: the tools');
    assert.equal(R.grabsReference({ x: 69, y: 69 }, room, CHAR), false);
    assert.equal(R.grabsReference({ x: -201, y: 10 }, room, CHAR), false, 'past its left edge');
    assert.equal(R.grabsReference({ x: 280, y: 10 }, room, CHAR), false, 'past its right edge');
    assert.equal(R.grabsReference({ x: 10, y: 120 }, room, CHAR), false, 'below it');
    const hero = { x: -35, y: 200, ...CHAR }; // a character standing half out of a room's door
    assert.equal(R.grabsReference({ x: -10, y: 230 }, hero, ROOM), true);
    assert.equal(R.grabsReference({ x: 10, y: 230 }, hero, ROOM), false, 'its part on the canvas');
  });
  it('keeps a few pixels on the canvas', () => {
    assert.deepEqual(R.clampPlacement({ x: 205, y: 200 }, ROOM, CHAR), { x: 205, y: 200 });
    assert.deepEqual(R.clampPlacement({ x: -500, y: 900 }, ROOM, CHAR), { x: -66, y: 266 });
    assert.deepEqual(R.clampPlacement({ x: 1000, y: -1000 }, ROOM, CHAR), { x: 476, y: -66 });
    // a room behind a 70x70 character may slide almost all the way past it
    assert.deepEqual(R.clampPlacement({ x: -1000, y: -1000 }, CHAR, ROOM), { x: -476, y: -266 });
    assert.deepEqual(R.clampPlacement({ x: 1000, y: 1000 }, CHAR, ROOM), { x: 66, y: 66 });
    // tiny sprites and canvases: never more than they have
    assert.deepEqual(R.clampPlacement({ x: 50, y: -50 }, { w: 2, h: 2 }, { w: 3, h: 1 }), { x: 0, y: 0 });
    assert.deepEqual(R.clampPlacement({ x: 2.6, y: -0.4 }, ROOM, CHAR), { x: 3, y: 0 }, 'whole pixels');
  });
});

describe('reference: the blits the view draws', () => {
  it('overlayBlit clips to the canvas and to the visible window; nothing when outside it', () => {
    const ov = { x: 205, y: 200, w: 70, h: 70 };
    assert.deepEqual(R.overlayBlit(ov, { x0: 0, y0: 0, x1: 480, y1: 270 }, 100, 50, 2),
      { sx: 0, sy: 0, sw: 70, sh: 70, dx: 510, dy: 450, dw: 140, dh: 140 });
    assert.deepEqual(R.overlayBlit({ x: -10, y: 250, w: 70, h: 70 }, { x0: 0, y0: 0, x1: 480, y1: 270 }, 0, 0, 3),
      { sx: 10, sy: 0, sw: 60, sh: 20, dx: 0, dy: 750, dw: 180, dh: 60 }, 'the part sticking out is not drawn');
    assert.deepEqual(R.overlayBlit(ov, { x0: 220, y0: 230, x1: 240, y1: 270 }, -2000, -1800, 8),
      { sx: 15, sy: 30, sw: 20, sh: 40, dx: -2000 + 220 * 8, dy: -1800 + 230 * 8, dw: 160, dh: 320 }, 'zoomed in');
    assert.equal(R.overlayBlit(ov, { x0: 0, y0: 0, x1: 205, y1: 270 }, 0, 0, 1), null);
    assert.equal(R.overlayBlit({ x: 480, y: 0, w: 10, h: 10 }, { x0: 0, y0: 0, x1: 480, y1: 270 }, 0, 0, 1), null);
  });
  it('the room around a character: four dimmed pieces outside, every room pixel exactly once', () => {
    const room = { x: -200, y: -150, w: 480, h: 270 };
    const windows = R.outsideWindows({ x0: -300, y0: -200, x1: 370, y1: 270 }, CHAR);
    const blits = windows.map((w) => R.overlayBlit(room, w, 1200, 800, 4));
    assert.deepEqual(blits[0], { sx: 0, sy: 0, sw: 480, sh: 150, dx: 1200 - 800, dy: 800 - 600, dw: 1920, dh: 600 }, 'above');
    assert.deepEqual(blits[1], { sx: 0, sy: 220, sw: 480, sh: 50, dx: 400, dy: 800 + 280, dw: 1920, dh: 200 }, 'below');
    assert.deepEqual(blits[2], { sx: 0, sy: 150, sw: 200, sh: 70, dx: 400, dy: 800, dw: 800, dh: 280 }, 'left');
    assert.deepEqual(blits[3], { sx: 270, sy: 150, sw: 210, sh: 70, dx: 1200 + 280, dy: 800, dw: 840, dh: 280 }, 'right');
    const inside = R.overlayBlit(room, { x0: 0, y0: 0, x1: 70, y1: 70 }, 1200, 800, 4);
    assert.equal([...blits, inside].reduce((n, b) => n + b.sw * b.sh, 0), 480 * 270);
    // scrolled so only some sides show; none when the canvas fills the screen
    assert.deepEqual(R.outsideWindows({ x0: 40, y0: 20, x1: 200, y1: 90 }, CHAR), [
      { x0: 40, y0: 70, x1: 200, y1: 90 },
      { x0: 70, y0: 20, x1: 200, y1: 70 },
    ]);
    assert.deepEqual(R.outsideWindows({ x0: 10, y0: 5, x1: 60, y1: 50 }, CHAR), []);
  });
});

describe('reference: animation and memory', () => {
  it('offers every animation, all frames and each still; starts with the first; falls back when the sprite changed', () => {
    const doc = createDoc(8, 8, { frames: 4 });
    doc.tags = [
      { name: 'idle', from: 0, to: 1, direction: 'forward', loop: true },
      { name: 'walk', from: 2, to: 3, direction: 'pingpong', loop: true },
    ];
    assert.deepEqual(R.animChoices(doc).map((x) => x.value), ['tag:idle', 'tag:walk', 'all', 'still:0', 'still:1', 'still:2', 'still:3']);
    assert.deepEqual(R.animChoices(createDoc(8, 8)).map((x) => x.value), ['still:0'], 'one frame: only the still');
    assert.equal(R.defaultAnim(doc), 'tag:idle');
    assert.equal(R.defaultAnim(createDoc(8, 8, { frames: 3 })), 'all');
    assert.equal(R.resolveAnim(doc, 'tag:walk').tag, doc.tags[1]);
    assert.deepEqual(R.resolveAnim(doc, 'still:2'), { value: 'still:2', tag: null, still: 2 });
    assert.equal(R.resolveAnim(doc, 'tag:run').value, 'tag:idle', 'a renamed tag');
    assert.equal(R.resolveAnim(doc, 'still:9').value, 'tag:idle', 'fewer frames');
    assert.deepEqual(R.resolveAnim(createDoc(8, 8), 'all'), { value: 'still:0', tag: null, still: 0 });
  });
  it('the picker lists other sprites, preferring the .tqsprite made from an .aseprite', () => {
    const files = [
      { path: 'sprites/main-character.aseprite', kind: 'aseprite', native: 'sprites/main-character.tqsprite' },
      { path: 'sprites/main-character.tqsprite', kind: 'tqsprite', native: null },
      { path: 'sprites/screen1.aseprite', kind: 'aseprite', native: null },
      { path: 'sprites/bedroom-01.aseprite', kind: 'aseprite', native: 'sprites/bedroom-01.tqsprite' },
    ];
    const shown = R.pickerFiles(files, ['sprites/screen1.tqsprite', 'sprites/screen1.aseprite']);
    assert.deepEqual(shown.map((f) => f.path), ['sprites/main-character.tqsprite', 'sprites/bedroom-01.aseprite']);
  });
  it('remembers one reference per edited file, newest last, a limited number; untitled sprites none', () => {
    let store = {};
    store = R.rememberEntry(store, 'sprites/a.tqsprite', { path: 'sprites/hero.aseprite', anim: 'tag:walk', x: -213, y: -171, mode: 'behind', opacity: 50, fit: false });
    store = R.rememberEntry(store, 'sprites/b.tqsprite', { path: 'sprites/room.tqsprite', x: 0, y: 0 });
    store = JSON.parse(JSON.stringify(store)); // as localStorage keeps it
    assert.deepEqual(R.entryFor(store, 'sprites/a.tqsprite'), { path: 'sprites/hero.aseprite', anim: 'tag:walk', x: -213, y: -171, mode: 'behind', opacity: 50, fit: false });
    assert.deepEqual(R.entryFor(store, 'sprites/b.tqsprite'), { path: 'sprites/room.tqsprite', anim: null, x: 0, y: 0, mode: 'front', opacity: 100, fit: null });
    store = R.rememberEntry(store, 'sprites/a.tqsprite', { path: 'sprites/hero.aseprite', x: 1, y: 1 });
    assert.deepEqual(Object.keys(store), ['sprites/b.tqsprite', 'sprites/a.tqsprite'], 'updated entry moves to the end');
    for (let i = 0; i < 5; i++) store = R.rememberEntry(store, `s/${i}.tqsprite`, { path: 'x.tqsprite' }, 4);
    assert.deepEqual(Object.keys(store), ['s/1.tqsprite', 's/2.tqsprite', 's/3.tqsprite', 's/4.tqsprite']);
    store = R.forgetEntry(store, 's/2.tqsprite');
    assert.equal(R.entryFor(store, 's/2.tqsprite'), null);
    assert.deepEqual(R.rememberEntry({}, null, { path: 'x.tqsprite' }), {});
    assert.equal(R.entryFor({ null: { path: 'x.tqsprite' } }, null), null);
  });
  it('survives junk in storage', () => {
    assert.equal(R.entryFor(null, 'a'), null);
    assert.equal(R.entryFor([1, 2], 'a'), null);
    assert.equal(R.entryFor({ a: 'nope' }, 'a'), null);
    assert.equal(R.entryFor({ a: { path: '../../etc/passwd' } }, 'a'), null, 'only sprite paths');
    assert.equal(R.entryFor({ toString: { path: 'x.tqsprite' } }, 'constructor'), null, 'no inherited keys');
    const e = R.sanitizeEntry({ path: 'x.ase', anim: 7, x: 'left', y: 3.6, mode: 'sideways', opacity: 3, fit: 'yes' });
    assert.deepEqual(e, { path: 'x.ase', anim: null, x: 0, y: 4, mode: 'front', opacity: 25, fit: null });
    assert.equal(R.sanitizeEntry({ path: 'x.ase', opacity: 1000 }).opacity, 100);
    assert.deepEqual(R.rememberEntry('garbage', 'a.tqsprite', { path: 'b.tqsprite' }), { 'a.tqsprite': R.sanitizeEntry({ path: 'b.tqsprite' }) });
  });
});
