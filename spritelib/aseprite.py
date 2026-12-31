"""Aseprite (.aseprite / .ase) import and export.

read() turns an Aseprite file of any color mode into a normalized Sprite whose colors are mapped onto
the project palette. write() saves a Sprite as an RGBA-mode file that Aseprite 1.3 opens.
Format reference: https://github.com/aseprite/aseprite/blob/main/docs/ase-file-specs.md

Pixel conversion works on whole cels with bytes.translate / slicing (indexed, grayscale) or a lookup
table over the distinct 32-bit pixel values (RGBA), never with per-pixel Python code.
"""
import struct
import zlib

from . import tqsprite
from .images import Snapper, kept_transparent
from .tqsprite import Drawing, Layer, Sprite, SpriteError, Tag

EXTENSIONS = (".aseprite", ".ase")
HEADER_MAGIC = 0xA5E0
FRAME_MAGIC = 0xF1FA

CHUNK_OLD_PALETTE = 0x0004
# The 6-bit (0-63) palette chunk is FLI_COLOR, decimal 11, in Aseprite's decoder; the spec document
# calls it 0x0011. Both are accepted.
CHUNK_OLD_PALETTE_64 = (0x000B, 0x0011)
CHUNK_LAYER = 0x2004
CHUNK_CEL = 0x2005
CHUNK_COLOR_PROFILE = 0x2007
CHUNK_TAGS = 0x2018
CHUNK_PALETTE = 0x2019
CHUNK_USER_DATA = 0x2020

FLAG_VISIBLE, FLAG_EDITABLE, FLAG_BACKGROUND, FLAG_REFERENCE = 1, 2, 8, 64
LAYER_IMAGE, LAYER_GROUP, LAYER_TILEMAP = 0, 1, 2
CEL_RAW, CEL_LINKED, CEL_COMPRESSED, CEL_TILEMAP = 0, 1, 2, 3

DIRECTION_CODES = {"forward": 0, "reverse": 1, "pingpong": 2}
DIRECTION_NAMES = {0: "forward", 1: "reverse", 2: "pingpong", 3: "pingpong"}
BLEND_MODES = ("normal", "multiply", "screen", "overlay", "darken", "lighten", "color dodge",
               "color burn", "hard light", "soft light", "difference", "exclusion", "hue",
               "saturation", "color", "luminosity", "addition", "subtract", "divide")

# Reference layers have no Aseprite equivalent that every version shows the same way, so they are
# written as ordinary layers with this name prefix and recognized by it on import.
REF_PREFIX = "[ref] "


def _frames_text(frames):
    """[0, 1, 2, 5] -> 'frames 1-3, 6' (1-based, as the editor shows them)."""
    frames = sorted(set(frames))
    runs, start = [], None
    for i, f in enumerate(frames):
        if start is None:
            start = f
        if i + 1 == len(frames) or frames[i + 1] != f + 1:
            runs.append(f"{start + 1}" if start == f else f"{start + 1}-{f + 1}")
            start = None
    return ("frame " if len(frames) == 1 else "frames ") + ", ".join(runs)


def _string(body, pos):
    """(text, next position) for a WORD-length UTF-8 string."""
    n, = struct.unpack_from("<H", body, pos)
    raw = body[pos + 2:pos + 2 + n]
    if len(raw) != n:
        raise struct.error("string runs past the end of its chunk")
    return raw.decode("utf-8", "replace"), pos + 2 + n


def _pack_string(text):
    raw = text.encode("utf-8")[:0xFFFF]
    return struct.pack("<H", len(raw)) + raw


# ---------------------------------------------------------------- read

