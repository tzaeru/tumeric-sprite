"""Game export: PNG sheets, SpriteFrames .tres and an optional .tscn for Godot 4.

A sprite exports as one unit (mode "sprite": every exported layer flattened) or one unit per exported
layer (mode "layers"). Each unit becomes `<unit>.png` (unique frames packed in a grid) and
`<unit>.tres` (a SpriteFrames whose frames are AtlasTextures into that sheet). A whole sprite's two
files go straight into the export folder `<dir>`; a room's layer files go into `<dir>/<name>/`, a
folder named after the sprite, so that only its scenes sit in `<dir>` itself. The text matches what
Godot 4.8 writes itself, so a resave in the editor changes nothing.

Everything written carries a marker (PNG tEXt Software, resource metadata/generator) and a file
without it is never overwritten. It also carries a hash of its own content (PNG tEXt Hash over the
image chunks, metadata/generator_hash over the text), so a file someone changed after the export, for
example in Godot, is not overwritten either: it is left as it is (with what depends on it) and the
rest is exported, until the user asks to regenerate it. The output depends only on the sprite and on
UIDs that already exist on disk, so re-exporting an unchanged sprite produces byte-identical files.

With a scene, sprite mode writes `<name>.tscn` with the origin at the feet (bottom centre); layers
mode writes `<name>.tscn` with the layers behind the characters and, when some layers are marked
`front`, `<name>-front.tscn` with those (it goes after the player node in a room). Scenes are
always in `<dir>` itself.

Special values (specials.py) go into the text of the sheet, for the cell of each frame that has them,
and into the SpriteFrames, where a running game can read them (Godot's import drops a PNG's text):
metadata/specials = {animation: {frame: [{"key", "value"?, "x", "y"}]}}, x and y in pixels of the frame,
only for frames that have some. Neither is written for a sprite without them.

Color variants (Sprite.variants) export too: each as the files of the sprite under the name
`<name>@<variant>` (`<name>@<variant>.png`, `.tres`, `.tscn`; a room's `<name>@<variant>/` folder
and scenes), beside the base's, with the palette colors of its map swapped. The scene's root node
is called `<name>_<variant>`, as Godot allows no @ in node names.

A room's Light layer (Layer.light) exports as `<name>/light.png`, beside the room's layer files: its
first frame, white where drawn, with the drawing's alpha. In a project with rooms the room scene's
root takes it as the property the project names (scenes.add_to_room), and a mood keeps the colors
where it is lit.

Layer files used to be written flat into `<dir>`. An export finds such a file of its own sprite
where its new place is still empty and moves it there (with Godot's .import), so it keeps its UID.
"""
import glob
import hashlib
import os
import re
import secrets
import struct

from . import gpl, png, project, specials
from .tqsprite import (NAME_RE, atomic_write, blit, frame_image, layer_frame_image, path_problem, slugify,
                       variant_lut)

GENERATOR = "tumeric-sprite-editor"  # ownership marker in everything the export writes
UID_ALPHABET = "abcdefghijklmnopqrstuvwxy012345678"  # Godot's base 34: a..y = 0..24, 0..8 = 25..33
SHEET_MAX = 4096        # sheets wrap to a new row before this width
GODOT_TEXTURE_MAX = 16384
_ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789"
_MARKER_RE = re.compile(r'^metadata/generator = "' + re.escape(GENERATOR) + '"$', re.M)
_SOURCE_RE = re.compile(r'^metadata/source = "((?:[^"\\]|\\.)*)"$', re.M)
_HASH_LINE = 'metadata/generator_hash = "{}"'
_HASH_RE = re.compile(r'^metadata/generator_hash = "([0-9a-f]*)"\n', re.M)
# Godot adds these (once the PNG is imported) or drops them (a save without the editor's UID cache)
# on an otherwise identical resave, so the hash leaves them out.
_UID_ATTR_RE = re.compile(r'^(\[(?:gd_resource|gd_scene|ext_resource)\b[^\n]*?) uid="uid://[a-y0-8]+"', re.M)
_HEADER_UID_RE = re.compile(r'^\[gd_(?:resource|scene)\b[^\]\n]*\buid="(uid://[a-y0-8]+)"')
_NODE_BAD = re.compile(r'[.:@/"%]')
VARIANT_SEP = "@"  # <name>@<variant>: a color variant's files
LIGHT_FILE = "light.png"  # a room's light mask, in the room's folder
_FOLDER_RE = re.compile(r"^[a-z0-9_-]+(?:@[a-z0-9_-]+)?$")  # a room's (or a room variant's) folder
_F32 = struct.Struct("<f")


