"""The .tqsprite format: load, validate, normalize, save and composite. Also the rules for which
project paths the editor may touch (SKIP_DIRS, path_problem, project_files; a project's own list
comes from project.py) and FileCache.

A sprite is a canvas with frames (durations in ms) and layers (bottom first). Each layer owns a list
of drawings (cropped RGBA images placed on the canvas) and, per frame, a cel: the index of the drawing
shown in that frame or None. Frames that share a drawing show the same image, like linked cels in
Aseprite. Tags are named animations over frame ranges. CLAUDE.md has the file layout.

A layer may have a proposal layer (Layer.proposal = {"visible", "game"}): machine-made pixels kept
apart from the hand-drawn ones. They hang off the drawings (Drawing.proposal, another Drawing), so
they follow every drawing through linked frames. A proposal goes into the game, flattened over its
drawing, only when its layer is exported and "game" is on.

A sprite may have color variants (Sprite.variants, [{"name", "map": {palette index: palette index}}]):
the same drawing with some palette colors swapped, a red and a blue door. The export writes each as
files of its own (godot.py); a color the map leaves out stays as it is.

A room may have a Light layer (Layer.light, a guide layer, at most one): where the room keeps its
colors in a mood (moods.py). It is never drawn into the room's sheets; the export writes its first
frame's alpha as the room's light mask (godot.py).

A sprite that is exported as a strip (export mode "strip", strips.py) may have Glow layers
(Layer.glow, guide layers too): what shines by itself in the game. They are never in the picture;
the export writes them as a strip of their own.

A pixel is a palette color with any alpha: 0 is empty, 255 solid, and what lies between lets the
pixels under it through (over() blends as the canvas does). Images without such pixels take the fast
way everywhere and come out as they always did.

A drawing may hold special values (Drawing.specials, specials.py): what the game should know about a
pixel. They follow the drawing through linked frames, and the exports write them into the PNGs.

Pixel data is raw RGBA bytes. Whole-canvas operations use bytes slicing and big-int masking instead of
per-pixel Python loops so that room-sized sprites stay fast.
"""
import base64
import collections
import json
import os
import re
import sys
import tempfile
import threading
import unicodedata
import zlib
from array import array

from . import specials as special_values

FORMAT = "tqsprite"
VERSION = 1
DIRECTIONS = ("forward", "reverse", "pingpong")
EXPORT_MODES = ("sprite", "layers", "strip")
MAX_SIZE = 4096
MAX_LAYERS = 256
MAX_FRAMES = 1000
MAX_VARIANTS = 64
MAX_PALETTE = 4096  # palette indices in a variant's map are below this
MAX_PIXEL_BYTES = 512 << 20  # decoded RGBA of all drawings in one document
DEFAULT_PALETTE = "tumeric-256.gpl"
DEFAULT_DURATION = 100
NAME_RE = re.compile(r"^[a-z0-9_-]+$")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")  # lone ones only: json and str() pair the rest
# Folders in a project's root that the editor never reads or writes, in any project. A project's
# full list (project.Settings.skip) adds its own skip_dirs and the editor's own folder: lower-case
# names, or paths ("tools/sprite") for a folder deeper down.
SKIP_DIRS = frozenset({".git", ".godot", "addons"})

# Maps an alpha byte to 0 (transparent) or 255 (anything visible).
_VISIBLE = bytes([0] + [255] * 255)
_OPAQUE = 0xFF000000  # the alpha bits of a solid pixel's 32-bit value
_BIG_ENDIAN = sys.byteorder == "big"
# Read once at import: os.umask can only be read by setting it, which is not thread-safe later.
_UMASK = os.umask(0)
os.umask(_UMASK)


class SpriteError(ValueError):
    pass


def default_export():
    return {"mode": "sprite", "name": "", "dir": "sprites/export", "scene": False, "auto": True}


def _skipped(parts, skip):
    """Whether the path made of parts is one of the skip folders or inside one (any case)."""
    folded = "/".join(parts).casefold()
    return any(folded == s or folded.startswith(s + "/") for s in skip)


def path_problem(rel, skip=SKIP_DIRS):
    """Why the editor must not touch a project-relative path ('a/b'), or None. Hidden parts and the
    skip folders (any case; the project's: project.Settings.skip) are off limits; so are control
    characters and lone surrogates."""
    parts = rel.split("/")
    if _CONTROL_RE.search(rel) or _SURROGATE_RE.search(rel):
        return "contains control characters"
    if any(p.startswith(".") for p in parts) or _skipped(parts, skip):
        return "points into a folder the editor does not touch"
    return None


