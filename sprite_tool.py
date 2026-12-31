#!/usr/bin/env python3
"""Command-line tools for Tumeric Sprite's sprites (.tqsprite), the same code the editor's server
uses. Standard library only. The editor itself: python3 server.py

    python3 sprite_tool.py import sprites/hero.aseprite
    python3 sprite_tool.py export sprites/hero.tqsprite
    python3 sprite_tool.py to-aseprite sprites/hero.tqsprite -o /tmp/hero.aseprite
    python3 sprite_tool.py check sprites/*.tqsprite
    python3 sprite_tool.py info sprites/hero.aseprite
    python3 sprite_tool.py info sprites/export/hero.png       # what the PNG says about its pixels
    python3 sprite_tool.py specials sprites/export/*.png > specials.json

Paths are relative to the current folder. The project (for res:// paths, the palette and the
settings in tumeric-sprite.json) is --project, else $TUMERIC_SPRITE_PROJECT, else the nearest folder
above each file that holds project.godot or tumeric-sprite.json, else the current folder when the
file is in it. The user documentation is web/documentation/; the file format is in CLAUDE.md.
"""
import argparse
import json
import os
import sys

from spritelib import aseprite, godot, gpl, images, png, project, scenes, specials, strips, tqsprite

_warned = set()  # projects whose settings warnings were printed


class ToolError(Exception):
    pass


def is_aseprite(path):
    return path.lower().endswith(aseprite.EXTENSIONS)


def find_root(args, path):
    """The project that holds `path` (project.file_root), or None. ProjectError for one that cannot
    be a project: no such folder, or the editor's own."""
    root = project.file_root(path, getattr(args, "project", None))
    if root is not None:
        project.check_root(root)
    return root


def settings(root):
    """The project's settings; what its tumeric-sprite.json gets wrong goes to stderr, once.
    ProjectError for a file that cannot be read."""
    found = project.load(root)
    if found.root not in _warned:
        _warned.add(found.root)
        for warning in found.warnings:
            print(f"warning: {warning}", file=sys.stderr)
    return found


def project_root(args, path):
    """The project that holds `path`, its settings checked; ToolError without one."""
    root = find_root(args, path)
    if root is None:
        raise ToolError(f"{path}: no {' or '.join(reversed(project.MARKERS))} above it (pass --project)")
    settings(root)
    return root


def load_palette(args, path, name=None):
    """--palette, else the palette `name` (default: the project's own) in the project that holds
    `path`; the palette bundled with the editor stands in for a missing default one."""
    if args.palette:
        pal_path = args.palette
    else:
        root = find_root(args, path)
        name = name or (settings(root).palette if root else tqsprite.DEFAULT_PALETTE)
        pal_path = project.palette_path(os.path.join(root, *name.split("/")) if root else None, name)
        if pal_path is None:
            raise ToolError(f"{path}: no {' or '.join(reversed(project.MARKERS))} above it, so no palette "
                            f"{name}; pass --palette")
    try:
        return gpl.load_gpl(pal_path)
    except FileNotFoundError:
        raise ToolError(f"palette {pal_path} not found (pass --palette)") from None
    except ValueError as e:  # also bad UTF-8
        raise ToolError(f"palette {pal_path}: {e}") from None


def load_sprite(path):
    """(Sprite, warnings) from a .tqsprite file."""
    try:
        with open(path, encoding="utf-8") as f:
            return tqsprite.parse(f.read())
    except FileNotFoundError:
        raise ToolError(f"{path}: no such file") from None
    except ValueError as e:  # bad UTF-8, JSON or document
        raise ToolError(f"{path}: {e}") from None


def read_aseprite(args, path):
    """(Sprite, warnings) converted from an .aseprite file, with the project's palette and export
    folder for new sprites."""
    if not os.path.isfile(path):
        raise ToolError(f"{path}: no such file")
    palette = load_palette(args, path)
    try:
        sprite, warnings = aseprite.read(path, palette)
    except tqsprite.SpriteError as e:
        raise ToolError(f"{path}: could not import ({e})") from None
    root = find_root(args, path)
    if root:
        settings(root).place_new(sprite)
    return sprite, warnings


def print_list(items, indent="  "):
    for item in items:
        print(f"{indent}{item}")


def for_each(paths, fn):
    """fn(path) for every path; a ToolError is printed and makes the exit status 1."""
    failed = 0
    for path in paths:
        try:
            fn(path)
        except ToolError as e:
            print(f"error: {e}", file=sys.stderr)
            failed += 1
    return 1 if failed else 0


# ---------------------------------------------------------------- commands