class ExportError(Exception):
    pass


class ExportResult:
    def __init__(self, files, warnings, stale=(), edited=()):
        self.files = files  # res:// paths of every output, written or already up to date
        self.warnings = warnings
        self.stale = list(stale)  # res paths an earlier export of this sprite wrote and this one did not
        # [{"file": res path, "also": [res paths left as they are with it]}]: outputs edited in Godot
        # and left as they are; export(regenerate=) overwrites them.
        self.edited = list(edited)

    def to_json(self):
        return {"files": self.files, "warnings": self.warnings, "error": None, "stale": self.stale,
                "edited": self.edited}


# ---------------------------------------------------------------- UIDs and paths

def uid_to_text(n):
    if not 0 < n < 1 << 63:
        raise ValueError(f"UID out of range: {n}")
    digits = []
    while n:
        n, r = divmod(n, 34)
        digits.append(UID_ALPHABET[r])
    return "uid://" + "".join(reversed(digits))


def uid_from_text(text):
    """The integer behind 'uid://...', or None when it is not a valid UID."""
    if not isinstance(text, str) or not text.startswith("uid://") or len(text) == 6:
        return None
    n = 0
    for c in text[6:]:
        i = UID_ALPHABET.find(c)
        if i < 0:
            return None
        n = n * 34 + i
    return n if 0 < n < 1 << 63 else None


def new_uid():
    """A fresh random UID in Godot's text form."""
    n = 0
    while not n:
        n = secrets.randbits(63)
    return uid_to_text(n)


def res_path(path, project_root):
    """'res://...' for a file inside the project (symlinks resolved)."""
    root = os.path.realpath(project_root)
    rel = os.path.relpath(os.path.realpath(path), root)
    if rel == os.curdir or rel == os.pardir or rel.startswith(os.pardir + os.sep) or os.path.isabs(rel):
        raise ExportError(f"{path} is not inside the Godot project at {project_root}")
    return "res://" + rel.replace(os.sep, "/")


def import_uid(png_path):
    """The UID Godot gave an imported file ([remap] uid= in its .import), or None."""
    try:
        with open(png_path + ".import", encoding="utf-8") as f:
            text = f.read()
    except (OSError, UnicodeDecodeError):
        return None
    section = None
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("[") and s.endswith("]"):
            section = s[1:-1]
        elif section == "remap" and s.startswith("uid="):
            uid = s[4:].strip().strip('"')
            return uid if uid_from_text(uid) else None
    return None


def resource_uid(text):
    """The uid in a .tres/.tscn header line, or None."""
    m = _HEADER_UID_RE.match(text)
    return m.group(1) if m and uid_from_text(m.group(1)) else None


def _keep_uid(path):
    """The uid of the .tres/.tscn at path, so a re-export keeps it; a new one if there is none."""
    data = _read(path)
    return (resource_uid(data.decode("utf-8", "replace")) if data else None) or new_uid()


# ---------------------------------------------------------------- ownership