def read_source(source, name=None):
    """(bytes, stem) of an importer's input: a file path, or the file's bytes. The stem (for the
    default export name) is `name`, else the file name without its extension."""
    if isinstance(source, (bytes, bytearray, memoryview)):
        return bytes(source), name
    with open(source, "rb") as f:
        return f.read(), name or os.path.splitext(os.path.basename(source))[0]


def project_files(root, exts, skip=SKIP_DIRS):
    """Absolute paths of the files under the project root whose names end with exts (any case),
    in sorted order; hidden files and folders and the skip folders (see path_problem) are skipped."""
    out = []
    deep = any("/" in s for s in skip)  # only the editor's own folder, when it is not in the root
    for dirpath, dirnames, filenames in os.walk(root):
        if dirpath == root:
            here = []
        elif deep:
            here = os.path.relpath(dirpath, root).split(os.sep)
        else:
            here = None  # below the root nothing more is skipped by name
        dirnames[:] = sorted(d for d in dirnames
                             if not d.startswith(".") and (here is None or not _skipped(here + [d], skip)))
        out += [os.path.join(dirpath, n) for n in sorted(filenames) if n.lower().endswith(exts) and not n.startswith(".")]
    return out


def clean_name(name, what, warnings):
    """A layer or animation name without control characters (made spaces) or lone surrogates (dropped)."""
    fixed = _SURROGATE_RE.sub("", _CONTROL_RE.sub(" ", name))
    if fixed != name:
        warnings.append(f"{what} '{fixed}': control characters in the name were removed")
    return fixed


class Drawing:
    """A cropped RGBA image at (x, y). w == 0 or h == 0 means empty. proposal: the Drawing of
    machine-made pixels proposed for this one (its layer's proposal layer), or None. specials: its
    special values, a tuple of (x, y, key, value) in canvas pixels (specials.py)."""

    __slots__ = ("x", "y", "w", "h", "rgba", "proposal", "specials")

    def __init__(self, x=0, y=0, w=0, h=0, rgba=b"", proposal=None, specials=()):
        if w == 0 or h == 0:
            x = y = w = h = 0
            rgba = b""
        self.x, self.y, self.w, self.h, self.rgba = x, y, w, h, bytes(rgba)
        self.proposal = proposal
        self.specials = special_values.ordered(specials) if specials else ()

    def is_empty(self):
        return self.w == 0

    def full(self, width, height):
        """The drawing placed on a transparent width x height canvas."""
        buf = bytearray(width * height * 4)
        blit(buf, width, self.x, self.y, self.rgba, self.w, self.h)
        return bytes(buf)

    def key(self):
        return (self.x, self.y, self.w, self.h, self.rgba)


class Layer:
    def __init__(self, name, cels, drawings=None, visible=True, locked=False, export=True,
                 reference=False, opacity=255, front=False, proposal=None, light=False, glow=False):
        self.name = name
        self.visible = visible
        self.locked = locked
        self.export = export
        self.front = front  # layers mode: drawn in front of the characters (<name>-front.tscn)
        self.reference = reference  # a Guide layer in the editor: faded, any colors, never exported
        # The Light layer (a guide layer, at most one): where the room stays lit in a mood. Its
        # alpha in the first frame is exported as the room's light mask (godot.py).
        self.light = light
        self.glow = glow  # a Glow layer (a guide layer): its pixels go into the strip of what shines
        self.opacity = opacity  # used by guide layers only
        # The proposal layer, {"visible": bool, "game": bool}, or None: its pixels are the
        # drawings' proposals; "game" flattens them over the drawings in the game export.
        self.proposal = proposal
        self.cels = cels
        self.drawings = drawings or []

    def drawing_at(self, frame):
        i = self.cels[frame]
        return None if i is None else self.drawings[i]

    def proposal_in_game(self):
        """Whether the proposals go into the game with the drawings (when the layer itself does)."""
        return bool(self.proposal and self.proposal.get("game"))


class Tag:
    def __init__(self, name, from_, to, direction="forward", loop=True, color=None):
        self.name = name
        self.from_ = from_
        self.to = to
        self.direction = direction
        self.loop = loop
        self.color = color


class Sprite:
    def __init__(self, width, height, frames=None, layers=None, tags=None, palette=DEFAULT_PALETTE,
                 export=None, variants=None):
        self.width = width
        self.height = height
        self.palette = palette
        self.frames = frames if frames is not None else [DEFAULT_DURATION]  # durations in ms
        self.layers = layers or []
        self.tags = tags or []
        self.export = dict(default_export(), **(export or {}))
        # Color variants: [{"name": like an export name, "map": {palette index: palette index}}].
        self.variants = variants or []

    def exported_layers(self):
        """Indices of the layers that go into the game export, bottom first."""
        return [i for i, l in enumerate(self.layers) if l.export and not l.reference]

    def light_layer(self):
        """Index of the Light layer, or None."""
        return next((i for i, l in enumerate(self.layers) if l.light), None)

    def glow_layers(self):
        """Indices of the Glow layers that go into the game, bottom first."""
        return [i for i, l in enumerate(self.layers) if l.glow and l.export]


