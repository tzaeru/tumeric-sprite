import { describe, it, assert } from './runner.js';
import * as D from '../doc.js';
import { docFromJson, docToJson, snapshotDoc, encodeSnapshot, deflate, inflate, bytesToBase64, base64ToBytes } from '../codec.js';
import { rgba } from '../pixels.js';

const RED = rgba(255, 0, 0);
const BLUE = rgba(0, 0, 255);

// Base64 of Python zlib.compress over 3x2 RGBA: red, transparent, blue / green, white, (10,20,30,128).
const PY_ZLIB = 'eJz7z8DwnwEM/v9n+M/wHwS4ROQaAHbCCrM=';

function sampleDoc() {
  const doc = D.createDoc(16, 8, { frames: 4, layers: 2 });
  doc.frames = [{ duration: 1500 }, { duration: 150 }, { duration: 150 }, { duration: 1200 }];
  const [bg, fg] = doc.layers;
  bg.name = 'Body';
  fg.name = 'Sketch';
  fg.exported = false;
  fg.visible = false;
  fg.locked = true;
  const a = D.newDrawing(doc, bg);
  const b = D.newDrawing(doc, bg);
  const unused = D.newDrawing(doc, bg);
  for (let x = 3; x < 9; x++) a.pixels[2 * 16 + x] = RED;
  a.pixels[2 * 16 + 10] = rgba(9, 9, 9, 0); // fully transparent: not part of the crop
  b.pixels[7 * 16 + 15] = BLUE;
  b.pixels[0] = BLUE;
  unused.pixels[5] = RED;
  bg.cels = [b, b, null, a]; // b first -> index 0, a -> 1, unused dropped
  const empty = D.newDrawing(doc, fg);
  fg.cels = [null, empty, empty, null];
  doc.tags = [{ name: 'idle', from: 0, to: 1, direction: 'pingpong', loop: true, color: '#e0a458' }, { name: 'blink', from: 2, to: 3, direction: 'forward', loop: false }];
  doc.exportSettings = { mode: 'layers', name: 'hero', dir: 'sprites/export', scene: true, auto: false };
  return { doc, a, b, unused };
}

describe('codec', () => {
  it('base64 and zlib round trip, including large buffers', async () => {
    const bytes = new Uint8Array(100000).map((_, i) => (i * 31) & 255);
    assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
    const z = await deflate(bytes);
    assert.equal(z[0], 0x78, 'zlib header');
    assert.deepEqual(await inflate(z), bytes);
  });
  it('docFromJson reads drawings compressed by Python zlib; rejects other formats and newer versions', async () => {
    const json = {
      format: 'tqsprite', version: 1, width: 4, height: 3, palette: 'tumeric-256.gpl', frames: [{ duration: 100 }],
      layers: [{ name: 'L', visible: true, locked: false, export: true, reference: true, opacity: 255, cels: [0], drawings: [{ x: 1, y: 1, w: 3, h: 2, rgba: PY_ZLIB }] }],
      tags: [], export: { mode: 'sprite', name: 'x', dir: 'sprites/export', scene: false, auto: true },
    };
    const doc = await docFromJson(json);
    const p = doc.layers[0].cels[0].pixels;
    assert.deepEqual([p[0], p[1 * 4 + 1], p[1 * 4 + 2], p[1 * 4 + 3]], [0, RED, 0, BLUE]);
    assert.deepEqual([p[2 * 4 + 1], p[2 * 4 + 3]], [rgba(0, 255, 0), rgba(10, 20, 30, 128)]);
    assert.equal(doc.layers[0].front, false, 'files from before the front flag');
    await assert.rejects(() => docFromJson({ format: 'other' }));
    await assert.rejects(() => docFromJson({ format: 'tqsprite', version: 2, width: 1, height: 1 }));
  });
  it('docToJson: canonical key order; drawings numbered by first use and cropped to their opaque pixels', async () => {
    const j = await docToJson(sampleDoc().doc);
    assert.deepEqual(Object.keys(j), ['format', 'version', 'width', 'height', 'palette', 'frames', 'layers', 'tags', 'export']);
    assert.deepEqual(Object.keys(j.layers[0]), ['name', 'visible', 'locked', 'export', 'front', 'reference', 'opacity', 'cels', 'drawings']);
    assert.deepEqual(Object.keys(j.layers[0].drawings[0]), ['x', 'y', 'w', 'h', 'rgba']);
    assert.deepEqual(Object.keys(j.tags[0]), ['name', 'from', 'to', 'direction', 'loop', 'color']);
    assert.deepEqual(Object.keys(j.tags[1]), ['name', 'from', 'to', 'direction', 'loop'], 'no color key when there is none');
    assert.deepEqual(j.export, { mode: 'layers', name: 'hero', dir: 'sprites/export', scene: true, auto: false });
    assert.deepEqual([j.layers[1].visible, j.layers[1].locked, j.layers[1].export], [false, true, false]);
    assert.deepEqual(j.layers[0].cels, [0, 0, null, 1]);
    assert.equal(j.layers[0].drawings.length, 2, 'the unused drawing is dropped');
    const [b, a] = j.layers[0].drawings;
    assert.deepEqual([a.x, a.y, a.w, a.h], [3, 2, 6, 1]);
    assert.deepEqual([b.x, b.y, b.w, b.h], [0, 0, 16, 8]);
    assert.equal((await inflate(base64ToBytes(a.rgba))).length, 6 * 4);
    assert.deepEqual(j.layers[1].drawings[0], { x: 0, y: 0, w: 0, h: 0, rgba: '' });
  });
  it('round trip is exact for pixels, links, empty cels, tags and settings', async () => {
    const { doc } = sampleDoc();
    const json = await docToJson(doc);
    const back = await docFromJson(JSON.parse(JSON.stringify(json)));
    assert.deepEqual(back.frames, doc.frames);
    assert.deepEqual(back.tags, doc.tags);
    assert.deepEqual(back.exportSettings, doc.exportSettings);
    const [bg, fg] = back.layers;
    assert.equal(bg.cels[0], bg.cels[1], 'linked cels share one Drawing');
    assert.equal(bg.cels[2], null);
    assert.equal(fg.cels[1], fg.cels[2]);
    assert.deepEqual([fg.name, fg.visible, fg.locked, fg.exported], ['Sketch', false, true, false]);
    assert.equal(bg.nextDrawingId, 2);
    for (let f = 0; f < 4; f++) assert.deepEqual(D.compositeFrame(back, f, { mode: 'all' }), D.compositeFrame(doc, f, { mode: 'all' }), `frame ${f}`);
    assert.deepEqual(await docToJson(back), json, 'second serialization is identical');
  });
  it('snapshotDoc copies synchronously: changes made while encoding do not reach the JSON', async () => {
    const { doc, a } = sampleDoc();
    const want = await docToJson(doc);
    const snap = snapshotDoc(doc);
    a.pixels.fill(BLUE); // painting, a structural change and a tag edit while compressing
    doc.layers[0].cels[2] = a;
    doc.tags[0].name = 'renamed';
    doc.frames[0].duration = 1;
    assert.deepEqual(await encodeSnapshot(snap), want);
  });
});
