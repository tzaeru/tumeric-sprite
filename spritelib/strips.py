"""Strips: sprites as plain PNGs, for a game that reads its pictures itself.

    bat@4.png         four frames of `bat` side by side; one frame is just bat.png
    bat@4.glow.png    of the same size: what shines by itself, for the frames above (only if anything does)

read() opens such a pair as a sprite: a layer with the picture and, from the glow, a Glow layer
(tqsprite.Layer.glow). export() writes it again (export mode "strip"), straight to where the game
reads it. Off unless the project's settings turn it on (`strips`, project.py); what an export writes
depends only on the sprite and the files on disk, as godot.py's does.

A game looks a strip up by its name, so there is one strip of each name: when the number of frames
changes, the old one goes as the new one comes, and so does a glow with nothing in it any more.

Whose a file is is told by the marks of godot.py: every PNG written here says so, names its sprite
and holds a hash of its picture. A PNG without them, or changed since by another program, is
somebody's work: export() writes nothing then and lists such files (`foreign`) until it is asked with
replace=True, and even then keeps a copy of each picture that goes, in keep_dir. One that shows
exactly what the sprite makes is no reason to ask: it is left as it is. The files of another sprite
that still exists are never replaced.

Special values (specials.py) are in the text of the picture, those drawn on a Glow layer too: a game
finds all of a sprite's in one file. read() takes them back.

A color variant's strips are called `<name>-<variant>`: after an @ only the number of frames goes.
"""
import hashlib
import os
import re
import struct

from . import godot, images, png, project, specials
from .godot import ExportError
from .tqsprite import (MAX_FRAMES, MAX_SIZE, NAME_RE, Drawing, Layer, Sprite, SpriteError, atomic_write, blit, clean,
                       cut, frame_image, normalize, slugify)

MODE = "strip"
GLOW = ".glow"
VARIANT_SEP = "-"
_NAME = re.compile(r"^(.+?)(?:@([0-9]{1,9}))?(\.glow)?\.png$")


def parse_name(file_name):
    """(name, frames, whether it is the glow) of a strip's file name, or None for another file."""
    m = _NAME.match(file_name)
    return (m.group(1), max(1, int(m.group(2) or 1)), bool(m.group(3))) if m else None


def file_name(name, frames, glow=False):
    return name + (f"@{frames}" if frames > 1 else "") + (GLOW if glow else "") + ".png"


def of_name(folder, name):
    """The files in folder that are strips called name, glows included, sorted."""
    try:
        listing = sorted(os.listdir(folder))
    except OSError:
        return []
    return [f for f in listing if (parse_name(f) or ("",))[0] == name and os.path.isfile(os.path.join(folder, f))]


def color_file(path):
    """The strip with the picture for the PNG at path, which may be its glow, or which may have
    been one with another number of frames by now. None when the folder has none of that name."""
    folder, base = os.path.split(path)
    name, frames, _ = parse_name(base)
    here = [f for f in of_name(folder, name) if not parse_name(f)[2]]
    exact = file_name(name, frames)
    found = base if base in here else exact if exact in here else here[0] if here else None
    return os.path.join(folder, found) if found else None


# ---------------------------------------------------------------- a strip as a sprite