# ---------------------------------------------------------------- pixel helpers

def blit(dst, dst_w, x, y, src, w, h):
    """Copy the w x h RGBA image src into the RGBA buffer dst (dst_w pixels wide) at (x, y)."""
    row = w * 4
    for r in range(h):
        o = ((y + r) * dst_w + x) * 4
        dst[o:o + row] = src[r * row:(r + 1) * row]


def cut(src, src_w, x, y, w, h, bpp=4):
    """The w x h rectangle at (x, y) of an image src_w pixels wide with bpp bytes per pixel."""
    row = src_w * bpp
    return b"".join(src[(y + r) * row + x * bpp:(y + r) * row + (x + w) * bpp] for r in range(h))


def u32(rgba):
    """Raw RGBA as an array of 32-bit pixel values r | g << 8 | b << 16 | a << 24."""
    a = array("I", rgba)
    if _BIG_ENDIAN:
        a.byteswap()
    return a


def u32_bytes(values):
    """Raw RGBA from 32-bit pixel values, the inverse of u32()."""
    a = array("I", values)
    if _BIG_ENDIAN:
        a.byteswap()
    return a.tobytes()


def _visible_mask(alpha):
    """Big-int mask over RGBA bytes: all ones on the pixels whose alpha byte is not 0."""
    m = alpha.translate(_VISIBLE)
    mask = bytearray(len(alpha) * 4)
    for c in range(4):
        mask[c::4] = m
    return int.from_bytes(mask, "little")


def clean(rgba):
    """Zero the RGB of fully transparent pixels so equal-looking images are equal bytes."""
    alpha = rgba[3::4]
    if b"\x00" not in alpha:
        return bytes(rgba)
    if not alpha.strip(b"\x00"):
        return bytes(len(rgba))
    return (int.from_bytes(rgba, "little") & _visible_mask(alpha)).to_bytes(len(rgba), "little")


def crop(d):
    """The drawing cropped to the bounding box of its visible (alpha > 0) pixels, cleaned."""
    w, h = d.w, d.h
    alpha = d.rgba[3::4]
    top = bottom = None
    left, right = w, 0
    for r in range(h):
        row = alpha[r * w:(r + 1) * w]
        stripped = row.lstrip(b"\x00")
        if not stripped:
            continue
        if top is None:
            top = r
        bottom = r
        left = min(left, w - len(stripped))
        right = max(right, len(row.rstrip(b"\x00")))
    if top is None:
        return Drawing()
    nw, nh = right - left, bottom - top + 1
    rgba = d.rgba if (nw, nh) == (w, h) else cut(d.rgba, w, left, top, nw, nh)
    return Drawing(d.x + left, d.y + top, nw, nh, clean(rgba))


def half_transparent(rgba):
    """How many pixels are neither empty nor solid."""
    return len(rgba[3::4].translate(None, b"\x00\xff"))


def over(base, top):
    """Paint `top` over `base` (same size, raw RGBA) as the canvas shows them (web/js/doc.js over()):
    a solid pixel of top replaces the one under it, a half-transparent one lets it through."""
    alpha = top[3::4]
    if not alpha.strip(b"\x00"):
        return base
    if b"\x00" not in alpha:
        out = top
    else:
        m = _visible_mask(alpha)
        t, b = int.from_bytes(top, "little"), int.from_bytes(base, "little")
        out = ((t & m) | (b & ~m)).to_bytes(len(top), "little")
    if not half_transparent(top) or not base.strip(b"\x00"):
        return out
    out = bytearray(out)
    for i, sa in enumerate(alpha):
        o = i * 4
        da = base[o + 3]
        if 0 < sa < 255 and da:
            t = da * (255 - sa) / 255
            for c in range(o, o + 3):
                out[c] = int((top[c] * sa + base[c] * t) / (sa + t) + 0.5)
            out[o + 3] = int(sa + t + 0.5)
    return bytes(out)