class _LayerInfo:
    def __init__(self, name, ltype, flags, blend, opacity):
        self.name = name
        self.type = ltype
        self.flags = flags
        self.blend = blend
        self.opacity = opacity
        self.layer = None       # the model Layer; None for groups
        self.background = bool(flags & FLAG_BACKGROUND)
        self.reference = False
        self.raw_seen = {}      # (x, y, w, h, raw pixels, palette version) -> drawing index or None
        self.drawing_seen = {}  # Drawing.key() -> drawing index
        self.notes = {}         # warning text -> frames it applies to
        # Half-transparent and remapped pixels, reported once at the end.
        self.semi = 0
        self.remapped = 0
        self.remapped_colors = {}  # source (r, g, b) -> mapped (r, g, b)


class _Importer:
    """Reads the file chunk by chunk into model layers. Source pixels become model pixels with
    the RGB mapped onto the project palette (exact, else nearest) on normal layers, the alpha kept;
    reference layers keep any RGBA."""

    def __init__(self, data, palette):
        self.data = data
        self.snapper = Snapper(palette)
        self.warnings = []
        self.file_palette = [(0, 0, 0, 255)] * 256
        self.palette_version = 0
        self.saw_new_palette = False
        self.saw_palette = False
        self.layers = []         # _LayerInfo per layer chunk, in file order (groups included)
        self.groups = []         # open groups by child level
        self.tags = []
        self.tag_user_data = None  # tags still waiting for their user data chunk
        self.budget = tqsprite.MAX_PIXEL_BYTES  # RGBA bytes of cels still allowed to decompress

    def warn(self, text):
        if text not in self.warnings:
            self.warnings.append(text)

    # -- file structure

    def run(self, stem):
        data = self.data
        if len(data) < 128:
            raise SpriteError("not an Aseprite file (too short)")
        _, magic, nframes, width, height, depth, flags, speed, _, _, tindex = struct.unpack_from(
            "<IHHHHHIHIIB", data, 0)
        if magic != HEADER_MAGIC:
            raise SpriteError("not an Aseprite file (bad magic number)")
        if depth not in (8, 16, 32):
            raise SpriteError(f"unsupported Aseprite color depth {depth}")
        if not (1 <= width <= tqsprite.MAX_SIZE and 1 <= height <= tqsprite.MAX_SIZE):
            raise SpriteError(f"canvas {width}x{height} is outside 1..{tqsprite.MAX_SIZE}")
        if nframes < 1:
            raise SpriteError("the Aseprite file has no frames")
        if nframes > tqsprite.MAX_FRAMES:
            raise SpriteError(f"the Aseprite file has {nframes} frames; the editor handles up to "
                              f"{tqsprite.MAX_FRAMES}")
        self.width, self.height, self.depth = width, height, depth
        self.nframes = nframes
        self.layer_opacity_valid = bool(flags & 1)
        self.group_opacity_valid = bool(flags & 2)
        self.transparent_index = tindex
        self.frames = []

        pos = 128
        for f in range(nframes):
            if pos + 16 > len(data):
                raise SpriteError(f"the file ends before frame {f + 1}")
            fbytes, fmagic, old_count, duration, new_count = struct.unpack_from("<IHHH2xI", data, pos)
            if fmagic != FRAME_MAGIC or fbytes < 16:
                raise SpriteError(f"frame {f + 1} has a bad header")
            end = min(pos + fbytes, len(data))
            self.frames.append(max(1, duration or speed or tqsprite.DEFAULT_DURATION))
            self.read_frame(f, data, pos + 16, end, new_count or old_count)
            pos += fbytes

        return self.finish(stem)

    def read_frame(self, frame, data, pos, end, count):
        cels, old_palettes, new_palettes = [], [], []
        for _ in range(count):
            if pos + 6 > end:
                break
            size, ctype = struct.unpack_from("<IH", data, pos)
            if size < 6 or pos + size > end:
                raise SpriteError(f"frame {frame + 1}: chunk {ctype:#06x} is truncated or has a bad size")
            body = data[pos + 6:pos + size]
            pos += size
            try:
                if ctype == CHUNK_USER_DATA:
                    self.read_user_data(body)
                    continue
                self.tag_user_data = None
                if ctype == CHUNK_LAYER:
                    self.read_layer(body)
                elif ctype == CHUNK_CEL:
                    cels.append(body)
                elif ctype == CHUNK_PALETTE:
                    new_palettes.append(body)
                elif ctype == CHUNK_OLD_PALETTE or ctype in CHUNK_OLD_PALETTE_64:
                    old_palettes.append((ctype, body))
                elif ctype == CHUNK_TAGS:
                    self.read_tags(body)
            except struct.error:
                raise SpriteError(f"frame {frame + 1}: chunk {ctype:#06x} is truncated") from None

        # Palette chunks apply to the whole frame; the new chunk supersedes the old ones.
        try:
            if new_palettes:
                self.saw_new_palette = True
                for body in new_palettes:
                    self.read_palette(body)
            elif not self.saw_new_palette:
                for ctype, body in old_palettes:
                    self.read_old_palette(body, ctype in CHUNK_OLD_PALETTE_64)
        except struct.error:
            raise SpriteError(f"frame {frame + 1}: a palette chunk is truncated") from None
        if new_palettes or old_palettes:
            self.saw_palette = True
            self.palette_version += 1

        for body in cels:
            try:
                self.read_cel(frame, body)
            except struct.error:
                raise SpriteError(f"frame {frame + 1}: a cel chunk is truncated") from None

    def read_palette(self, body):
        _, first, last = struct.unpack_from("<III8x", body, 0)
        pal = self.file_palette  # 256 entries: 8-bit pixels cannot use more
        pos = 20
        for i in range(first, min(last, len(pal) - 1) + 1):
            flags, r, g, b, a = struct.unpack_from("<HBBBB", body, pos)
            pos += 6
            if flags & 1:
                _, pos = _string(body, pos)
            pal[i] = (r, g, b, a)

    def read_old_palette(self, body, six_bit):
        packets, = struct.unpack_from("<H", body, 0)
        pos, index = 2, 0
        pal = self.file_palette
        for _ in range(packets):
            skip, n = struct.unpack_from("<BB", body, pos)
            pos += 2
            index += skip
            n = n or 256
            for _ in range(n):
                r, g, b = struct.unpack_from("<BBB", body, pos)
                pos += 3
                if six_bit:
                    r, g, b = ((v << 2) | (v >> 4) for v in (r, g, b))
                if index < len(pal):
                    pal[index] = (r, g, b, 255)
                index += 1

    def read_layer(self, body):
        flags, ltype, level, _, _, blend, opacity = struct.unpack_from("<HHHHHHB3x", body, 0)
        name, _ = _string(body, 16)
        if len(self.layers) >= tqsprite.MAX_LAYERS:
            raise SpriteError(f"the Aseprite file has more than {tqsprite.MAX_LAYERS} layers")
        name = tqsprite.clean_name(name, "layer", self.warnings)
        if not self.layer_opacity_valid:
            opacity = 255
        del self.groups[level:]
        parents = list(self.groups)
        info = _LayerInfo(name, ltype, flags, blend, opacity)
        self.layers.append(info)
        if ltype == LAYER_GROUP:
            self.groups.append(info)
            return

        reference = bool(flags & FLAG_REFERENCE) or name.startswith(REF_PREFIX)
        if name.startswith(REF_PREFIX):
            name = name[len(REF_PREFIX):]
        full = "/".join([g.name for g in parents] + [name])
        visible = all(x.flags & FLAG_VISIBLE for x in parents + [info])
        locked = not all(x.flags & FLAG_EDITABLE for x in parents + [info])
        info.reference = reference
        info.layer = Layer(full, [None] * self.nframes, [], visible=visible, locked=locked,
                           reference=reference, opacity=opacity if reference else 255)
        label = f"layer '{full}'"
        if not visible and not reference:
            self.warn(f"{label} is hidden but still goes into the game export; make it a Guide "
                      f"layer if it is a sketch")
        if parents:
            self.warn(f"layer group '{parents[0].name}' was flattened: its layers are imported "
                      f"as '{parents[0].name}/...'")
            for g in parents:
                if g.blend or (self.group_opacity_valid and g.opacity != 255):
                    self.warn(f"layer group '{g.name}': group opacity and blend mode are ignored")
        if blend:
            mode = BLEND_MODES[blend] if blend < len(BLEND_MODES) else str(blend)
            self.warn(f"{label}: blend mode '{mode}' is ignored (drawn as normal)")
        if opacity != 255 and not reference:
            self.warn(f"{label}: layer opacity {opacity} is ignored (drawn fully opaque)")
        if ltype == LAYER_TILEMAP:
            self.warn(f"{label}: tilemap layers are not supported; the layer is imported empty")

    def read_tags(self, body):
        count, = struct.unpack_from("<H", body, 0)
        pos = 10
        self.tag_user_data = []
        for _ in range(count):
            f0, f1, direction, repeat = struct.unpack_from("<HHBH", body, pos)
            r, g, b = struct.unpack_from("<BBB", body, pos + 13)
            name, pos = _string(body, pos + 17)
            tag = {"name": name, "from": f0, "to": f1, "direction": direction, "repeat": repeat,
                   "rgb": (r, g, b)}
            self.tags.append(tag)
            self.tag_user_data.append(tag)

    def read_user_data(self, body):
        """Only tag colors are used: Aseprite 1.3 stores them in one user data chunk per tag."""
        if not self.tag_user_data:
            return
        tag = self.tag_user_data.pop(0)
        flags, = struct.unpack_from("<I", body, 0)
        pos = 4
        if flags & 1:
            _, pos = _string(body, pos)
        if flags & 2:
            tag["rgb"] = struct.unpack_from("<BBB", body, pos)

    # -- cels

    def read_cel(self, frame, body):
        li, x, y, opacity, ctype, z = struct.unpack_from("<HhhBHh5x", body, 0)
        if li >= len(self.layers) or self.layers[li].layer is None:
            self.warn(f"frame {frame + 1}: a cel refers to layer {li}, which has no pixels; skipped")
            return
        info = self.layers[li]
        layer = info.layer
        if ctype == CEL_LINKED:
            link, = struct.unpack_from("<H", body, 16)
            if link < frame:
                layer.cels[frame] = layer.cels[link]
            else:
                self.note(info, "a linked cel points to a later frame and was skipped", frame)
            return
        if ctype == CEL_TILEMAP or info.type == LAYER_TILEMAP:
            return
        if ctype not in (CEL_RAW, CEL_COMPRESSED):
            self.note(info, f"unknown cel type {ctype} was skipped", frame)
            return
        if opacity != 255:
            self.note(info, "cel opacity is ignored", frame)
        if z:
            self.note(info, "cel z-index is ignored (layer order is used)", frame)
        w, h = struct.unpack_from("<HH", body, 16)
        if w == 0 or h == 0:  # empty; also, a zero limit would let decompress() inflate without bound
            return
        if w * h > tqsprite.MAX_SIZE ** 2:
            self.note(info, f"a cel over {tqsprite.MAX_SIZE ** 2} pixels was skipped", frame)
            return
        self.budget -= w * h * 4
        if self.budget < 0:
            raise SpriteError(f"the cels hold more than {tqsprite.MAX_PIXEL_BYTES >> 20} MiB of pixels")
        bpp = self.depth // 8
        need = w * h * bpp
        if ctype == CEL_COMPRESSED:
            try:
                pixels = zlib.decompressobj().decompress(body[20:], need)
            except zlib.error:
                self.note(info, "a cel with damaged pixel data was skipped", frame)
                return
        else:
            pixels = body[20:20 + need]
        if len(pixels) < need:
            self.note(info, "a cel with incomplete pixel data was skipped", frame)
            return
        key = (x, y, w, h, pixels, self.palette_version if bpp == 1 else 0)
        if key in info.raw_seen:
            layer.cels[frame] = info.raw_seen[key]
            return
        drawing = self.make_drawing(info, frame, x, y, w, h, pixels, bpp)
        if drawing.is_empty():
            index = None
        else:
            index = info.drawing_seen.get(drawing.key())
            if index is None:
                index = info.drawing_seen[drawing.key()] = len(layer.drawings)
                layer.drawings.append(drawing)
        info.raw_seen[key] = layer.cels[frame] = index

    def note(self, info, text, frame):
        info.notes.setdefault(text, []).append(frame)

    def make_drawing(self, info, frame, x, y, w, h, pixels, bpp):
        # Clip to the canvas before converting.
        x0, y0 = max(x, 0), max(y, 0)
        x1, y1 = min(x + w, self.width), min(y + h, self.height)
        if x1 <= x0 or y1 <= y0:
            if w and h:
                self.note(info, "a cel outside the canvas was dropped", frame)
            return Drawing()
        if (x0, y0, x1, y1) != (x, y, x + w, y + h):
            self.note(info, "cel pixels outside the canvas were cut off", frame)
            pixels = tqsprite.cut(pixels, w, x0 - x, y0 - y, x1 - x0, y1 - y0, bpp)
            x, y, w, h = x0, y0, x1 - x0, y1 - y0
        rgba = self.convert(info, pixels, w * h, bpp)
        return tqsprite.crop(Drawing(x, y, w, h, rgba))

    def convert(self, info, pixels, n, bpp):
        if bpp == 1:
            return self.convert_indexed(info, pixels, n)
        if bpp == 2:
            gray = bytearray(n * 4)
            for c in range(3):
                gray[c::4] = pixels[0::2]
            gray[3::4] = pixels[1::2]
            pixels = bytes(gray)
        return self.convert_rgba(info, pixels)

    def convert_indexed(self, info, pixels, n):
        tables = [bytearray(256) for _ in range(4)]
        problems = []
        pal = self.file_palette
        for i in range(256):
            if i == self.transparent_index and not info.background:
                continue
            r, g, b, a = pal[i]
            v, remapped = self.map_pixel(r | g << 8 | b << 16 | a << 24, info.reference)
            semi = 0 < a < 255 and not info.reference
            for c in range(4):
                tables[c][i] = v >> (8 * c) & 255
            if semi or remapped:
                problems.append((i, semi, remapped, (r, g, b), v))
        out = bytearray(n * 4)
        for c in range(4):
            out[c::4] = pixels.translate(tables[c])
        for i, semi, remapped, src, v in problems:
            n = pixels.count(i)
            if semi:
                info.semi += n
            if remapped and n:
                info.remapped += n
                info.remapped_colors[src] = (v & 255, v >> 8 & 255, v >> 16 & 255)
        return bytes(out)

    def convert_rgba(self, info, pixels):
        if info.reference:
            return tqsprite.clean(pixels)
        rgba, notes = self.snapper.snap(pixels)
        info.semi += notes["semi"]
        info.remapped += notes["remapped"]
        info.remapped_colors.update(notes["colors"])
        return rgba

    def map_pixel(self, v, reference):
        """(new 32-bit value, color was remapped) for one 32-bit pixel value."""
        if reference:
            return v if v >> 24 else 0, False
        return self.snapper.map_pixel(v)

    # -- result

    def finish(self, stem):
        names, exact = self.snapper.names, self.snapper.exact
        if self.depth == 8 and not self.saw_palette:
            self.warn("the file has no palette; indexed colors were read as black")
        layers = []
        for info in self.layers:
            if info.layer is None:
                continue
            layers.append(info.layer)
            label = f"layer '{info.layer.name}'"
            for text, frames in info.notes.items():
                self.warn(f"{label}: {text} ({_frames_text(frames)})")
            if info.semi:
                self.warn(f"{label}: {kept_transparent(info.semi)}")
            if info.remapped:
                colors = info.remapped_colors
                sample = ", ".join(
                    "#%02x%02x%02x -> %s" % (src + (names[exact[dst]] or "#%02x%02x%02x" % dst,))
                    for src, dst in sorted(colors.items())[:3])
                more = ", ..." if len(colors) > 3 else ""
                self.warn(f"{label}: {info.remapped} pixel(s) in {len(colors)} color(s) not in the "
                          f"palette were changed to the nearest palette color ({sample}{more})")
        if not layers:
            self.warn("the file has no image layers")

        tags = self.make_tags()
        exported = [l for l in layers if not l.reference]
        mode = "layers" if len(exported) > 1 and self.width >= 320 and self.height >= 180 else "sprite"
        export = {"mode": mode, "name": tqsprite.slugify(stem, "sprite") if stem else ""}
        sprite = Sprite(self.width, self.height, self.frames, layers, tags, export=export)
        return tqsprite.normalize(sprite), self.warnings

    def make_tags(self):
        tags, seen, suffix = [], set(), {}
        last = self.nframes - 1
        for i, t in enumerate(self.tags):
            name = tqsprite.clean_name(t["name"], "animation", self.warnings).strip() or f"Tag {i + 1}"
            if name in seen:
                n = suffix.get(name, 2)
                while f"{name} {n}" in seen:
                    n += 1
                suffix[name] = n + 1
                self.warn(f"animation '{name}': the name is used twice; renamed to '{name} {n}'")
                name = f"{name} {n}"
            seen.add(name)
            f0, f1 = sorted((min(t["from"], last), min(t["to"], last)))
            if t["to"] > last or t["from"] > last:
                self.warn(f"animation '{name}': frames past the end were cut off")
            direction = DIRECTION_NAMES.get(t["direction"], "forward")
            if t["direction"] == 3:
                self.warn(f"animation '{name}': ping-pong reverse is imported as ping-pong")
            elif t["direction"] not in DIRECTION_NAMES:
                self.warn(f"animation '{name}': unknown direction {t['direction']}, using forward")
            loop = t["repeat"] == 0
            if t["repeat"] > 1:
                self.warn(f"animation '{name}': plays {t['repeat']} times in Aseprite; imported as "
                          f"playing once (no loop)")
            rgb = t["rgb"]
            color = "#%02x%02x%02x" % rgb if any(rgb) else None
            tags.append(Tag(name, f0, f1, direction, loop, color))
        return tags