def read(path, palette, snap=False, duration=None):
    """(Sprite, warnings, notes) of the strip at path (the picture, not the glow). Its pixels are
    what the file has, so writing them again changes nothing; with snap they become colors of the
    palette. notes: what snap would change or has changed, or None: {"remapped": pixels of colors
    the palette does not have, "colors": those colors as #rrggbb}."""
    folder, base = os.path.split(path)
    name, frames, _ = parse_name(base)
    if frames > MAX_FRAMES:
        raise SpriteError(f"{base} has more than {MAX_FRAMES} frames")
    width, height, rgba, text = _picture(path, frames)
    if width % frames:
        raise SpriteError(f"{base} is {width} pixels wide, which {frames} frames do not divide evenly")
    values, warnings = specials.from_png_text(text, width, height)
    snapper = images.Snapper(palette)
    notes = {"remapped": 0, "colors": set()}

    def layer(title, pixels, **props):
        snapped, found = snapper.snap(pixels)
        notes["remapped"] += found["remapped"]
        notes["colors"].update("#%02x%02x%02x" % c for c in found["colors"])
        pixels = snapped if snap else pixels
        w = width // frames
        drawings, cels = [], []
        for f in range(frames):
            image = cut(pixels, width, f * w, 0, w, height)
            here = [] if props else [(x - f * w, y, key, value) for x, y, key, value in values if x // w == f]
            empty = not image[3::4].strip(b"\0") and not here
            cels.append(None if empty else len(drawings))
            if not empty:
                drawings.append(Drawing(0, 0, w, height, image, specials=here))
        return Layer(title, cels, drawings, **props)

    layers = [layer("Image", rgba)]
    glow = path[:-len(".png")] + GLOW + ".png"
    if os.path.isfile(glow):
        gw, gh, shine, _ = _picture(glow, frames)
        if (gw, gh) == (width, height):
            layers.append(layer("Glow", shine, reference=True, glow=True, opacity=128))
        else:
            warnings.append(f"{os.path.basename(glow)} is {gw}x{gh} pixels and {base} {width}x{height}: a glow of "
                            "another size is left out")
    slug = slugify(name, "sprite")
    if slug != name:
        warnings.append(f"the editor writes strips under names of a-z, 0-9, - and _: this one will be {slug}")
    sprite = Sprite(width // frames, height, layers=layers, export={"mode": MODE, "name": slug},
                    frames=[duration or 100] * frames)
    if not rgba[3::4].strip(b"\0"):
        warnings.append("the image is fully transparent")
    notes["colors"] = sorted(notes["colors"])
    return normalize(sprite), warnings, notes if notes["remapped"] else None


def _picture(path, frames):
    """(width, height, rgba, {text key: value}) of a strip's PNG."""
    with open(path, "rb") as f:
        data = f.read()
    return (*images.decode_png(data, os.path.basename(path), MAX_SIZE * min(frames, MAX_FRAMES)), png.read_text(data))


def first_frame(path):
    """(width, height, rgba) of a strip's first frame, for a preview."""
    frames = parse_name(os.path.basename(path))[1]
    width, height, rgba, _ = _picture(path, frames)
    w = max(1, width // frames)
    return w, height, cut(rgba, width, 0, 0, w, height)


# ---------------------------------------------------------------- a sprite as strips

def _strip(sprite, layer_ids, lut=None):
    """Every frame of those layers side by side, or None when nothing is drawn on them."""
    w, h, n = sprite.width, sprite.height, len(sprite.frames)
    sheet, cache = bytearray(w * n * h * 4), {}
    for f in range(n):
        blit(sheet, w * n, f * w, 0, frame_image(sprite, f, layer_ids, cache, lut), w, h)
    return bytes(sheet) if sheet[3::4].strip(b"\0") else None


def _pictures(sprite, name, lut=None):
    """{file name: rgba} of the strips called name: the picture (even an empty one) and, if anything
    shines, the glow."""
    n = len(sprite.frames)
    out = {file_name(name, n): _strip(sprite, sprite.exported_layers(), lut) or bytes(sprite.width * n * sprite.height * 4)}
    glow = _strip(sprite, sprite.glow_layers(), lut)
    if glow:
        out[file_name(name, n, glow=True)] = glow
    return out


def _specials(sprite):
    """The special values of the picture, as the pixels of the strip."""
    n = len(sprite.frames)
    layers = sorted(sprite.exported_layers() + sprite.glow_layers())
    return specials.placed([specials.of_layers(sprite, layers, f) for f in range(n)],
                           [(f * sprite.width, 0) for f in range(n)])


def _editions(sprite, name):
    """[(strip name, variant or None)]: the sprite itself, then its color variants."""
    return [(name, None)] + [(name + VARIANT_SEP + v["name"], v) for v in sprite.variants]


def file_names(sprite, name):
    """The files an export under that name writes."""
    return [file for edition, _ in _editions(sprite, name) for file in _pictures(sprite, edition)]


def _plan(sprite, source_path, root):
    """(folder, its res path, the export's name); ExportError for a bad name or folder, or a sprite
    without a layer for the game."""
    name = godot.export_name(sprite, source_path)
    if not NAME_RE.match(name):
        raise ExportError(f"export name '{name}' may only contain a-z, 0-9, '-' and '_'")
    if not sprite.exported_layers():
        raise ExportError("nothing to export: every layer is a guide layer or left out of the export")
    return (*godot.export_folder(root, sprite.export["dir"]), name)


def output_paths(sprite, source_path, project_root):
    """(folder, dir res path, [res paths]) of what export() writes, without writing anything."""
    folder, dir_res, name = _plan(sprite, source_path, os.path.realpath(project_root))
    return folder, dir_res, [f"{dir_res}/{file}" for file in file_names(sprite, name)]


def export(sprite, source_path, project_root, previous_dir=None, replace=False, renamed_from=None, keep_dir=None):
    """Write the strips of a saved sprite. The answer has the keys of godot.ExportResult.to_json()
    and: `foreign` [{"file": res path, "why"}], the PNGs that are not this sprite's to replace (then
    nothing is written; replace: the user has agreed), `removed` [res paths] of strips that the new
    ones took the place of, and `copies` [absolute paths] of the pictures kept in keep_dir (default:
    `replaced` in the project's recovery folder). ExportError, and nothing written, for files of
    another sprite. previous_dir, renamed_from: as for godot.export()."""
    root = os.path.realpath(project_root)
    keep_dir = keep_dir or os.path.join(project.load(root).recovery_path(), "replaced")
    source_res = godot.res_path(source_path, root)
    mine = [source_res] + ([godot.res_path(renamed_from, root)] if renamed_from else [])
    folder, dir_res, name = _plan(sprite, source_path, root)
    luts, warnings = godot._luts(sprite, root)
    n, w, h = len(sprite.frames), sprite.width, sprite.height
    if len(set(sprite.frames)) > 1:
        warnings.append("the frames have different durations, which a strip does not hold: the game shows them all "
                        "equally long")

    targets, before = {}, []  # {file name: rgba}, [names of strips that these take the place of]
    for edition, variant in _editions(sprite, name):
        pictures = _pictures(sprite, edition, luts.get(variant["name"]) if variant else None)
        targets.update(pictures)
        before += [f for f in of_name(folder, edition) if f not in pictures]
    bare = _bare(targets.get(file_name(name, n, glow=True)), targets[file_name(name, n)])
    values = _specials(sprite)
    values_of = lambda file: () if parse_name(file)[2] else values  # noqa: E731  (a glow has none)
    if bare:
        warnings.append(f"{bare} pixel{'s' if bare > 1 else ''} of the glow {'have' if bare > 1 else 'has'} nothing "
                        "drawn under it: only what is drawn can shine, so draw there on a normal layer too")

    foreign, taken = [], {}
    for file, rgba in [*targets.items(), *((f, None) for f in before)]:
        path = os.path.join(folder, file)
        if os.path.isdir(path):
            raise ExportError(f"{dir_res[6:]}/{file} is a folder")
        if not os.path.lexists(path):
            continue
        ours, src, edited = godot.owner_info(path)
        by_this = ours and any(godot.same_source(src, m) for m in mine)
        if ours and src and not by_this and godot._source_exists(src, root):
            taken.setdefault(src, []).append(file)
        elif not by_this or edited:
            why = "changed since this sprite wrote it" if by_this else "not made by this sprite"
            foreign.append((path, file, why, rgba is not None and _shows(path, w * n, h, rgba, values_of(file))))
    if taken:
        raise ExportError(" ".join(
            f"{', '.join(files)} belong{'s' if len(files) == 1 else ''} to another sprite, {src[6:]}. Give one of the "
            "two sprites another export name." for src, files in taken.items()))

    answer = {"files": [f"{dir_res}/{f}" for f in targets], "warnings": warnings, "error": None, "stale": [],
              "edited": [], "foreign": [], "removed": [], "copies": []}
    asks = [(path, file, why) for path, file, why, same in foreign if not same]
    if asks and not replace:
        return dict(answer, files=[], foreign=[{"file": f"{dir_res}/{file}", "why": why} for _, file, why in asks])
    for path, file, _ in asks:
        answer["copies"].append(_keep(path, f"{dir_res[6:]}/{file}", keep_dir))
    left = set() if replace else {file for _, file, _, _ in foreign}  # they show the same: nothing to write
    for file, rgba in targets.items():
        path = os.path.join(folder, file)
        text = {"Software": godot.GENERATOR, "Source": source_res, **specials.png_text(values_of(file))}
        data = png.encode_rgba(w * n, h, rgba, text, "Hash")
        if file not in left and godot._read(path) != data:
            atomic_write(path, data)
    for file in before:  # last: the game always finds one
        os.unlink(os.path.join(folder, file))
        answer["removed"].append(f"{dir_res}/{file}")

    current = {os.path.join(folder, f) for f in targets}
    answer["stale"] = godot.stale_outputs(folder, dir_res, source_res, current)
    if previous_dir is not None:
        try:
            old, old_res = godot.export_folder(root, previous_dir)
        except ExportError:
            old = folder
        if old != folder:
            answer["stale"] += [s for s in godot.stale_outputs(old, old_res, source_res, current)
                                if s not in answer["stale"]]
    return answer


def _bare(glow, picture):
    """How many pixels of the glow (or None) lie where the picture has nothing."""
    return sum(1 for g, p in zip(glow[3::4], picture[3::4]) if g and not p) if glow else 0


def _shows(path, width, height, rgba, values=()):
    """Whether the PNG at path is that picture with those special values, whatever its invisible
    pixels hold."""
    try:
        with open(path, "rb") as f:
            data = f.read()
        return (png.read_header(data) == (width, height) and clean(png.decode(data)[2]) == clean(rgba)
                and specials.from_png_text(png.read_text(data), width, height) == (tuple(values), []))
    except (OSError, ValueError, IndexError, struct.error):
        return False


def shows_sprite(sprite, source_path, project_root):
    """Whether the strips on disk are what the sprite makes, all of them and no others."""
    root = os.path.realpath(project_root)
    try:
        folder, _, name = _plan(sprite, source_path, root)
    except ExportError:
        return False
    want, values = _pictures(sprite, name), _specials(sprite)
    return of_name(folder, name) == sorted(want) and all(
        _shows(os.path.join(folder, f), sprite.width * len(sprite.frames), sprite.height, rgba,
               () if parse_name(f)[2] else values)
        for f, rgba in want.items())


def _keep(path, rel, keep_dir):
    """Copy a picture that is about to go into keep_dir; its path there. The name holds a hash, so
    the same picture is kept once and no other is written over."""
    with open(path, "rb") as f:
        data = f.read()
    to = os.path.join(keep_dir, f"{slugify(os.path.splitext(rel)[0], 'strip')[:100]}-{hashlib.sha1(data).hexdigest()[:10]}.png")
    if not os.path.isfile(to):
        atomic_write(to, data)
    return to