def layer_frame_image(sprite, layer, frame, cache=None, proposal=None, lut=None):
    """Full-canvas RGBA of layer index `layer` in one frame, with the drawing's proposal flattened
    over it when `proposal` is true (default: when the layer's proposal is in the game) and the
    colors of lut swapped (see recolor). `cache` ({}) keeps each image, for one lut."""
    l = sprite.layers[layer]
    d = l.drawing_at(frame)
    if proposal is None:
        proposal = l.proposal_in_game()
    p = d.proposal if d is not None and proposal and l.proposal else None
    if p is not None and p.is_empty():
        p = None
    if d is None or (d.is_empty() and p is None):
        return bytes(sprite.width * sprite.height * 4)
    key = (id(d), p is not None)
    img = cache.get(key) if cache is not None else None
    if img is None:
        # Colors are swapped before anything is blended: a mix of two is no palette color any more.
        img = recolor(d.full(sprite.width, sprite.height), lut)
        if p is not None:
            img = over(img, recolor(p.full(sprite.width, sprite.height), lut))
        if cache is not None:
            cache[key] = img
    return img


def frame_image(sprite, frame, layers=None, cache=None, lut=None):
    """Full-canvas RGBA composite of the given layer indices (default: the exported layers), each
    with its proposal flattened over it when that is in the game and the colors of lut swapped."""
    if layers is None:
        layers = sprite.exported_layers()
    out = bytes(sprite.width * sprite.height * 4)
    for i in layers:
        if sprite.layers[i].cels[frame] is not None:
            out = over(out, layer_frame_image(sprite, i, frame, cache, lut=lut))
    return out


def recolor(rgba, lut):
    """Raw RGBA with the colors of lut ({solid 32-bit pixel value: solid pixel value}, see u32)
    swapped; a half-transparent pixel keeps its alpha."""
    if not lut:
        return rgba
    values = u32(rgba)
    if half_transparent(rgba):
        lut = dict(lut)
        for v in set(values):
            if 0 < v >> 24 < 255 and v | _OPAQUE in lut:
                lut[v] = lut[v | _OPAQUE] & 0xFFFFFF | v & _OPAQUE
    get = lut.get
    return u32_bytes(get(v, v) for v in values)


def variant_lut(variant, colors):
    """({32-bit pixel value: pixel value} for a variant's map over the palette colors [(r, g, b)],
    [palette indices the map names that the palette does not have])."""
    lut, missing = {}, []
    value = lambda c: c[0] | c[1] << 8 | c[2] << 16 | _OPAQUE  # noqa: E731
    for a, b in variant["map"].items():
        if a < len(colors) and b < len(colors):
            lut[value(colors[a])] = value(colors[b])
        else:
            missing += [i for i in (a, b) if i >= len(colors)]
    return lut, missing


def slugify(name, fallback="layer"):
    """'Background trees' -> 'background-trees'; 'Metsä' -> 'metsa'."""
    s = unicodedata.normalize("NFKD", str(name))
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    s = re.sub(r"[^a-z0-9_]+", "-", s).strip("-")
    return s or fallback


# ---------------------------------------------------------------- JSON <-> model

def _encode_rgba(rgba):
    return base64.b64encode(zlib.compress(rgba, 9)).decode("ascii") if rgba else ""


def _decode_rgba(text, w, h, where):
    if w == 0 or h == 0:
        return b""
    size = w * h * 4
    d = zlib.decompressobj()
    try:  # never inflate more than the drawing needs: a tiny zlib stream can hold gigabytes
        data = d.decompress(base64.b64decode(text, validate=True), size + 1)
    except (ValueError, zlib.error) as e:  # binascii.Error is a ValueError
        raise SpriteError(f"{where}: pixel data is not valid base64 zlib ({e})") from None
    if len(data) > size:
        raise SpriteError(f"{where}: pixel data has more than the {size} bytes expected")
    if not d.eof or d.unused_data:
        raise SpriteError(f"{where}: pixel data is not valid base64 zlib (incomplete or with extra data)")
    if len(data) != size:
        raise SpriteError(f"{where}: pixel data has {len(data)} bytes, expected {size}")
    return data


def _int(obj, key, where, lo, hi, default=None):
    v = obj.get(key, default)
    if isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi:
        raise SpriteError(f"{where}: '{key}' must be an integer {lo}..{hi}, got {v!r}")
    return v


def _bool(obj, key, where, default):
    v = obj.get(key, default)
    if not isinstance(v, bool):
        raise SpriteError(f"{where}: '{key}' must be true or false, got {v!r}")
    return v


def _str(obj, key, where, default=None):
    v = obj.get(key, default)
    if not isinstance(v, str):
        raise SpriteError(f"{where}: '{key}' must be a string, got {v!r}")
    return v


def _list(obj, key, where):
    v = obj.get(key, [])
    if not isinstance(v, list):
        raise SpriteError(f"{where}: '{key}' must be a list")
    return v


def _unknown(obj, known, where, warnings):
    warnings.extend(f"{where}: unknown key '{k}' dropped" for k in obj if k not in known)


