import { describe, it, assert } from './runner.js';
import * as D from '../doc.js';
import { rgba } from '../pixels.js';

const RED = rgba(255, 0, 0);
const BLUE = rgba(0, 0, 255);
const GREEN = rgba(0, 255, 0);

function paint(doc, layer, frame, color, x = 0, y = 0) {
  let d = layer.cels[frame];
  if (!d) {
    d = D.newDrawing(doc, layer);
    layer.cels[frame] = d;
  }
  d.pixels[y * doc.width + x] = color;
  return d;
}

describe('doc', () => {
  it('drawing letters follow first appearance (A..Z, AA..); the cel description lists frames', () => {
    assert.deepEqual([0, 25, 26, 51, 52].map(D.letterFor), ['A', 'Z', 'AA', 'AZ', 'BA']);
    const doc = D.createDoc(4, 4, { frames: 5 });
    const l = doc.layers[0];
    const a = D.newDrawing(doc, l);
    const b = D.newDrawing(doc, l);
    l.cels = [b, b, null, a, b];
    assert.equal(D.drawingLetter(l, b), 'A');
    assert.equal(D.drawingLetter(l, a), 'B');
    assert.equal(D.describeCel(l, 1), 'Drawing A · shown in frames 1-2, 5');
    assert.equal(D.describeCel(l, 3), 'Drawing B · shown in frame 4 only');
    assert.equal(D.describeCel(l, 2), 'Nothing in this frame');
  });
  it('compositeFrame: bottom layer first; hidden, reference and non-exported layers per mode', () => {
    const doc = D.createDoc(2, 1, { layers: 3 });
    const [bottom, mid, top] = doc.layers;
    paint(doc, bottom, 0, RED, 0);
    paint(doc, bottom, 0, RED, 1);
    paint(doc, mid, 0, BLUE, 1);
    paint(doc, top, 0, GREEN, 1);
    assert.deepEqual(D.compositeFrame(doc, 0), Uint32Array.from([RED, GREEN]));
    top.visible = false;
    assert.deepEqual(D.compositeFrame(doc, 0), Uint32Array.from([RED, BLUE]), 'view mode skips hidden layers');
    assert.deepEqual(D.compositeFrame(doc, 0, { mode: 'export' }), Uint32Array.from([RED, GREEN]), 'the export does not');
    top.visible = true;
    top.reference = true;
    top.opacity = 128;
    const p = D.compositeFrame(doc, 0)[1];
    assert.equal(p >>> 24, 255);
    assert.ok(Math.abs(((p >>> 8) & 255) - 128) <= 1 && Math.abs(((p >>> 16) & 255) - 127) <= 1, 'a reference layer blends at its opacity');
    mid.exported = false;
    assert.deepEqual(D.compositeFrame(doc, 0, { mode: 'export' }), Uint32Array.from([RED, RED]), 'export skips reference and non-exported layers');
  });
});
