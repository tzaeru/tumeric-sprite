// HTML canvas helpers shared by the view, the preview panel, the clipboard and the dialogs:
// pixel buffers backed by a canvas, the checkerboard behind transparent pixels, and decoding
// image files into pixels.

const CHECKER = ['#4d4d50', '#58585b'];

// A w x h canvas with an ImageData whose pixels are writable as a Uint32Array (data); call
// ctx.putImageData(image, ...) to show changes.
export function makeBuffer(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(w, h);
  return { canvas, ctx, image, data: new Uint32Array(image.data.buffer) };
}

// Drops the oldest entries of a cache of w x h frame buffers (a Map, oldest first) until one more
// fits under CACHE_PIXELS (960x270 x ~90 frames), keeping at least 4.
const CACHE_PIXELS = 24e6;
export function makeRoom(cache, w, h) {
  const limit = Math.max(4, Math.floor(CACHE_PIXELS / (w * h)));
  while (cache.size >= limit) cache.delete(cache.keys().next().value);
}

// A canvas showing a w x h pixel buffer.
export function pixelCanvas(pixels, w, h) {
  const b = makeBuffer(w, h);
  b.data.set(pixels);
  b.ctx.putImageData(b.image, 0, 0);
  return b.canvas;
}

// Checkerboard fill for ctx with squares of `cell` device pixels.
export function checkerPattern(ctx, cell) {
  const p = document.createElement('canvas');
  p.width = p.height = cell * 2;
  const g = p.getContext('2d');
  g.fillStyle = CHECKER[0];
  g.fillRect(0, 0, cell * 2, cell * 2);
  g.fillStyle = CHECKER[1];
  g.fillRect(cell, 0, cell, cell);
  g.fillRect(0, cell, cell, cell);
  return ctx.createPattern(p, 'repeat');
}

// Decodes an image file or blob into {width, height, pixels}, colors untouched and fully
// transparent pixels as 0. Throws for images over maxPixels.
export async function decodeImage(blob, maxPixels = Infinity) {
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const { width, height } = bmp;
  if (width * height > maxPixels) {
    bmp.close();
    throw new Error(`the image is too big (${width}×${height})`);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const pixels = new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer);
  for (let i = 0; i < pixels.length; i++) if (!(pixels[i] >>> 24)) pixels[i] = 0;
  return { width, height, pixels };
}