TOP_KEYS = ("format", "version", "width", "height", "palette", "frames", "layers", "tags", "variants", "export")
# "proposal" is written only for a layer that has a proposal layer, and for a drawing only when its
# proposal has pixels, so a sprite without proposals keeps exactly the text it always had; "light"
# and "glow" likewise only for those layers.
LAYER_KEYS = ("name", "visible", "locked", "export", "front", "reference", "light", "glow", "opacity", "proposal",
              "cels", "drawings")
PROPOSAL_KEYS = ("visible", "game")
PIXEL_KEYS = ("x", "y", "w", "h", "rgba")
DRAWING_KEYS = PIXEL_KEYS + ("specials", "proposal")  # "specials" only for a drawing that has some
TAG_KEYS = ("name", "from", "to", "direction", "loop", "color")
EXPORT_KEYS = ("mode", "name", "dir", "scene", "auto")
# "variants" is written only when the sprite has some, so other sprites keep their text.
VARIANT_KEYS = ("name", "map")


class _Pixels:
    """Reads the cropped images of a document within one MAX_PIXEL_BYTES budget."""

    def __init__(self, width, height, warnings):
        self.width, self.height, self.warnings = width, height, warnings
        self.budget = MAX_PIXEL_BYTES

    def drawing(self, do, where, keys=PIXEL_KEYS):
        """A Drawing from its JSON object (keys: the keys it may have; others are dropped)."""
        if not isinstance(do, dict):
            raise SpriteError(f"{where}: must be an object")
        _unknown(do, keys, where, self.warnings)
        width, height = self.width, self.height
        w = _int(do, "w", where, 0, width, 0)
        h = _int(do, "h", where, 0, height, 0)
        x = _int(do, "x", where, 0, width, 0)
        y = _int(do, "y", where, 0, height, 0)
        if x + w > width or y + h > height:
            raise SpriteError(f"{where}: extends past the {width}x{height} canvas")
        self.budget -= w * h * 4
        if self.budget < 0:
            raise SpriteError(f"the drawings hold more than {MAX_PIXEL_BYTES >> 20} MiB of pixels")
        return Drawing(x, y, w, h, _decode_rgba(_str(do, "rgba", where, ""), w, h, where))


def _proposal_layer(lo, where, warnings):
    """The layer's proposal layer {"visible", "game"} from its JSON, or None."""
    po = lo.get("proposal")
    if po is None:
        return None
    if not isinstance(po, dict):
        raise SpriteError(f"{where}: 'proposal' must be an object")
    _unknown(po, PROPOSAL_KEYS, f"{where} proposal", warnings)
    return {"visible": _bool(po, "visible", f"{where} proposal", True),
            "game": _bool(po, "game", f"{where} proposal", False)}