def cmd_import(args):
    if args.output and len(args.files) > 1:
        raise ToolError("-o/--output only works with a single file")

    def one(path):
        if not is_aseprite(path):
            raise ToolError(f"{path}: expected an .aseprite or .ase file")
        out = args.output or os.path.splitext(path)[0] + ".tqsprite"
        if os.path.exists(out) and not args.force:
            raise ToolError(f"{out} already exists (use --force to replace it)")
        sprite, warnings = read_aseprite(args, path)
        tqsprite.save(sprite, out)
        print(f"{path} -> {out}")
        print_list(f"warning: {w}" for w in warnings)

    return for_each(args.files, one)


def cmd_export(args):
    def one(path):
        sprite, warnings = load_sprite(path)
        try:
            if sprite.export["mode"] == strips.MODE:
                return export_strips(args, path, sprite, warnings)
            result = godot.export(sprite, path, project_root(args, path))
        except godot.ExportError as e:
            raise ToolError(f"{path}: {e}") from None
        print(path)
        print_list(result.files)
        print_list(f"warning: {w}" for w in warnings + result.warnings)
        print_list(f"edited in Godot, left as it is: {e['file']}"
                   + (f" (with {', '.join(e['also'])})" if e["also"] else "") for e in result.edited)
        print_list(f"stale: {f} was exported earlier from this sprite but no longer is "
                   "(delete it if nothing uses it)" for f in result.stale)

    return for_each(args.files, one)


def export_strips(args, path, sprite, warnings):
    result = strips.export(sprite, path, project_root(args, path), replace=args.replace)
    plain = lambda res: res[6:]  # noqa: E731  (a path in the project)
    if result["foreign"]:
        raise ToolError(f"{path}: nothing written. " + ", ".join(f"{plain(f['file'])} was {f['why']}" for f in result["foreign"])
                        + ". Pass --replace to put this sprite's pictures there; a copy of the old ones is kept")
    print(path)
    print_list(plain(f) for f in result["files"])
    print_list(f"warning: {w}" for w in warnings + result["warnings"])
    print_list(f"removed: {plain(f)}" for f in result["removed"])
    print_list(f"the old picture is kept in {f}" for f in result["copies"])
    print_list(f"stale: {plain(f)} was exported earlier from this sprite but no longer is" for f in result["stale"])


def cmd_to_aseprite(args):
    if not is_aseprite(args.output):
        raise ToolError(f"{args.output}: the output must end with .aseprite or .ase")
    if os.path.lexists(args.output):  # .aseprite files are hand-made art: never replaced
        raise ToolError(f"{args.output} already exists; Aseprite files are never overwritten — "
                        "choose a new name")
    sprite, warnings = load_sprite(args.file)
    palette = load_palette(args, args.file, sprite.palette)
    warnings += aseprite.write(tqsprite.normalize(sprite), args.output, palette)
    print(f"{args.file} -> {args.output}")
    print_list(f"warning: {w}" for w in warnings)
    return 0


def cmd_check(args):
    bad = 0
    for path in args.files:
        problems = []
        try:
            sprite, warnings = load_sprite(path)
            problems += warnings
            root = project_root(args, path)
            problems += tqsprite.check(sprite, load_palette(args, path, sprite.palette), settings(root).specials)
            scenes.output_paths(sprite, path, root)
        except (ToolError, godot.ExportError) as e:
            problems.append(str(e))
        if problems:
            bad += 1
            print(f"{path}: {len(problems)} problem(s)")
            print_list(problems)
        else:
            print(f"{path}: ok")
    return 1 if bad else 0


def letters(i):
    """0 -> A, 25 -> Z, 26 -> AA (the editor's drawing labels)."""
    out = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        out = chr(65 + r) + out
    return out


def proposal_line(layer, width):
    """'  + proposal  pixels in B, C (frames 2-4); in the game' for a layer with a proposal layer."""
    with_pixels = [i for i, d in enumerate(layer.drawings) if d.proposal is not None and not d.proposal.is_empty()]
    frames = [f + 1 for f, c in enumerate(layer.cels) if c in with_pixels]
    if with_pixels:
        what = f"pixels in {', '.join(letters(i) for i in with_pixels)} (frame{'s' if len(frames) != 1 else ''} " \
               f"{', '.join(map(str, frames))})"
    else:
        what = "empty"
    game = "not in the game"
    if layer.proposal_in_game():
        game = "in the game" if layer.export and not layer.reference else "in the game, but its layer is not"
    flags = [game] + (["hidden"] if not layer.proposal.get("visible", True) else [])
    return f"{'+ proposal':<{width}}  {what}  [{', '.join(flags)}]"