def _read(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError:
        return None


def _text_hash(text):
    """Hash of our .tres/.tscn text without its generator_hash line and the uids Godot adds or drops."""
    canon = _UID_ATTR_RE.sub(r"\1", _HASH_RE.sub("", text))
    return hashlib.sha1(canon.encode("utf-8")).hexdigest()[:16]


def _stamp(text):
    """Fill in the empty generator_hash line of generated text."""
    return text.replace(_HASH_LINE.format(""), _HASH_LINE.format(_text_hash(text)), 1)


def owner_info(path):
    """(ours, source res path or None, edited) for an existing output file; edited means it is ours
    but changed since an export wrote it. (False, None, False) if unreadable."""
    data = _read(path)
    if data is None:
        return False, None, False
    if path.endswith(".png"):
        try:
            text = png.read_text(data)
            edited = text.get("Hash") != png.image_hash(data)
        except (ValueError, struct.error):
            return False, None, False
        return text.get("Software") == GENERATOR, text.get("Source"), edited
    text = data.decode("utf-8", "replace")
    if not _MARKER_RE.search(text):
        return False, None, False
    m, h = _SOURCE_RE.search(text), _HASH_RE.search(text)
    return True, _unescape(m.group(1)) if m else None, not h or h.group(1) != _text_hash(text)


def _source_exists(src, root):
    """Whether the sprite file a res:// source names exists; PNG text turns non-latin-1 characters
    into '?', which then matches any character."""
    if not src.startswith("res://"):
        return False
    path = os.path.join(root, *src[6:].split("/"))
    if os.path.isfile(path):
        return True
    return "?" in src and any(os.path.isfile(p) for p in glob.glob(glob.escape(path).replace("[?]", "?")))


# ---------------------------------------------------------------- text helpers

def same_source(a, b):
    """Compare source paths; PNG tEXt is latin-1, so other characters come back as '?'."""
    return a is not None and a.encode("latin-1", "replace") == b.encode("latin-1", "replace")


def _esc(s):
    return str(s).replace("\\", "\\\\").replace('"', '\\"')


def _unescape(s):
    return re.sub(r"\\(.)", r"\1", s)


def _f64(v):
    """A double the way Godot writes it: shortest round-trip digits, always with a '.'."""
    s = repr(float(v))
    return s if ("." in s or "e" in s or "n" in s) else s + ".0"


def _f32(v):
    """A 32-bit float (SpriteFrames frame duration) the way Godot writes it: shortest digits that
    read back to the same float32."""
    v32 = _F32.unpack(_F32.pack(v))[0]
    for digits in range(1, 10):
        s = "%.*g" % (digits, v32)
        if _F32.unpack(_F32.pack(float(s)))[0] == v32:
            break
    return _f64(float(s))


def _short_id(text):
    """Five stable characters for ext_resource ids (Godot uses five random ones)."""
    n = int.from_bytes(hashlib.sha1(text.encode("utf-8")).digest()[:8], "big")
    out = []
    for _ in range(5):
        n, r = divmod(n, len(_ID_CHARS))
        out.append(_ID_CHARS[r])
    return "".join(out)


def _node_id(scene_res, node_path):
    """A stable unique_id for a scene node (Godot 4.6+ writes one per node)."""
    n = int.from_bytes(hashlib.sha1(f"{scene_res}::{node_path}".encode("utf-8")).digest()[:4], "big")
    return (n & 0x7FFFFFFF) or 1


def _dict(pairs):
    return "{\n" + ",\n".join(f'"{k}": {v}' for k, v in pairs) + "\n}"


# ---------------------------------------------------------------- planning

def export_name(sprite, source_path):
    """export.name, or the source file name slugified when it is empty."""
    return sprite.export["name"] or slugify(os.path.splitext(os.path.basename(source_path))[0], "sprite")


def editions(sprite, name):
    """[(export name, variant or None)]: the sprite itself, then each color variant as `<name>@<variant>`."""
    return [(name, None)] + [(f"{name}{VARIANT_SEP}{v['name']}", v) for v in sprite.variants]


def units(sprite, name):
    """[(unit, [layer indices], layer index or None)] in layer order, bottom first. A unit is the
    path of its .png and .tres inside the export folder, without the extension: `<name>` for a
    whole sprite, `<name>/<name>-<layer>` for each layer of a room."""
    layers = sprite.exported_layers()
    if not layers:
        raise ExportError("nothing to export: every layer is a guide layer or left out of the export")
    if sprite.export["mode"] == "sprite":
        return [(name, layers, None)]
    out, seen = [], {}
    for i in layers:
        layer_name = sprite.layers[i].name
        stem = f"{name}-{slugify(layer_name)}"
        if stem in seen:
            raise ExportError(f"layers '{seen[stem]}' and '{layer_name}' would both export as "
                              f"{stem}; rename one of them")
        seen[stem] = layer_name
        out.append((f"{name}/{stem}", [i], i))
    return out


def animations(sprite):
    """[(name, [frame index, ...], loop)]: one per tag, or 'default' with every frame."""
    if not sprite.tags:
        return [("default", list(range(len(sprite.frames))), True)]
    out = []
    for t in sprite.tags:
        seq = list(range(t.from_, t.to + 1))
        if t.direction == "reverse":
            seq.reverse()
        elif t.direction == "pingpong":
            seq += seq[-2:0:-1]  # f..t, then t-1..f+1 (as Aseprite Wizard does)
        out.append((t.name, seq, bool(t.loop)))
    return out


def _cells(sprite, layer_ids, cache, lut=None):
    """Unique frames of a unit and the cell each frame shows: (images, their special values, frame ->
    cell), with the colors of lut (see recolor) swapped. Frames that look the same but have other
    special values are not the same."""
    by_cels, by_image, images, values, frame_cell = {}, {}, [], [], []
    for f in range(len(sprite.frames)):
        key = tuple(sprite.layers[i].cels[f] for i in layer_ids)
        c = by_cels.get(key)
        if c is None:
            if len(layer_ids) == 1:
                img = layer_frame_image(sprite, layer_ids[0], f, cache, lut=lut)
            else:
                img = frame_image(sprite, f, layer_ids, cache, lut)
            here = specials.of_layers(sprite, layer_ids, f)
            c = by_image.get((img, here))
            if c is None:
                c = by_image[img, here] = len(images)
                images.append(img)
                values.append(here)
            by_cels[key] = c
        frame_cell.append(c)
    return images, values, frame_cell


def _pack(images, w, h):
    """Grid sheet, left to right then top to bottom: (sheet w, sheet h, rgba, [(x, y)] per cell)."""
    n = len(images)
    cols = min(n, max(1, SHEET_MAX // w))
    if -(-n // cols) * h > GODOT_TEXTURE_MAX:  # too tall for Godot: use wider rows, up to its limit
        cols = min(n, max(cols, min(-(-n // max(1, GODOT_TEXTURE_MAX // h)), GODOT_TEXTURE_MAX // w)))
    rows = -(-n // cols)
    sw, sh = cols * w, rows * h
    spots = [((i % cols) * w, (i // cols) * h) for i in range(n)]
    if cols == 1:
        return sw, sh, b"".join(images), spots
    sheet = bytearray(sw * sh * 4)
    for img, (cx, cy) in zip(images, spots):
        blit(sheet, sw, cx, cy, img, w, h)
    return sw, sh, bytes(sheet), spots


def _specials_meta(anims, frame_cell, values):
    """The metadata/specials line of a SpriteFrames as a list of lines (see the top of this file).
    Keys are sorted, as Godot writes them."""
    def entry(x, y, key, value):
        text = f'"{_esc(value)}"' if isinstance(value, str) else _f64(value) if isinstance(value, float) else str(value)
        return _dict([("key", f'"{_esc(key)}"')] + ([] if value is None else [("value", text)]) + [("x", x), ("y", y)])

    out = []
    for name, seq, _ in sorted(anims):
        frames = [f"{i}: [{', '.join(entry(*e) for e in values[frame_cell[f]])}]" for i, f in enumerate(seq)
                  if values[frame_cell[f]]]
        if frames:
            out.append(f'"{_esc(name)}": {{\n' + ",\n".join(frames) + "\n}")
    return ["metadata/specials = {\n" + ",\n".join(out) + "\n}"] if out else []


def _tres(uid, png_res, png_uid, spots, w, h, frame_cell, anims, durations, source_res, values):
    ext_id = "1_" + _short_id(png_res)
    uid_attr = f' uid="{png_uid}"' if png_uid else ""
    out = [f'[gd_resource type="SpriteFrames" format=3 uid="{uid}"]', "",
           f'[ext_resource type="Texture2D"{uid_attr} path="{_esc(png_res)}" id="{ext_id}"]', ""]
    anims = sorted(anims, key=lambda a: a[0])  # Godot saves animations sorted by name
    used = []
    for _, seq, _ in anims:
        for f in seq:
            if frame_cell[f] not in used:
                used.append(frame_cell[f])
    for c in used:  # sub-resources in order of first use, like Godot
        x, y = spots[c]
        out += [f'[sub_resource type="AtlasTexture" id="AtlasTexture_{c}"]',
                f'atlas = ExtResource("{ext_id}")',
                f"region = Rect2({x}, {y}, {w}, {h})", ""]
    texts = []
    for name, seq, loop in anims:
        base = min(durations[f] for f in seq)
        frames = ", ".join(_dict([("duration", _f32(durations[f] / base)),
                                  ("texture", f'SubResource("AtlasTexture_{frame_cell[f]}")')])
                           for f in seq)
        texts.append(_dict([("frames", f"[{frames}]"), ("loop", "1" if loop else "0"),
                            ("name", f'&"{_esc(name)}"'), ("speed", _f64(1000 / base))]))
    out += ["[resource]", "animations = [" + ", ".join(texts) + "]", *_specials_meta(anims, frame_cell, values),
            f'metadata/generator = "{GENERATOR}"', f'metadata/source = "{_esc(source_res)}"',
            _HASH_LINE.format("")]
    return _stamp("\n".join(out) + "\n")


def _node_name(name, taken):
    s = _NODE_BAD.sub("_", name).strip() or "Layer"
    out, n = s, 2
    while out in taken:
        out, n = f"{s} {n}", n + 1
    taken.add(out)
    return out


def _tscn(uid, scene_res, root_name, children, source_res, size=None):
    """children: [(node name, tres res path, tres uid, first animation)]. size (w, h): put the
    origin at the feet, i.e. the bottom centre (sprite mode); None keeps it top-left."""
    out = [f'[gd_scene format=3 uid="{uid}"]', ""]
    ids = []
    for i, (_, tres_res, tres_uid, _) in enumerate(children, 1):
        ids.append(f"{i}_{_short_id(tres_res)}")
        out.append(f'[ext_resource type="SpriteFrames" uid="{tres_uid}" path="{_esc(tres_res)}" '
                   f'id="{ids[-1]}"]')
    if ids:
        out.append("")
    out += [f'[node name="{_esc(root_name)}" type="Node2D" unique_id={_node_id(scene_res, ".")}]',
            f'metadata/generator = "{GENERATOR}"', f'metadata/source = "{_esc(source_res)}"',
            _HASH_LINE.format("")]
    for ext_id, (node, _, _, anim) in zip(ids, children):
        out += ["", f'[node name="{_esc(node)}" type="AnimatedSprite2D" parent="." '
                    f'unique_id={_node_id(scene_res, node)}]',
                f'sprite_frames = ExtResource("{ext_id}")']
        if anim != "default":  # Godot leaves out properties at their default value
            out.append(f'animation = &"{_esc(anim)}"')
        out += [f'autoplay = "{_esc(anim)}"', "centered = false"]
        if size:
            out.append(f"offset = Vector2({-(size[0] // 2)}, {-size[1]})")
    return _stamp("\n".join(out) + "\n")


def _has_animation(path, name):
    """Whether the SpriteFrames text at path has an animation called name."""
    data = _read(path)
    return data is not None and f'"name": &"{_esc(name)}"' in data.decode("utf-8", "replace")


# ---------------------------------------------------------------- export

def export_folder(project_root, rel_dir):
    """(absolute folder, res path) for an export folder; ExportError if the editor must not write
    there. The rules are those of API paths, checked before and after resolving symlinks."""
    root = os.path.realpath(project_root)
    skip = project.load(root).skip
    rel_dir = rel_dir.strip().strip("/")
    problem = path_problem(rel_dir, skip) or ("must be a folder inside the project" if "\\" in rel_dir else None)
    if not problem:
        full = os.path.realpath(os.path.join(root, *rel_dir.split("/")))
        if not full.startswith(root + os.sep):
            problem = "is not inside the project"
        else:
            problem = path_problem(os.path.relpath(full, root).replace(os.sep, "/"), skip)
    if problem:
        raise ExportError(f"export folder {rel_dir} {problem}")
    if os.path.exists(full) and not os.path.isdir(full):
        raise ExportError(f"export folder {rel_dir} is a file")
    return full, res_path(full, root)


def scene_names(sprite, name):
    """[(scene name, front)]: the .tscn files a sprite with export.scene writes."""
    if not sprite.export["scene"]:
        return []
    out = [(name, False)]
    if sprite.export["mode"] == "layers" and any(sprite.layers[i].front for i in sprite.exported_layers()):
        out.append((name + "-front", True))
    return out


def light_unit(sprite, name):
    """The light mask's path in the export folder (`<name>/light.png`), or None: only a room (layers
    mode) with a Light layer has one."""
    if sprite.export["mode"] != "layers" or sprite.light_layer() is None:
        return None
    return f"{name}/{LIGHT_FILE}"


def light_image(sprite):
    """The light mask's RGBA: the Light layer's first frame (without its proposal), white with the
    drawing's alpha, clear where nothing is drawn."""
    img = layer_frame_image(sprite, sprite.light_layer(), 0, proposal=False)
    alpha = img[3::4]
    white = alpha.translate(bytes([0] + [255] * 255))
    out = bytearray(len(img))
    out[0::4], out[1::4], out[2::4], out[3::4] = white, white, white, alpha
    return bytes(out)


def _target(sprite, source_path, root):
    """(export name, absolute folder, dir res path); ExportError for a bad name or folder, or two
    color variants whose scenes would be one file (`red`'s front scene and `red-front`'s own)."""
    name = export_name(sprite, source_path)
    if not NAME_RE.match(name):
        raise ExportError(f"export name '{name}' may only contain a-z, 0-9, '-' and '_'")
    written = {}  # scene name -> the variant that writes it
    for edition, v in editions(sprite, name):
        for scene_name, _ in scene_names(sprite, edition):
            if scene_name in written:
                raise ExportError(f"color variants '{written[scene_name]}' and '{v['name']}' would both write "
                                  f"{scene_name}.tscn; rename one of them")
            written[scene_name] = v["name"] if v else None
    return (name, *export_folder(root, sprite.export["dir"]))


def output_paths(sprite, source_path, project_root):
    """(folder, dir res path, [res paths]) of what export() writes, without writing anything.
    Raises ExportError like export() for a bad name, folder or layer set."""
    name, folder, dir_res = _target(sprite, source_path, os.path.realpath(project_root))
    files = []
    for edition, _ in editions(sprite, name):
        for unit, _, _ in units(sprite, edition):
            files += [f"{dir_res}/{unit}.png", f"{dir_res}/{unit}.tres"]
        files += [f"{dir_res}/{n}.tscn" for n, _ in scene_names(sprite, edition)]
    light = light_unit(sprite, name)
    if light:
        files.append(f"{dir_res}/{light}")
    return folder, dir_res, files


def _luts(sprite, root):
    """({variant name: lut} for recolor, warnings) from the sprite's palette (the project's file, or
    the bundled palette for the default name without one); ExportError when the sprite has variants
    and its palette cannot be read."""
    if not sprite.variants:
        return {}, []
    rel = sprite.palette
    path = os.path.realpath(os.path.join(root, *rel.split("/")))
    if path_problem(rel, project.load(root).skip) or not path.startswith(root + os.sep):
        path = None
    path = project.palette_path(path, rel)
    if not path or not os.path.isfile(path):
        raise ExportError(f"the color variants need the palette {rel}, which is not in the project")
    try:
        colors = gpl.load_gpl(path).colors
    except (OSError, ValueError) as e:
        raise ExportError(f"the color variants need the palette {rel}, which could not be read: {e}") from None
    luts, warnings = {}, []
    for v in sprite.variants:
        luts[v["name"]], missing = variant_lut(v, colors)
        if missing:
            warnings.append(f"color variant {v['name']}: {rel} has no color {', '.join(map(str, sorted(set(missing))))}; "
                            "those colors stay as they are")
    return luts, warnings


def export(sprite, source_path, project_root, previous_dir=None, regenerate=(), renamed_from=None):
    """Write the game files for a saved sprite. Returns ExportResult; raises ExportError (and then
    writes nothing) when an output would overwrite a file this exporter did not create or one
    exported from another sprite that still exists. A file edited after the export wrote it (in
    Godot, say) is left as it is, with the files that cannot be written consistently without it,
    unless its res path is in `regenerate`: then it is overwritten (keeping its UID).
    A room layer's file that an earlier export wrote flat into the export folder is first moved
    into the room's folder (see _flat_file), edited or not: a move changes nothing in the file.
    `previous_dir` (the export folder before this save) is also searched for outputs this sprite
    no longer writes. `renamed_from`: the source file this sprite was renamed from (deleted by
    now); taking over its files is expected, so it gives no warning."""
    root = os.path.realpath(project_root)
    source_res = res_path(source_path, root)
    renamed_res = res_path(renamed_from, root) if renamed_from else None
    name, folder, dir_res = _target(sprite, source_path, root)

    luts, warnings = _luts(sprite, root)
    plans = [(edition, luts.get(v["name"]) if v else None, units(sprite, edition))
             for edition, v in editions(sprite, name)]
    anims = animations(sprite)
    w, h = sprite.width, sprite.height
    outputs = []
    pairs = []  # (png path, tres path) per unit: a SpriteFrames only fits its own sheet
    moves = {}  # target path -> where that file is now (flat in the export folder)

    for sub in {os.path.dirname(unit) for _, _, plan in plans for unit, _, _ in plan} - {""}:
        path = os.path.join(folder, sub)  # a room's own folder: a real one, or not there yet
        if os.path.lexists(path) and (os.path.islink(path) or not os.path.isdir(path)):
            raise ExportError(f"{dir_res}/{sub} is not a folder, and this sprite's layer files go into a "
                              "folder of that name. Change the export name or folder, or delete it.")

    def target(file_name):
        path = os.path.join(folder, *file_name.split("/"))
        if os.path.isdir(path):
            raise ExportError(f"{dir_res}/{file_name} is a folder")
        old = _flat_file(folder, path, source_res, renamed_res, root)
        if old:
            moves[path] = old
        return path

    scenes = []  # (scene path, [tres paths of its children])
    size = (w, h) if sprite.export["mode"] == "sprite" else None
    for edition, lut, plan in plans:  # the sprite, then each color variant
        children, cache = [], {}
        for unit, layer_ids, layer_index in plan:
            images, values, frame_cell = _cells(sprite, layer_ids, cache, lut)
            sw, sh, sheet, spots = _pack(images, w, h)
            if max(sw, sh) > GODOT_TEXTURE_MAX:
                warnings.append(f"{unit}.png is {sw}x{sh} px; Godot cannot import textures over "
                                f"{GODOT_TEXTURE_MAX} px")
            png_path, tres_path = target(unit + ".png"), target(unit + ".tres")
            png_res, tres_res = f"{dir_res}/{unit}.png", f"{dir_res}/{unit}.tres"
            tres_uid = _keep_uid(moves.get(tres_path, tres_path))
            text = {"Software": GENERATOR, "Source": source_res, **specials.png_text(specials.placed(values, spots))}
            png_data = png.encode_rgba(sw, sh, sheet, text, "Hash")
            tres_text = _tres(tres_uid, png_res, import_uid(moves.get(png_path, png_path)), spots, w, h,
                              frame_cell, anims, sprite.frames, source_res, values)
            outputs += [(png_path, png_res, png_data), (tres_path, tres_res, tres_text.encode("utf-8"))]
            pairs.append((png_path, tres_path))
            node = "AnimatedSprite2D" if layer_index is None else sprite.layers[layer_index].name
            front = layer_index is not None and sprite.layers[layer_index].front
            children.append((node, tres_res, tres_uid, anims[0][0], front, tres_path))

        for scene_name, front in scene_names(sprite, edition):
            scene_path, scene_res = target(scene_name + ".tscn"), f"{dir_res}/{scene_name}.tscn"
            kids, taken = [c for c in children if c[4] == front], set()
            text = _tscn(_keep_uid(scene_path), scene_res, _NODE_BAD.sub("_", scene_name),
                         [(_node_name(n, taken), tres_res, uid, anim) for n, tres_res, uid, anim, _, _ in kids],
                         source_res, size)
            outputs.append((scene_path, scene_res, text.encode("utf-8")))
            scenes.append((scene_path, [c[5] for c in kids]))

    light = light_unit(sprite, name)
    if light:
        outputs.append((target(light), f"{dir_res}/{light}",
                        png.encode_rgba(w, h, light_image(sprite), {"Software": GENERATOR, "Source": source_res}, "Hash")))
    elif sprite.light_layer() is not None:
        warnings.append("the Light layer is exported only for a room: set Game export… to one file per layer")

    res_of = {p: res for p, res, _ in outputs}
    unknown = set(regenerate) - set(res_of.values())
    if unknown:
        raise ExportError(f"{', '.join(sorted(unknown))}: not a file this sprite exports to "
                          f"{dir_res} (save the sprite first if you just changed its export settings)")

    # Ownership guard: check every target, any file whose name differs from it only in case and
    # the file that is about to move there, before writing or moving any.
    listing = {}  # folder -> its entries
    foreign, edited, taken = [], {}, {}
    for path, res, _ in outputs:
        there, base = os.path.split(path)
        there_res = res.rsplit("/", 1)[0]
        if there not in listing:
            try:
                listing[there] = os.listdir(there)
            except OSError:
                listing[there] = []
        found = [(os.path.join(there, n), f"{there_res}/{n}", n) for n in listing[there]
                 if n.casefold() == base.casefold()]
        if path in moves:
            found.append((moves[path], f"{dir_res}/{base}", base))
        for file, other, n in found:
            ours, src, was_edited = owner_info(file)
            if not ours:
                foreign.append(other if n == base else f"{other} (the same name in other case)")
            elif was_edited and res not in regenerate:
                edited[path] = res if file == moves.get(path) else other
            elif src and not same_source(src, source_res):
                if _source_exists(src, root):
                    taken.setdefault(src, []).append(other)
                elif not (renamed_res and same_source(src, renamed_res)):
                    warnings.append(f"{other} was exported from {src}, which no longer exists, and is "
                                    "now replaced by this sprite's export")
    problems = []
    if foreign:
        problems.append("not overwriting files the sprite editor did not create: " + ", ".join(foreign)
                        + ". Change the export name or folder, or delete those files.")
    for src, files in taken.items():
        problems.append(f"{', '.join(files)} belong to another sprite, {src}. Give one of the two sprites "
                        "another export name, or delete those files if that sprite no longer uses them.")
    if problems:
        raise ExportError(" ".join(problems))

    for path, old in moves.items():  # with Godot's .import, which holds a sheet's UID
        os.makedirs(os.path.dirname(path), exist_ok=True)
        for side in side_files(old):
            os.replace(side, path + side[len(old):])
        os.replace(old, path)
    if moves:
        warnings.append(f"moved {len(moves)} layer file{'s' if len(moves) != 1 else ''} from {dir_res}/ into "
                        f"{dir_res}/{name}/, where a room's layer files go now; they keep their UIDs")

    # Edited files stay as they are, and so does what cannot be written consistently without them:
    # the other half of a sheet + SpriteFrames pair, and a scene that would play an animation an
    # edited SpriteFrames does not have.
    because = {p: p for p in edited}  # skipped path -> the edited file it is left for
    for png_path, tres_path in pairs:
        cause = because.get(png_path) or because.get(tres_path)
        if cause:
            because.setdefault(png_path, cause)
            because.setdefault(tres_path, cause)
    for scene_path, tres_paths in scenes:
        if scene_path in because:
            continue
        for tp in tres_paths:
            if tp in because and not _has_animation(tp, anims[0][0]):
                because[scene_path] = because[tp]
                break
    edited_list = [{"file": edited[p], "also": [res_of[q] for q in because if because[q] == p and q != p]}
                   for p in edited]

    for path, _, data in outputs:
        if path not in because and _read(path) != data:  # unchanged files stay, so Godot does not reimport
            atomic_write(path, data)

    current = {p for p, _, _ in outputs}
    stale = stale_outputs(folder, dir_res, source_res, current)
    if previous_dir is not None:
        try:
            old, old_res = export_folder(root, previous_dir)
        except ExportError:
            old = None
        if old and old != folder:
            stale += [s for s in stale_outputs(old, old_res, source_res, current) if s not in stale]
    return ExportResult([res for p, res, _ in outputs if p not in because], warnings, stale, edited_list)


def side_files(path):
    """Godot's files next to a game file: its .import (PNGs) or .uid."""
    return [p for p in (path + ".import", path + ".uid") if os.path.isfile(p)]


def _flat_file(folder, path, source_res, renamed_res, root):
    """The file that an export moves to `path`, a room layer's file in the room's own folder that
    is not there yet: the file of that name flat in the export folder, where exports wrote layer
    files before rooms had folders. It has to be this sprite's own by the rules of a file found at
    `path` itself: written by the export, from this sprite, from the one it was renamed from or
    from one that no longer exists. None when there is nothing to move."""
    old = os.path.join(folder, os.path.basename(path))
    if old == path or os.path.lexists(path) or os.path.islink(old) or not os.path.isfile(old):
        return None
    ours, src, _ = owner_info(old)
    if not ours or not src:
        return None
    mine = same_source(src, source_res) or (renamed_res and same_source(src, renamed_res))
    return old if mine or not _source_exists(src, root) else None


def own_outputs(folder, dir_res, source_res, rooms=True):
    """[(path, res path)] of the files an export of the sprite source_res wrote into folder and,
    with rooms, into the rooms' folders in it (one level down, named like an export name or a
    variant's, `<name>@<variant>`)."""
    try:
        names = sorted(os.listdir(folder))
    except OSError:
        return []
    out, subs = [], []
    for n in names:
        path = os.path.join(folder, n)
        if rooms and _FOLDER_RE.match(n) and os.path.isdir(path) and not os.path.islink(path):
            subs.append(n)
        if not n.endswith((".png", ".tres", ".tscn")) or not os.path.isfile(path):
            continue
        ours, src, _ = owner_info(path)
        if ours and same_source(src, source_res):
            out.append((path, f"{dir_res}/{n}"))
    for n in subs:
        out += own_outputs(os.path.join(folder, n), f"{dir_res}/{n}", source_res, rooms=False)
    return out


def stale_outputs(folder, dir_res, source_res, current):
    """res paths of the files in folder (and the rooms' folders in it) that an earlier export of
    this sprite wrote but this one did not (current: the paths it writes)."""
    return [res for path, res in own_outputs(folder, dir_res, source_res) if path not in current]