def from_json(obj):
    """Validate a parsed .tqsprite document. Returns (Sprite, warnings); raises SpriteError."""
    warnings = []
    if not isinstance(obj, dict):
        raise SpriteError("a sprite document must be a JSON object")
    if obj.get("format") != FORMAT:
        raise SpriteError(f"not a {FORMAT} document (format is {obj.get('format')!r})")
    version = _int(obj, "version", "sprite", 1, 1 << 30)
    if version > VERSION:
        raise SpriteError(f"file version {version} is newer than this editor understands ({VERSION})")
    _unknown(obj, TOP_KEYS, "sprite", warnings)
    width = _int(obj, "width", "sprite", 1, MAX_SIZE)
    height = _int(obj, "height", "sprite", 1, MAX_SIZE)
    palette = _str(obj, "palette", "sprite", DEFAULT_PALETTE)

    frames_in = obj.get("frames")
    if not isinstance(frames_in, list) or not frames_in:
        raise SpriteError("sprite: 'frames' must be a non-empty list")
    if len(frames_in) > MAX_FRAMES:
        raise SpriteError(f"sprite: more than {MAX_FRAMES} frames")
    frames = []
    for i, f in enumerate(frames_in):
        where = f"frame {i + 1}"
        if not isinstance(f, dict):
            raise SpriteError(f"{where}: must be an object")
        _unknown(f, ("duration",), where, warnings)
        frames.append(_int(f, "duration", where, 1, 3600000, DEFAULT_DURATION))
    nframes = len(frames)

    layers_in = _list(obj, "layers", "sprite")
    if len(layers_in) > MAX_LAYERS:
        raise SpriteError(f"sprite: more than {MAX_LAYERS} layers")
    layers, pixels = [], _Pixels(width, height, warnings)
    for li, lo in enumerate(layers_in):
        where = f"layer {li + 1}"
        if not isinstance(lo, dict):
            raise SpriteError(f"{where}: must be an object")
        name = clean_name(_str(lo, "name", where, f"Layer {li + 1}"), "layer", warnings)
        where = f"layer '{name}'"
        _unknown(lo, LAYER_KEYS, where, warnings)
        proposal = _proposal_layer(lo, where, warnings)
        drawings = []
        for di, do in enumerate(_list(lo, "drawings", where)):
            dwhere = f"{where} drawing {di}"
            d = pixels.drawing(do, dwhere, DRAWING_KEYS)
            if do.get("specials") is not None:
                try:
                    d.specials = special_values.parse(do["specials"], width, height)
                except ValueError as e:
                    raise SpriteError(f"{dwhere}: 'specials' {e}") from None
            if do.get("proposal") is not None:
                d.proposal = pixels.drawing(do["proposal"], f"{dwhere} proposal")
            drawings.append(d)
        if proposal is None and any(d.proposal is not None for d in drawings):
            proposal = {"visible": True, "game": False}
            warnings.append(f"{where}: drawings have proposal pixels but the layer had no proposal layer; "
                            "it has one now (not in the game)")
        cels = lo.get("cels", [None] * nframes)
        if not isinstance(cels, list) or len(cels) != nframes:
            raise SpriteError(f"{where}: 'cels' must list one entry per frame ({nframes})")
        for f, c in enumerate(cels):
            if c is not None and (isinstance(c, bool) or not isinstance(c, int) or not 0 <= c < len(drawings)):
                raise SpriteError(f"{where}: frame {f + 1} refers to drawing {c!r}, which does not exist")
        layers.append(Layer(
            name, list(cels), drawings,
            visible=_bool(lo, "visible", where, True),
            locked=_bool(lo, "locked", where, False),
            export=_bool(lo, "export", where, True),
            reference=_bool(lo, "reference", where, False),
            opacity=_int(lo, "opacity", where, 0, 255, 255),
            front=_bool(lo, "front", where, False),
            proposal=proposal,
            light=_bool(lo, "light", where, False),
            glow=_bool(lo, "glow", where, False),
        ))
        layer = layers[-1]
        if layer.glow and not layer.reference:
            layer.reference = True
            warnings.append(f"{where}: a Glow layer is a guide layer; it is one now")
        if layer.light and not layer.reference:
            layer.reference = True
            warnings.append(f"{where}: a Light layer is a guide layer; it is one now")
        if layer.light and any(l.light for l in layers[:-1]):
            layer.light = False
            warnings.append(f"{where}: only one layer can be the Light layer; this one is a plain guide layer now")

    tags, seen = [], set()
    for ti, to in enumerate(_list(obj, "tags", "sprite")):
        where = f"animation {ti + 1}"
        if not isinstance(to, dict):
            raise SpriteError(f"{where}: must be an object")
        name = clean_name(_str(to, "name", where), "animation", warnings).strip()
        if not name:
            raise SpriteError(f"{where}: name must not be empty")
        if name in seen:
            raise SpriteError(f"two animations are called '{name}'")
        seen.add(name)
        where = f"animation '{name}'"
        _unknown(to, TAG_KEYS, where, warnings)
        f0 = _int(to, "from", where, 0, nframes - 1)
        f1 = _int(to, "to", where, f0, nframes - 1)
        direction = _str(to, "direction", where, "forward")
        if direction not in DIRECTIONS:
            raise SpriteError(f"{where}: direction must be one of {', '.join(DIRECTIONS)}")
        color = to.get("color")
        if color is not None and (not isinstance(color, str) or not COLOR_RE.match(color)):
            raise SpriteError(f"{where}: color must look like #rrggbb")
        tags.append(Tag(name, f0, f1, direction, _bool(to, "loop", where, True), color))

    variants, seen = [], set()
    variants_in = _list(obj, "variants", "sprite")
    if len(variants_in) > MAX_VARIANTS:
        raise SpriteError(f"sprite: more than {MAX_VARIANTS} color variants")
    for vi, vo in enumerate(variants_in):
        where = f"color variant {vi + 1}"
        if not isinstance(vo, dict):
            raise SpriteError(f"{where}: must be an object")
        name = _str(vo, "name", where, "").strip()
        if not NAME_RE.match(name):
            raise SpriteError(f"{where}: name may only contain a-z, 0-9, '-' and '_'")
        if name in seen:
            raise SpriteError(f"two color variants are called '{name}'")
        seen.add(name)
        where = f"color variant '{name}'"
        _unknown(vo, VARIANT_KEYS, where, warnings)
        mo = vo.get("map", {})
        if not isinstance(mo, dict):
            raise SpriteError(f"{where}: 'map' must be an object")
        cmap = {}
        for k, v in mo.items():
            if not re.fullmatch(r"[0-9]{1,4}", k) or int(k) >= MAX_PALETTE or isinstance(v, bool) \
                    or not isinstance(v, int) or not 0 <= v < MAX_PALETTE:
                raise SpriteError(f"{where}: the map goes from palette index to palette index (0..{MAX_PALETTE - 1}), "
                                  f"like \"57\": 167; got {k!r}: {v!r}")
            if int(k) != v:
                cmap[int(k)] = v
        variants.append({"name": name, "map": dict(sorted(cmap.items()))})

    ex_in = obj.get("export", {})
    if not isinstance(ex_in, dict):
        raise SpriteError("sprite: 'export' must be an object")
    _unknown(ex_in, EXPORT_KEYS, "export", warnings)
    ex = default_export()
    ex["mode"] = _str(ex_in, "mode", "export", ex["mode"])
    if ex["mode"] not in EXPORT_MODES:
        raise SpriteError(f"export: mode must be one of {', '.join(EXPORT_MODES)}")
    ex["name"] = _str(ex_in, "name", "export", "").strip()
    if ex["name"] and not NAME_RE.match(ex["name"]):
        raise SpriteError("export: name may only contain a-z, 0-9, '-' and '_'")
    # A leading slash is read as project-relative rather than rejected.
    ex["dir"] = _str(ex_in, "dir", "export", ex["dir"]).strip().strip("/") or ex["dir"]
    if ".." in ex["dir"].split("/") or "\\" in ex["dir"]:
        raise SpriteError("export: dir must be a folder inside the project, like sprites/export")
    ex["scene"] = _bool(ex_in, "scene", "export", False)
    ex["auto"] = _bool(ex_in, "auto", "export", True)

    return Sprite(width, height, frames, layers, tags, palette, ex, variants), warnings