def special_text(key, value):
    return key if value is None else f"{key} = {value}"


def half_transparent_text(n):
    return f"{n} half-transparent pixel{'s' if n != 1 else ''}" if n else "no half-transparent pixels"


def read_png(path):
    """(width, height, rgba, texts, special values, warnings) of a PNG."""
    try:
        with open(path, "rb") as f:
            data = f.read()
        width, height, rgba = images.decode_png(data, path, 1 << 20)
    except FileNotFoundError:
        raise ToolError(f"{path}: no such file") from None
    except tqsprite.SpriteError as e:
        raise ToolError(str(e)) from None
    text = png.read_text(data)
    values, warnings = specials.from_png_text(text, width, height)
    return width, height, rgba, text, values, warnings


def png_info(path):
    """The size, the sprite and the special values that a PNG tells of itself."""
    width, height, rgba, text, values, warnings = read_png(path)
    print(path)
    print(f"  image       {width} x {height}, {half_transparent_text(tqsprite.half_transparent(rgba))}")
    if text.get("Software") == godot.GENERATOR:
        print(f"  exported    from {text.get('Source')}")
    print(f"  specials    {len(values) or 'none'}")
    print_list((f"{x}, {y}: {special_text(key, value)}" for x, y, key, value in values), "    ")
    print_list((f"warning: {w}" for w in warnings), "  ")
    return 0


def cmd_specials(args):
    found = {}

    def one(path):
        *_, values, warnings = read_png(path)
        for w in warnings:
            print(f"{path}: warning: {w}", file=sys.stderr)
        if values:
            found[path.replace(os.sep, "/")] = specials.to_objects(values)
    status = for_each(args.files, one)
    print(json.dumps(found, indent=1, ensure_ascii=False))
    return status


def cmd_info(args):
    if args.file.lower().endswith(images.PNG_EXTENSIONS):
        return png_info(args.file)
    imported = is_aseprite(args.file)
    sprite, warnings = read_aseprite(args, args.file) if imported else load_sprite(args.file)
    tqsprite.normalize(sprite)
    print(args.file + (" (converted from Aseprite)" if imported else ""))
    print(f"  canvas      {sprite.width} x {sprite.height}, palette {sprite.palette}")
    durations = sprite.frames
    timing = " ".join(map(str, durations)) + " ms" if len(set(durations)) > 1 else f"{durations[0]} ms each"
    print(f"  frames      {len(durations)} ({sum(durations)} ms in total): {timing}")
    ex = sprite.export
    print(f"  layers      {len(sprite.layers)}, top first; the drawing each frame shows (- = none)")
    width = max([len(l.name) for l in sprite.layers] + [4])
    for layer in reversed(sprite.layers):
        flags = [f for f, on in (("hidden", not layer.visible), ("locked", layer.locked),
                                 (f"guide, opacity {layer.opacity}", layer.reference and not layer.glow),
                                 ("glow", layer.glow),
                                 ("guide: left out of the export", not layer.export and not layer.reference),
                                 ("in front of characters", layer.front and ex["mode"] == "layers")) if on]
        cels = " ".join("-" if c is None else letters(c) for c in layer.cels)
        count = len(layer.drawings)
        print(f"    {layer.name:<{width}}  {count} drawing{'s' if count != 1 else ''}: {cels}"
              + (f"  [{', '.join(flags)}]" if flags else ""))
        if layer.proposal:
            print("    " + proposal_line(layer, width))
        for i, d in enumerate(layer.drawings):
            semi = tqsprite.half_transparent(d.rgba)
            notes = [half_transparent_text(semi)] if semi else []
            notes += [f"{special_text(key, value)} at {x}, {y}" for x, y, key, value in d.specials]
            if notes:
                print(f"    {'':<{width}}  {letters(i)}: {'; '.join(notes)}")
    print(f"  animations  {len(sprite.tags) or 'none (exports one animation called default)'}")
    for t in sprite.tags:
        frames = f"frame {t.from_ + 1}" if t.from_ == t.to else f"frames {t.from_ + 1}-{t.to + 1}"
        print(f"    {t.name:<{width}}  {frames}, {t.direction}, {'loops' if t.loop else 'plays once'}")
    for v in sprite.variants:
        swaps = ", ".join(f"{a}->{b}" for a, b in v["map"].items()) or "no colors swapped yet"
        print(f"  variant     {v['name']}: {swaps} (palette indices)")
    name = godot.export_name(sprite, args.file)
    print(f"  export      {ex['mode']} mode, name {name}{'' if ex['name'] else ' (from the file name)'}, "
          f"folder {ex['dir']}, scene {'yes' if ex['scene'] else 'no'}, "
          f"on save {'yes' if ex['auto'] else 'no'}")
    try:
        outputs = []
        if ex["mode"] == strips.MODE:
            outputs = strips.file_names(sprite, name)
        for edition, _ in godot.editions(sprite, name) if ex["mode"] != strips.MODE else ():
            outputs += [f"{u}.png + .tres" for u, _, _ in godot.units(sprite, edition)]
            outputs += [f"{n}.tscn" for n, _ in godot.scene_names(sprite, edition)]
        print_list((f"-> res://{ex['dir'].strip('/')}/{o}" for o in outputs), "              ")
    except godot.ExportError as e:
        print(f"              cannot export: {e}")
    if warnings:
        print("  warnings")
        print_list(warnings, "    ")
    return 0


