// The preview as a game with lights shows it (project.strips; the preview's fourth background): the
// picture in dim light, and what the Glow layers have added as light of its own. An approximation,
// enough to judge what shines and how much; no game does exactly this.
//
// Only what is drawn can shine: a glow pixel over an empty one gives nothing (the export warns about
// those). Colors are mixed as light is (linear), and a film curve keeps the bright ones from
// clipping to flat white.

const DIM = 0.42; // how much of the surrounding light there is
const SHINE = 2.5; // how much brighter than the palette's color a glow is

const LINEAR = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const film = (c) => Math.min(1, (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14));
const encode = (c) => Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));

// Lights rect of a picture in place. picture, glow: 0xAABBGGRR pixels, W wide. halo (or null) gets
// the glow alone, for the caller to draw blurred over the picture.
export function lightUp(picture, glow, halo, W, rect) {
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let i = y * W + rect.x, end = i + rect.w; i < end; i++) {
      const p = picture[i];
      const g = p >>> 24 ? glow[i] : 0;
      if (halo) halo[i] = g;
      if (!(p >>> 24)) continue;
      const shine = SHINE * ((g >>> 24) / 255);
      let out = p & 0xff000000;
      for (let s = 0; s < 24; s += 8) {
        out |= encode(film(LINEAR[(p >>> s) & 255] * DIM + LINEAR[(g >>> s) & 255] * shine)) << s;
      }
      picture[i] = out >>> 0;
    }
  }
}