def normalize(sprite):
    """Crop and clean drawings and their proposals, drop unreferenced drawings, empty proposals and
    those of layers without a proposal layer, and number drawings by first use (in place)."""
    for layer in sprite.layers:
        remap, drawings = {}, []
        for f, c in enumerate(layer.cels):
            if c is None:
                continue
            if c not in remap:
                remap[c] = len(drawings)
                src = layer.drawings[c]
                d = crop(src)
                p = crop(src.proposal) if src.proposal is not None and layer.proposal else None
                d.proposal = None if p is None or p.is_empty() else p
                d.specials = src.specials
                drawings.append(d)
            layer.cels[f] = remap[c]
        layer.drawings = drawings
    return sprite


def _tag_json(t):
    out = {"name": t.name, "from": t.from_, "to": t.to, "direction": t.direction, "loop": t.loop}
    if t.color:
        out["color"] = t.color
    return out


def _pixels_json(d):
    return {"x": d.x, "y": d.y, "w": d.w, "h": d.h, "rgba": _encode_rgba(d.rgba)}


def _drawing_json(d, proposal):
    out = _pixels_json(d)
    if d.specials:
        out["specials"] = special_values.to_json(d.specials)
    if proposal and d.proposal is not None and not d.proposal.is_empty():
        out["proposal"] = _pixels_json(d.proposal)
    return out


def _layer_json(l):
    out = {"name": l.name, "visible": l.visible, "locked": l.locked, "export": l.export, "front": l.front,
           "reference": l.reference}
    if l.light:
        out["light"] = True
    if l.glow:
        out["glow"] = True
    out["opacity"] = l.opacity
    if l.proposal:
        out["proposal"] = {"visible": bool(l.proposal.get("visible", True)), "game": l.proposal_in_game()}
    out["cels"] = list(l.cels)
    out["drawings"] = [_drawing_json(d, l.proposal) for d in l.drawings]
    return out


def _variant_json(v):
    return {"name": v["name"], "map": {str(a): b for a, b in sorted(v["map"].items())}}


def to_json(sprite):
    """The document as plain JSON-ready data (does not normalize)."""
    out = {
        "format": FORMAT,
        "version": VERSION,
        "width": sprite.width,
        "height": sprite.height,
        "palette": sprite.palette,
        "frames": [{"duration": d} for d in sprite.frames],
        "layers": [_layer_json(l) for l in sprite.layers],
        "tags": [_tag_json(t) for t in sprite.tags],
    }
    if sprite.variants:
        out["variants"] = [_variant_json(v) for v in sprite.variants]
    out["export"] = {k: sprite.export[k] for k in EXPORT_KEYS}
    return out


def _inline(v):
    return json.dumps(v, ensure_ascii=False, separators=(", ", ": "))


def _block(items, indent):
    if not items:
        return "[]"
    pad = " " * indent
    return "[\n" + ",\n".join(pad + "  " + s for s in items) + "\n" + pad + "]"


