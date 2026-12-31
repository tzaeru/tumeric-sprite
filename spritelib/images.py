"""Plain images in the editor: PNG files opened as sprites (colors snapped to the project palette,
transparency kept) and the small previews the file lists show (Open, Compare with…, the start panel)."""
import struct
from array import array
from collections import Counter

from . import png, specials
from .tqsprite import (MAX_SIZE, Drawing, Layer, Sprite, SpriteError, half_transparent, normalize, read_source, slugify,
                       u32, u32_bytes)

PNG_EXTENSIONS = (".png",)
THUMB_MAX = 96  # longest side of a thumbnail
_CELL = 4  # palette lookup cells are 16 values wide per channel


def _rgb(v):
    return v & 255, v >> 8 & 255, v >> 16 & 255


class Snapper:
    """Exact nearest palette color (squared RGB distance, the first index on a tie, the same as
    gpl.Palette.nearest) for many colors at once. The RGB cube is cut into 16x16x16 cells; each cell
    keeps only the palette colors that can be the nearest for some color inside it, so a lookup
    compares a handful of colors instead of all of them."""

    def __init__(self, palette):
        self.colors = palette.colors
        self.names = palette.names
        self.exact = palette.index_of()
        self.cells = {}

    def _candidates(self, key):
        lo = [k << _CELL for k in key]
        hi = [v + (1 << _CELL) - 1 for v in lo]
        near, far = [], []
        for p in self.colors:
            dmin = dmax = 0
            for v, l, h in zip(p, lo, hi):
                d = l - v if v < l else v - h if v > h else 0
                dmin += d * d
                d = max(v - l, h - v)
                dmax += d * d
            near.append(dmin)
            far.append(dmax)
        bound = min(far)  # every color in the cell is at most this far from some palette color
        return [i for i, d in enumerate(near) if d <= bound]

    def nearest(self, r, g, b):
        key = (r >> _CELL, g >> _CELL, b >> _CELL)
        cands = self.cells.get(key)
        if cands is None:
            cands = self.cells[key] = self._candidates(key)
        best, best_d = -1, None
        for i in cands:
            pr, pg, pb = self.colors[i]
            d = (pr - r) ** 2 + (pg - g) ** 2 + (pb - b) ** 2
            if best_d is None or d < best_d:
                best, best_d = i, d
        return best

    def map_pixel(self, v):
        """(new value, color was changed) for a 32-bit pixel value: a palette color with the alpha it
        had; an empty pixel is 0."""
        a = v >> 24
        if not a:
            return 0, False
        src = _rgb(v)
        remapped = src not in self.exact
        r, g, b = self.colors[self.nearest(*src)] if remapped else src
        return r | g << 8 | b << 16 | a << 24, remapped

    def snap(self, rgba):
        """(snapped RGBA, notes): map_pixel() for every pixel. notes = {"remapped": pixels whose color
        changed, "colors": {source (r, g, b): palette (r, g, b)}, "semi": half-transparent pixels,
        which stay so}."""
        values = u32(rgba)
        table, flagged = {}, []
        for v in set(values):
            table[v], remapped = self.map_pixel(v)
            if remapped:
                flagged.append(v)
        notes = {"remapped": 0, "colors": {}, "semi": half_transparent(rgba)}
        counts = Counter(values) if flagged else None
        for v in flagged:
            notes["remapped"] += counts[v]
            notes["colors"][_rgb(v)] = _rgb(table[v])
        if all(table[v] == v for v in table):
            return bytes(rgba), notes
        return u32_bytes(map(table.__getitem__, values)), notes

    def describe(self, notes):
        """Warnings for the notes of snap()."""
        out = []
        if notes["remapped"]:
            colors = notes["colors"]
            names = {c: n for c, n in zip(self.colors, self.names)}
            sample = ", ".join("#%02x%02x%02x -> %s" % (src + (names.get(dst) or "#%02x%02x%02x" % dst,))
                               for src, dst in sorted(colors.items())[:3])
            more = ", ..." if len(colors) > 3 else ""
            out.append(f"{notes['remapped']} pixel(s) in {len(colors)} color(s) not in the palette were "
                       f"changed to the nearest palette color ({sample}{more})")
        if notes["semi"]:
            out.append(kept_transparent(notes["semi"]))
        return out


def kept_transparent(n):
    """The note of an import that found n half-transparent pixels."""
    return f"{n} half-transparent pixel(s) were kept (Edit › Transparency… makes them solid or empty)"


def decode_png(data, what="the image", max_width=MAX_SIZE):
    """(width, height, rgba) of PNG bytes; SpriteError for anything the editor cannot use.
    max_width: more for a strip, whose frames are what the editor opens."""
    try:
        width, height = png.read_header(data)
    except ValueError as e:
        raise SpriteError(f"{what} is not a PNG file ({e})") from None
    if width > max_width or height > MAX_SIZE:
        raise SpriteError(f"{what} is {width}x{height} pixels; the editor opens images up to "
                          f"{MAX_SIZE}x{MAX_SIZE}")
    try:
        return png.decode(data)
    except (ValueError, IndexError, struct.error) as e:
        raise SpriteError(f"{what} is not a PNG the editor can read ({e})") from None


def read_png(source, palette, name=None):
    """(Sprite, warnings) for a PNG file path or its bytes: one layer called "Image" holding the
    picture with its colors snapped to `palette` (a gpl.Palette), and the special values an export
    of the editor left in the file. The export is set up like an
    Aseprite import: one sprite named after the file."""
    data, stem = read_source(source, name)
    width, height, rgba = decode_png(data)
    snapper = Snapper(palette)
    rgba, notes = snapper.snap(rgba)
    values, unread = specials.from_png_text(png.read_text(data), width, height)
    warnings = snapper.describe(notes) + unread
    sprite = Sprite(width, height, layers=[Layer("Image", [0], [Drawing(0, 0, width, height, rgba, specials=values)])],
                    export={"mode": "sprite", "name": slugify(stem, "sprite") if stem else ""})
    normalize(sprite)
    if sprite.layers[0].drawings[0].is_empty():
        warnings.append("the image is fully transparent")
    return sprite, warnings


def thumbnail(width, height, rgba, max_side=THUMB_MAX):
    """(w, h, rgba) scaled down by a whole factor so that the longest side is at most max_side;
    each output pixel is the source pixel at the centre of its block (nearest neighbour)."""
    f = max(1, -(-max(width, height) // max_side))
    if f == 1:
        return width, height, bytes(rgba)
    xs = [min(x * f + f // 2, width - 1) for x in range(-(-width // f))]
    ys = [min(y * f + f // 2, height - 1) for y in range(-(-height // f))]
    values = u32(rgba)
    out = array("I")
    for y in ys:
        row = values[y * width:(y + 1) * width]
        out.extend(row[x] for x in xs)
    return len(xs), len(ys), u32_bytes(out)
