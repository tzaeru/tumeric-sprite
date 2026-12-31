import { describe, it, assert } from './runner.js';
import { Palette } from '../palette.js';
import { rgba, withAlpha } from '../pixels.js';
import { rampRun } from '../tools/gradient.js';
import { paletteLayout, rampName, TRANSPARENT } from '../ui/palette-panel.js';
import { withSwap } from '../variants.js';

// Same layout as tumeric-256.gpl: 50 ramps of 5 (Bright..Deep), then 6 "True" colors; the server
// names the ramp layout with the palette.
export function testPaletteJson() {
  const colors = [];
  const steps = ['Bright', 'Light', '', 'Shade', 'Deep'];
  for (let k = 0; k < 50; k++) {
    for (let s = 0; s < 5; s++) {
      const v = 240 - s * 45;
      colors.push({ r: v, g: (k * 5) % 256, b: k, name: `Hue${k}${steps[s] ? ' ' + steps[s] : ''}` });
    }
  }
  colors.push(
    { r: 255, g: 255, b: 255, name: 'True White' }, { r: 0, g: 0, b: 0, name: 'True Black' },
    { r: 255, g: 0, b: 0, name: 'True Red' }, { r: 0, g: 255, b: 0, name: 'True Green' },
    { r: 0, g: 0, b: 255, name: 'True Blue' }, { r: 128, g: 128, b: 128, name: 'True Grey' },
  );
  return { path: 'test.gpl', name: 'Test', colors, ramps: { size: 5, count: 50 } };
}

describe('palette', () => {
  const pal = new Palette(testPaletteJson());
  const c = (i) => pal.colors[i];

  it('indexOf, names, nearest and snap', () => {
    assert.equal(pal.indexOf(c(17)), 17);
    assert.equal(pal.indexOf(0), -1);
    assert.equal(pal.indexOf(rgba(1, 1, 1)), -1);
    assert.equal(pal.nameOf(c(2)), 'Hue0');
    assert.equal(pal.nameOf(0), 'Transparent');
    assert.ok(pal.nameOf(rgba(1, 1, 1)).startsWith('Off-palette'));
    assert.equal(pal.nearest(254, 1, 1), c(252));
    const faint = withAlpha(c(17), 102);
    assert.deepEqual([pal.indexOf(faint), pal.nameOf(faint)], [17, `${pal.names[17]} (40%)`], 'the same color, half-transparent');
    assert.equal(pal.snap(rgba(250, 250, 250, 20)), withAlpha(c(250), 20), 'snapping keeps the opacity');
    assert.equal(pal.step(withAlpha(c(12), 102), 1), withAlpha(c(13), 102), 'and so does Shade');
  });
  it('step moves within a ramp and stops at its ends; the True colors and transparent have none', () => {
    assert.equal(pal.step(c(12), -1), c(11));
    assert.equal(pal.step(c(12), 1), c(13));
    assert.equal(pal.step(c(10), -1), c(10), 'bright stays');
    assert.equal(pal.step(c(14), 1), c(14), 'deep stays, never jumps into the next ramp');
    assert.equal(pal.step(c(15), -1), c(15));
    for (let i = 250; i < 256; i++) assert.equal(pal.step(c(i), 1), c(i));
    assert.equal(pal.step(0, -1), 0);
  });
  it('cycle goes through the whole palette across ramps and wraps; off-palette starts at the nearest', () => {
    assert.equal(pal.cycle(c(14), 1), c(15), 'Deep goes on into the next ramp\'s Bright');
    assert.equal(pal.cycle(c(15), -1), c(14));
    assert.equal(pal.cycle(c(249), 1), c(250), 'the last ramp is followed by the True colors');
    assert.equal(pal.cycle(c(255), 1), c(0));
    assert.equal(pal.cycle(c(0), -1), c(255));
    let x = c(7);
    for (let k = 0; k < 256; k++) x = pal.cycle(x, 1);
    assert.equal(x, c(7), '256 steps come back to the start');
    assert.equal(pal.cycle(rgba(254, 1, 1), 1), c(252), 'nearest is True Red, either way');
    assert.equal(pal.cycle(rgba(254, 1, 1), -1), c(252));
    assert.equal(pal.cycle(0, -1), c(0), 'transparent starts at the first');
    assert.equal(new Palette({ colors: [] }).cycle(rgba(1, 2, 3), 1), rgba(1, 2, 3), 'an empty palette changes nothing');
  });
  it('the ramp layout comes with the palette: any size and count, or none, by one rule for every reader', () => {
    // 14 colors as 3 ramps of 4 and two loose ones.
    const colors = Array.from({ length: 14 }, (_, i) => ({ r: i * 10, g: 0, b: 0, name: `N${i}` }));
    const three = new Palette({ colors, ramps: { size: 4, count: 3 } });
    const k = (i) => three.colors[i];
    assert.deepEqual([three.rampStart(0), three.rampStart(7), three.rampStart(11), three.rampStart(12), three.rampStart(-1)], [0, 4, 8, -1, -1]);
    assert.equal(three.step(k(4), 1), k(5));
    assert.equal(three.step(k(7), 1), k(7), 'the dark end of a ramp of four');
    assert.equal(three.step(k(12), -1), k(12), 'a loose color');
    assert.deepEqual(rampRun(three, k(4), k(6)), [k(4), k(5), k(6)]);
    assert.equal(rampRun(three, k(3), k(4)), null);
    assert.deepEqual(withSwap({}, three, 5, 9, true), { 4: 8, 5: 9, 6: 10, 7: 11 });
    assert.equal(rampName(three, 5), 'N6', 'a ramp is called what its middle color is');
    assert.deepEqual(paletteLayout(three), {
      special: [TRANSPARENT, 12, 13], cols: 8,
      rows: [[[0, 1, 2, 3], [4, 5, 6, 7]], [[8, 9, 10, 11], []]], // the odd ramp beside an empty group
    });

    // No ramps (none named, or more than the palette holds): a plain grid, and nothing steps.
    for (const ramps of [null, undefined, { size: 5, count: 3 }, { size: 1, count: 14 }]) {
      const plain = new Palette({ colors, ramps });
      assert.equal(plain.ramps, null);
      assert.equal(plain.step(k(5), 1), k(5));
      assert.equal(rampRun(plain, k(4), k(6)), null);
      assert.equal(rampName(plain, 5), null);
      assert.deepEqual(withSwap({}, plain, 5, 9, true), { 5: 9 }, 'Whole ramp swaps the one color');
      const layout = paletteLayout(plain);
      assert.deepEqual([layout.special, layout.cols, layout.rows.map((r) => r[0].length)], [[TRANSPARENT], 10, [10, 4]]);
      assert.equal(plain.defaultPrimary(), k(0), 'the darkest of all its colors');
    }
  });
});