def dumps(sprite):
    """Canonical text: normalized (in place), stable key order, one drawing/frame/tag per line."""
    normalize(sprite)
    doc = to_json(sprite)
    layers = []
    for l in doc["layers"]:
        fields = [f'"{k}": {_inline(l[k])}' for k in LAYER_KEYS if k != "drawings" and k in l]
        fields.append('"drawings": ' + _block([_inline(d) for d in l["drawings"]], 6))
        layers.append("{\n" + ",\n".join("      " + f for f in fields) + "\n    }")
    parts = [f'"{k}": {_inline(doc[k])}' for k in ("format", "version", "width", "height", "palette")]
    parts.append('"frames": ' + _block([_inline(f) for f in doc["frames"]], 2))
    parts.append('"layers": ' + _block(layers, 2))
    parts.append('"tags": ' + _block([_inline(t) for t in doc["tags"]], 2))
    if "variants" in doc:
        parts.append('"variants": ' + _block([_inline(v) for v in doc["variants"]], 2))
    parts.append('"export": ' + _inline(doc["export"]))
    return "{\n" + ",\n".join("  " + p for p in parts) + "\n}\n"


def parse(text):
    """(Sprite, warnings) from .tqsprite text; raises SpriteError."""
    try:
        obj = json.loads(text)
    except json.JSONDecodeError as e:
        raise SpriteError(f"not valid JSON: {e}") from None
    except RecursionError:
        raise SpriteError("not valid JSON: nested too deeply") from None
    return from_json(obj)


def load(path):
    with open(path, encoding="utf-8") as f:
        try:
            return parse(f.read())[0]
        except SpriteError as e:
            raise SpriteError(f"{path}: {e}") from None


def atomic_write(path, data):
    """Write bytes or text via a temp file in the same folder so a crash never leaves half a file."""
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    try:
        mode = os.stat(path).st_mode & 0o777
    except OSError:
        mode = 0o666 & ~_UMASK
    fd, tmp = tempfile.mkstemp(prefix=".tq-", suffix=".tmp", dir=folder)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data.encode("utf-8") if isinstance(data, str) else data)
        os.chmod(tmp, mode)  # mkstemp creates 0600; keep the file's mode or use the umask default
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def save(sprite, path):
    """Write the canonical text atomically; normalizes `sprite` in place."""
    atomic_write(path, dumps(sprite))


class FileCache:
    """Values made from files, each kept while its file keeps its mtime and size; the `size` most
    recently used stay. Thread-safe."""

    def __init__(self, size):
        self.size = size
        self.items = collections.OrderedDict()  # (path, mtime_ns, size) -> value
        self.lock = threading.Lock()

    def get(self, path, make, st=None):
        """The value for the file at path (st: its os.stat), from make() when it is not cached.
        OSError from os.stat and anything make() raises propagate, and nothing is cached then."""
        st = st or os.stat(path)
        key = (path, st.st_mtime_ns, st.st_size)
        with self.lock:
            if key in self.items:
                self.items.move_to_end(key)
                return self.items[key]
        value = make()
        with self.lock:
            self.items[key] = value
            while len(self.items) > self.size:
                self.items.popitem(last=False)
        return value


# ---------------------------------------------------------------- checks

def check(sprite, palette, kinds=None):
    """Human-readable problems: colors outside the palette (whatever their alpha) in exported layers,
    and in their proposals when those are in the game; of a strip also in its Glow layers. With kinds
    (the project's `specials`), also special values that the project does not have."""
    allowed = {r | g << 8 | b << 16 for r, g, b in palette.colors}
    problems = []
    strip = sprite.export["mode"] == "strip"
    for l in sprite.layers:
        if not l.export or (l.reference and not (l.glow and strip)):
            continue
        images = [(f"layer '{l.name}' drawing {di}", d) for di, d in enumerate(l.drawings)]
        if l.proposal_in_game():
            images += [(f"layer '{l.name}' drawing {di} proposal", d.proposal)
                       for di, d in enumerate(l.drawings) if d.proposal is not None]
        for label, d in images:
            off = {v & 0xFFFFFF for v in set(u32(d.rgba)) if v >> 24} - allowed
            if off:
                sample = ", ".join("#%02x%02x%02x" % (v & 255, v >> 8 & 255, v >> 16 & 255)
                                   for v in sorted(off)[:4])
                problems.append(f"{label}: {len(off)} color(s) not in the palette ({sample})")
        if kinds:
            problems += [f"layer '{l.name}' drawing {di}: special value at {p}" for di, d in enumerate(l.drawings)
                         for p in special_values.check(d.specials, kinds)]
    return problems