def main(argv=None):
    pal = argparse.ArgumentParser(add_help=False)
    pal.add_argument("--palette", help="GIMP palette to use instead of the project's")
    project_help = (f"the project the files belong to (default: ${project.ENV_PROJECT}, else the nearest folder "
                    f"above each file with {' or '.join(reversed(project.MARKERS))})")
    proj = argparse.ArgumentParser(add_help=False)  # after the command as well as before it
    proj.add_argument("--project", metavar="DIR", default=argparse.SUPPRESS, help=project_help)
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", metavar="DIR", help=project_help)
    sub = ap.add_subparsers(dest="command", metavar="command")
    sub.required = True

    def command(name, help, description=None, parents=(), **kw):
        return sub.add_parser(name, help=help, description=description or help[0].upper() + help[1:] + ".",
                              parents=[*parents, proj], **kw)

    p = command("import", "convert .aseprite files to .tqsprite next to them", parents=[pal])
    p.add_argument("files", nargs="+", metavar="file.aseprite", help=".aseprite or .ase files")
    p.add_argument("-o", "--output", help="output path (single input only)")
    p.add_argument("--force", action="store_true", help="replace an existing .tqsprite")
    p.set_defaults(func=cmd_import)

    p = command("export", "write a sprite's game files, as Save does in the editor",
                "Write each sprite's game files as Save does in the editor: PNG sheets, SpriteFrames .tres and, "
                "when its export settings say so, the scene. Lists files edited in Godot (left as they are) and "
                "old files of earlier exports.")
    p.add_argument("files", nargs="+", metavar="file.tqsprite")
    p.add_argument("--replace", action="store_true",
                   help="strips: also over PNGs that the sprite did not make (a copy of each is kept)")
    p.set_defaults(func=cmd_export)

    p = command("to-aseprite", "write an .aseprite copy of a sprite", parents=[pal])
    p.add_argument("file", metavar="file.tqsprite")
    p.add_argument("-o", "--output", required=True, metavar="out.aseprite",
                   help="a new file; existing .aseprite files are never replaced")
    p.set_defaults(func=cmd_to_aseprite)

    p = command("check", "validate sprites; exit status 1 on problems",
                "Validate sprites: the file format, colors outside the palette on layers that are not guides (and "
                "in their proposals, when those are in the game), special values the project does not define, "
                "and whether the export settings can be written. Exit status 1 when any sprite has problems.", parents=[pal])
    p.add_argument("files", nargs="+", metavar="file.tqsprite")
    p.set_defaults(func=cmd_check)

    p = command("info", "describe a .tqsprite, .aseprite or .png file",
                "Describe a .tqsprite or .aseprite file: canvas, frames, layers with the drawing each frame "
                "shows (their proposal layers, half-transparent pixels and special values), animations and the "
                "game files an export writes. Of a PNG: its size, the sprite it came from and its special values.",
                parents=[pal])
    p.add_argument("file", metavar="file", help=".tqsprite, .aseprite, .ase or .png")
    p.set_defaults(func=cmd_info)

    p = command("specials", "print the special values of PNGs as JSON",
                "Print the special values of exported PNGs as JSON, {file: [{x, y, key, value}, ...]}, for a game that "
                "cannot read a PNG's texts. Files without any are left out. In a strip, x // the frame's "
                "width is the frame.")
    p.add_argument("files", nargs="+", metavar="file.png")
    p.set_defaults(func=cmd_specials)

    args = ap.parse_args(argv)
    try:
        named = args.project or os.environ.get(project.ENV_PROJECT)
        if named:
            project.check_root(named)  # a project named by hand must exist, whatever the command
        return args.func(args)
    except (ToolError, OSError, project.ProjectError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