def read(source, palette, name=None):
    """(Sprite, warnings) from an Aseprite file path or its bytes. Colors are mapped onto `palette`
    (a gpl.Palette). `name` overrides the file stem used for the default export name."""
    data, stem = tqsprite.read_source(source, name)
    try:
        return _Importer(data, palette).run(stem)
    except struct.error:
        raise SpriteError("the Aseprite file is truncated or damaged") from None
    except MemoryError:  # the caps above should make this unreachable
        raise SpriteError("the Aseprite file is too large to import") from None


# ---------------------------------------------------------------- write

def _chunk(ctype, body):
    return struct.pack("<IH", len(body) + 6, ctype) + body


PROPOSAL_SUFFIX = " (proposal)"


def encode(sprite, palette):
    """(bytes of an RGBA-mode .aseprite file, warnings) for a Sprite. A layer's proposal layer
    becomes an Aseprite layer of its own, "<name> (proposal)", right above it."""
    warnings = []
    width, height = sprite.width, sprite.height
    nframes = len(sprite.frames)
    # Aseprite layers bottom first: (sprite layer index, proposal layer?)
    order = []
    for li, layer in enumerate(sprite.layers):
        order.append((li, False))
        if layer.proposal:
            order.append((li, True))
    if nframes > 0xFFFF or len(order) > 0xFFFF or width > 0xFFFF or height > 0xFFFF:
        raise SpriteError("the sprite is too large for an Aseprite file")
    durations = [min(max(int(d), 1), 0xFFFF) for d in sprite.frames]
    if durations != list(sprite.frames):
        warnings.append("frame durations above 65535 ms were shortened to 65535 ms")
    if any(d.specials for layer in sprite.layers for d in layer.drawings):
        warnings.append("the special values are not in the copy: Aseprite has nothing like them")

    first = [_chunk(CHUNK_COLOR_PROFILE, struct.pack("<HHI8x", 1, 0, 0))]  # sRGB
    pal = bytearray(struct.pack("<III8x", len(palette.colors), 0, len(palette.colors) - 1))
    for (r, g, b), cname in zip(palette.colors, palette.names):
        pal += struct.pack("<HBBBB", 1 if cname else 0, r, g, b, 255) + (_pack_string(cname) if cname else b"")
    first.append(_chunk(CHUNK_PALETTE, bytes(pal)))

    # Tag colors go only in the tags chunk's RGB bytes, which Aseprite 1.3 still reads. No per-tag
    # user data chunks: Aseprite sorts tags by first frame while reading and hands those chunks out
    # in sorted order, so for tags in any other order the colors would land on the wrong tags.
    if sprite.tags:
        body = bytearray(struct.pack("<H8x", len(sprite.tags)))
        for t in sprite.tags:
            rgb = bytes.fromhex(t.color[1:]) if t.color else bytes(3)
            body += struct.pack("<HHBH6xBBBx", t.from_, t.to, DIRECTION_CODES.get(t.direction, 0),
                                0 if t.loop else 1, *rgb)
            body += _pack_string(t.name)
        first.append(_chunk(CHUNK_TAGS, bytes(body)))

    for li, proposal in order:
        layer = sprite.layers[li]
        visible = layer.visible and (not proposal or layer.proposal.get("visible", True))
        flags = (FLAG_VISIBLE if visible else 0) | (0 if layer.locked else FLAG_EDITABLE)
        name = REF_PREFIX + layer.name if layer.reference else layer.name
        if proposal:
            name += PROPOSAL_SUFFIX
        opacity = layer.opacity if layer.reference else 255
        first.append(_chunk(CHUNK_LAYER, struct.pack("<HHHHHHB3x", flags, LAYER_IMAGE, 0, 0, 0, 0, opacity)
                            + _pack_string(name)))

    frame_chunks = [first] + [[] for _ in range(nframes - 1)]
    for ai, (li, proposal) in enumerate(order):
        layer = sprite.layers[li]
        shown = {}  # drawing index -> frame of its first appearance
        for f, c in enumerate(layer.cels):
            if c is None:
                continue
            d = layer.drawings[c]
            if proposal:
                d = d.proposal
            if d is None or d.is_empty():
                continue
            if c in shown:
                body = struct.pack("<HhhBHh5xH", ai, d.x, d.y, 255, CEL_LINKED, 0, shown[c])
            else:
                shown[c] = f
                body = (struct.pack("<HhhBHh5xHH", ai, d.x, d.y, 255, CEL_COMPRESSED, 0, d.w, d.h)
                        + zlib.compress(d.rgba, 6))
            frame_chunks[f].append(_chunk(CHUNK_CEL, body))

    frames = []
    for f, chunks in enumerate(frame_chunks):
        body = b"".join(chunks)
        frames.append(struct.pack("<IHHH2xI", 16 + len(body), FRAME_MAGIC, min(len(chunks), 0xFFFF),
                                  durations[f], len(chunks)) + body)
    size = 128 + sum(len(f) for f in frames)
    header = struct.pack("<IHHHHHIHIIB3xHBBhhHH84x", size, HEADER_MAGIC, nframes, width, height, 32,
                         1, durations[0], 0, 0, 0, min(len(palette.colors), 0xFFFF), 1, 1, 0, 0, 16, 16)
    return header + b"".join(frames), warnings


def write(sprite, path, palette):
    """Save `sprite` as an RGBA-mode .aseprite file (atomic). Returns a list of warnings."""
    data, warnings = encode(sprite, palette)
    tqsprite.atomic_write(path, data)
    return warnings
