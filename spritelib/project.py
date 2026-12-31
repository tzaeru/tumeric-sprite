"""The project the editor works in: where its root is, and its settings.

A project is a folder, usually a Godot project. The server works in one (server_root); the command
line finds the one each file belongs to (file_root). Every setting has a default that works in any
project, so the settings file, `tumeric-sprite.json` in the project's root, is optional. A project
writes one to name its own palette, folders and sizes, and to turn on what needs to know its scenes:
rooms and moods.

    palette         the project's palette, a .gpl file in the project ("tumeric-256.gpl"; without
                    one of that name in the project, the copy bundled with the editor is used)
    ramps           {"size": 5, "count": 50}: the palette starts with `count` ramps of `size` colors
                    (the Shade tool steps within one), or null for a palette without ramps. Default:
                    the bundled palette's ramps for the default palette name, else null
    sprites_dir     where new sprites are saved ("sprites")
    export_dir      where a new sprite's game files go ("sprites/export"); every sprite stores its own
    skip_dirs       more folders the editor never reads or writes ([]), besides .git, .godot, addons,
                    hidden ones and the editor's own folder
    open_skip_png   path prefixes of PNG files the Open list leaves out ([])
    recovery_dir    where unsaved work is kept, a folder in the project (null: $TUMERIC_SPRITE_RECOVERY,
                    which may be anywhere, else $XDG_STATE_HOME/tumeric-sprite/recovery, else
                    ~/.local/state/tumeric-sprite/recovery)
    untitled        {"w": 32, "h": 32}: the canvas the editor starts with
    presets         what New offers: [{id, title, w, h, text, export: {mode, scene?}, layer?, hint?}]
    default_preset  the preset New starts on ("sprite", else the first one)
    rooms           null (off), or the project's room scenes: {base_scene (res:// path of the scene
                    rooms inherit), player_node, before_node, light_property, storyboard, new_room_hint,
                    overlay: {exit: {property, script}, npc: {property}, pickup: {property},
                    entrance: {name_prefix}}}
    moods           null (off), or the project's color moods: {dir, fade_ms, hint}
    strips          null (off), true, or {fps, speeds, speeds_in}: the game reads its sprites as PNG
                    strips (strips.py). name@4.png opens as a sprite of four frames, with its
                    name@4.glow.png as a Glow layer, and new sprites are exported as strips. How
                    fast the game plays them, for the preview: `fps` (10), `speeds` {name: fps},
                    and speeds_in [{file, name, fps}], JSON files of the game in which any object with
                    both keys tells the speed (fps) of a strip (name)
    specials        the special values that a pixel of a sprite can have (specials.py), as the editor
                    offers them ([]): [{key, name, value, color, note}], where only the key is needed,
                    the word the game reads. value: null (the key says it all), "text", "number" or a
                    list of texts to choose from. The editor's Special values… writes this key, and
                    nothing else in the file (put_special, delete_special)
    godot           whether the project has any use for Godot's files (true). false: the editor does
                    not speak of Godot and offers only strips, which are then on

Nothing here changes what an export writes: that depends only on the sprite and the files on disk.
An unknown key or a value of the wrong kind is never an error: it becomes a warning (Settings.warnings)
and the default is used. A path the settings name follows the rules of every path the editor touches
(Settings.path_problem). A file that cannot be read at all (not JSON, not an object) is an error,
ProjectError: the editor stops rather than work with defaults the project did not choose.
"""
import contextlib
import json
import os
import re
import threading

from . import specials
from .tqsprite import COLOR_RE, DEFAULT_PALETTE, EXPORT_MODES, MAX_SIZE, SKIP_DIRS, atomic_write, path_problem

CONFIG = "tumeric-sprite.json"
MARKERS = (CONFIG, "project.godot")  # a folder that holds one of these is a project
ENV_PROJECT = "TUMERIC_SPRITE_PROJECT"
ENV_RECOVERY = "TUMERIC_SPRITE_RECOVERY"
LIB_DIR = os.path.dirname(os.path.abspath(__file__))
# The editor's own folder. Inside a project it is skipped like the SKIP_DIRS, whatever it is called;
# it is never a project itself (check_root).
TOOL_DIR = os.path.dirname(LIB_DIR)
BUNDLED_PALETTE = os.path.join(LIB_DIR, DEFAULT_PALETTE)
BUNDLED_RAMPS = {"size": 5, "count": 50}
MAX_PRESETS = 32
MAX_SPECIALS = 200
MAX_CHOICES = 200
_PROPERTY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_/]*$")  # a Godot property name
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


class ProjectError(Exception):
    """Why the editor cannot work in a project: its folder will not do (check_root), or its settings
    file cannot be read (load)."""


def default_presets(strips=False):
    if strips:
        return [{"id": id_, "title": title, "w": side, "h": side, "text": text, "export": {"mode": "strip"}, "hint": hint}
                for id_, title, side, text, hint in (
                    ("sprite", "Sprite", 32, "An object, an effect, a tile.", "An object, an effect, a tile"),
                    ("character", "Character", 64, "Somebody who moves.", "Somebody who moves"),
                    ("icon", "Icon", 16, "Items, buttons, cursors.", "Items, buttons, cursors"))]
    return [
        {"id": "sprite", "title": "Sprite", "w": 32, "h": 32, "text": "An object, an effect, a tile.",
         "export": {"mode": "sprite"}, "hint": "An object, an effect, a tile"},
        {"id": "character", "title": "Character", "w": 64, "h": 64, "text": "With animations. Plus a scene.",
         "export": {"mode": "sprite", "scene": True}, "hint": "With animations: idle, walk…"},
        {"id": "icon", "title": "Icon", "w": 16, "h": 16, "text": "Items, buttons, cursors.",
         "export": {"mode": "sprite"}, "hint": "Items, buttons, cursors"},
        {"id": "background", "title": "Background", "w": 320, "h": 180,
         "text": "One screen. Layers export separately, plus a scene.",
         "export": {"mode": "layers", "scene": True}, "layer": "Background", "hint": "A background with depth layers"},
    ]


# ---------------------------------------------------------------- the root

def find_root(path):
    """The nearest folder at or above `path` that holds tumeric-sprite.json or project.godot, or None."""
    d = os.path.abspath(path)
    if not os.path.isdir(d):
        d = os.path.dirname(d)
    while True:
        if any(os.path.isfile(os.path.join(d, m)) for m in MARKERS):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            return None
        d = parent


def server_root(arg=None, cwd=None):
    """The project the server works in: `arg` (--project), else $TUMERIC_SPRITE_PROJECT, else the
    nearest project at or above the current folder, else the nearest one at or above the editor's
    own folder, else the current folder. check_root() says whether that folder will do."""
    cwd = cwd or os.getcwd()
    return arg or os.environ.get(ENV_PROJECT) or find_root(cwd) or find_root(TOOL_DIR) or cwd


def file_root(path, arg=None, cwd=None):
    """The project a file on the command line belongs to: `arg` (--project), else
    $TUMERIC_SPRITE_PROJECT, else the nearest project at or above the file, else the current folder
    when the file lies in or under it (as the server does; never the editor's own folder, nor the
    root of the file system, which every file is under). None without any."""
    root = arg or os.environ.get(ENV_PROJECT) or find_root(path)
    if root:
        return root
    cwd = os.path.realpath(cwd or os.getcwd())
    inside = os.path.realpath(path).startswith(cwd.rstrip(os.sep) + os.sep)
    return cwd if inside and cwd != os.path.dirname(cwd) and not _in_tool(cwd) else None


def _in_tool(folder):
    """Whether the folder (symlinks resolved) is the editor's own or lies inside it."""
    tool = os.path.realpath(TOOL_DIR)
    return folder == tool or folder.startswith(tool.rstrip(os.sep) + os.sep)


def check_root(root):
    """ProjectError when the folder cannot be the project: it must exist, and the editor's own
    folder, or one inside it, is never a project (sprites and game files would land in the editor)."""
    if not os.path.isdir(root):
        raise ProjectError(f"cannot open the project {root}: there is no such folder")
    if _in_tool(os.path.realpath(root)):
        raise ProjectError(f"cannot open the project {root}: that is the editor's own folder, or a folder in it, "
                           "which is never a project. Run it in a project folder or pass --project DIR")


def palette_path(path, name=DEFAULT_PALETTE):
    """The file to read the palette `name` from: `path`, where the project keeps it, when that is a
    file; else the bundled palette for the default name; else `path` as it is (None without a
    project), which then gives the caller its usual error."""
    if (path and os.path.isfile(path)) or name != DEFAULT_PALETTE:
        return path
    return BUNDLED_PALETTE


# ---------------------------------------------------------------- reading the settings

def _is_int(v, lo, hi):
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


def _is_text(v):
    return isinstance(v, str) and bool(v.strip()) and not _CONTROL_RE.search(v)


def _folder(v, rooted=False):
    """A project-relative folder or file path without its outer slashes ('sprites/export'), or None
    when v is not one. A path that starts with a slash is not one: it is never quietly reread as
    relative. (rooted: it is, as skip_dirs always took '/build' for the folder in the root.)"""
    if not _is_text(v) or "\\" in v or v.startswith("~") or re.match(r"^[A-Za-z]:", v):
        return None
    if v.strip().startswith("/") and not rooted:
        return None
    rel = v.strip().strip("/")
    return rel if rel and not any(p in ("", ".", "..") for p in rel.split("/")) else None


class _Reader:
    """Takes settings out of parsed JSON; what does not fit becomes a warning and its default."""

    def __init__(self):
        self.warnings = []

    def warn(self, text):
        self.warnings.append(f"{CONFIG}: {text}")

    def known(self, obj, keys, where=""):
        for k in obj:
            if k not in keys:
                self.warn(f"unknown key '{where}{k}' ignored")

    def get(self, obj, key, default, convert, expected, where=""):
        """convert(obj[key]) when the key is there and convert() does not return None; else the
        default, with a warning for a value that does not fit. `expected`: what it should be."""
        if key not in obj:
            return default
        value = convert(obj[key])
        if value is None:
            self.warn(f"'{where}{key}' must be {expected}, got {json.dumps(obj[key], ensure_ascii=False)[:60]}; "
                      + ("it is ignored" if default is None else "the default is used"))
            return default
        return value

    def text(self, obj, key, where="", default=None):
        """A string or null."""
        if obj.get(key) is None:
            return default
        return self.get(obj, key, default, lambda v: v if _is_text(v) else None, "text or null", where)


def _preset(r, p, where, strips, godot):
    """A preset as the page gets it (the known keys, as given), or None with a warning. Without an
    export it exports as the project's new sprites do; without Godot all are strips."""
    if not isinstance(p, dict):
        r.warn(f"{where} must be an object; it is left out")
        return None
    r.known(p, ("id", "title", "w", "h", "text", "export", "layer", "hint"), where + ".")
    export = p.get("export", {"mode": "strip" if strips else "sprite"})
    problem = None
    if not (_is_text(p.get("id")) and re.match(r"^[a-z0-9_-]+$", p["id"])):
        problem = "'id' must be a name of a-z, 0-9, '-' and '_'"
    elif not _is_text(p.get("title")):
        problem = "'title' must be text"
    elif not (_is_int(p.get("w"), 1, MAX_SIZE) and _is_int(p.get("h"), 1, MAX_SIZE)):
        problem = f"'w' and 'h' must be whole numbers 1..{MAX_SIZE}"
    elif not isinstance(p.get("text", ""), str) or any(not _is_text(p[k]) for k in ("layer", "hint") if k in p):
        problem = "'text', 'layer' and 'hint' must be text"
    elif not isinstance(export, dict) or export.get("mode") not in EXPORT_MODES \
            or not isinstance(export.get("scene", False), bool):
        problem = "'export' must be {\"mode\": " + ("\"sprite\", \"layers\" or \"strip\"" if strips else
                                                 "\"sprite\" or \"layers\"") + ", \"scene\": true or false}"
    elif not godot and export["mode"] != "strip":
        problem = "'export' must be {\"mode\": \"strip\"}, as 'godot' is false"
    if problem:
        r.warn(f"{where}: {problem}; the preset is left out")
        return None
    r.known(export, ("mode", "scene"), where + ".export.")
    out = {"id": p["id"], "title": p["title"], "w": p["w"], "h": p["h"], "text": p.get("text", "")}
    out["export"] = {k: export[k] for k in ("mode", "scene") if k in export}
    out.update({k: p[k] for k in ("layer", "hint") if k in p})
    return out


def _presets(r, data, strips, godot):
    if "presets" not in data:
        return default_presets(strips)
    given = data["presets"]
    if not isinstance(given, list) or not given or len(given) > MAX_PRESETS:
        r.warn(f"'presets' must be a list of 1..{MAX_PRESETS} presets; the default ones are used")
        return default_presets(strips)
    out, seen = [], set()
    for i, p in enumerate(given):
        p = _preset(r, p, f"presets[{i}]", strips, godot)
        if p and p["id"] in seen:
            r.warn(f"presets[{i}]: there are two presets with the id '{p['id']}'; the second is left out")
        elif p:
            seen.add(p["id"])
            out.append(p)
    if not out:
        r.warn("no preset in 'presets' can be used; the default ones are used")
        return default_presets(strips)
    return out


def _property(v):
    return v if isinstance(v, str) and _PROPERTY_RE.match(v) else None


def _overlay(r, given):
    """{"exit", "npc", "pickup", "entrance"}: how the room overlay tells each kind of node, None for
    a kind the project does not name."""
    out = {"exit": None, "npc": None, "pickup": None, "entrance": None}
    if given is None:
        return out
    if not isinstance(given, dict):
        r.warn("'rooms.overlay' must be an object; it is ignored")
        return out
    r.known(given, out, "rooms.overlay.")
    for kind, keys in (("exit", ("property", "script")), ("npc", ("property",)), ("pickup", ("property",)),
                       ("entrance", ("name_prefix",))):
        o = given.get(kind)
        if o is None:
            continue
        where = f"rooms.overlay.{kind}."
        if not isinstance(o, dict):
            r.warn(f"'rooms.overlay.{kind}' must be an object; that kind is not shown")
            continue
        r.known(o, keys, where)
        found, before = {}, len(r.warnings)
        for key in keys:
            if key == "property":
                found[key] = r.get(o, key, None, _property, "a property name", where)
            else:  # a script's file name (or the end of its path); the start of a node's name
                found[key] = r.get(o, key, None, lambda v: v if _is_text(v) else None, "text", where)
        if any(found.values()):
            out[kind] = found
        elif len(r.warnings) == before:
            r.warn(f"'rooms.overlay.{kind}' needs {' or '.join(repr(k) for k in keys)}; that kind is not shown")
    return out


def _rooms(r, given):
    """The normalized `rooms` settings, or None (the room features are off)."""
    if given is None:
        return None
    if not isinstance(given, dict):
        r.warn("'rooms' must be an object or null; rooms stay off")
        return None
    keys = ("base_scene", "player_node", "before_node", "light_property", "storyboard", "new_room_hint", "overlay")
    r.known(given, keys, "rooms.")
    base = given.get("base_scene")
    if not (_is_text(base) and base.startswith("res://") and base.endswith(".tscn") and _folder(base[6:]) == base[6:]):
        r.warn("'rooms.base_scene' must be the res:// path of the scene that rooms inherit, like "
               "res://scenes/room.tscn; rooms stay off")
        return None
    out = {"base_scene": base}
    for key in ("player_node", "before_node"):
        out[key] = r.text(given, key, "rooms.")
    out["light_property"] = None if given.get("light_property") is None else \
        r.get(given, "light_property", None, _property, "a property name or null", "rooms.")
    out["storyboard"] = None if given.get("storyboard") is None else \
        r.get(given, "storyboard", None, _folder, "a file in the project, like plans/storyboard.json, or null", "rooms.")
    out["new_room_hint"] = r.text(given, "new_room_hint", "rooms.")
    out["overlay"] = _overlay(r, given.get("overlay"))
    return out


def _moods(r, given):
    """The normalized `moods` settings, or None (the moods are off)."""
    if given is None:
        return None
    if not isinstance(given, dict):
        r.warn("'moods' must be an object or null; moods stay off")
        return None
    r.known(given, ("dir", "fade_ms", "hint"), "moods.")
    folder = _folder(given.get("dir"))
    if not folder:
        r.warn("'moods.dir' must be the folder of the mood files in the project, like art/moods; moods stay off")
        return None
    return {"dir": folder,
            "fade_ms": r.get(given, "fade_ms", 800, lambda v: v if _is_int(v, 0, 600000) else None,
                             "a whole number of milliseconds", "moods."),
            "hint": r.text(given, "hint", "moods.")}


def _fps(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and 0 < v <= 1000 else None


def _strips(r, given, godot):
    """The normalized `strips` settings, or None (the game does not read strips)."""
    out = {"fps": 10, "speeds": {}, "speeds_in": []}
    if given is None or given is False:
        if given is False and not godot:
            r.warn("'strips' stay on, as 'godot' is false: a sprite needs some file for the game")
        return None if godot else out
    if given is True:
        return out
    if not isinstance(given, dict):
        r.warn("'strips' must be true, null or an object; its defaults are used")
        return out
    r.known(given, out, "strips.")
    out["fps"] = r.get(given, "fps", 10, _fps, "frames a second", "strips.")
    speeds = given.get("speeds", {})
    if not isinstance(speeds, dict) or any(_fps(v) is None for v in speeds.values()):
        r.warn("'strips.speeds' must be {name: frames a second}; what does not fit is ignored")
    if isinstance(speeds, dict):
        out["speeds"] = {k: v for k, v in speeds.items() if _fps(v) is not None}
    files = given.get("speeds_in", [])
    for f in files if isinstance(files, list) else [files]:
        if isinstance(f, dict) and set(f) == {"file", "name", "fps"} and _folder(f["file"]) and _is_text(f["name"]) \
                and _is_text(f["fps"]):
            out["speeds_in"].append(dict(f, file=_folder(f["file"])))
        else:
            r.warn("'strips.speeds_in' must be a list of {\"file\": a JSON file in the project, \"name\": the key of a "
                   f"strip's name, \"fps\": the key of its speed}}; {json.dumps(f, ensure_ascii=False)[:60]} is left out")
    return out


def _speeds(value, name_key, fps_key, out):
    """Puts {name: fps} of every object in parsed JSON that has both keys into out; of two with one
    name the first counts."""
    todo = [value]
    while todo:
        v = todo.pop()
        if isinstance(v, dict):
            if isinstance(v.get(name_key), str) and _fps(v.get(fps_key)) is not None:
                out.setdefault(v[name_key], v[fps_key])
            v = list(v.values())
        if isinstance(v, list):
            todo += reversed(v)


def _names(r, data, key, convert, expected):
    """A list setting: its entries through convert(), those that do not fit left out with a warning."""
    given = data.get(key, [])
    if not isinstance(given, list):
        r.warn(f"'{key}' must be a list of {expected}; it is ignored")
        return []
    out = []
    for v in given:
        c = convert(v)
        if c is None:
            r.warn(f"'{key}' must be a list of {expected}; {json.dumps(v, ensure_ascii=False)[:60]} is left out")
        elif c not in out:
            out.append(c)
    return out


def special_kind(given):
    """A kind of special value as the page gets it, {key, name, value, color, note} (without a color or
    note of its own: null), from what the settings or the page say. ValueError when it will not do."""
    if not isinstance(given, dict):
        raise ValueError("must be an object")
    unknown = [k for k in given if k not in SPECIAL_KEYS]
    if unknown:
        raise ValueError(f"unknown key '{unknown[0]}'")
    key, value, color = given.get("key"), given.get("value"), given.get("color")
    if not isinstance(key, str) or not specials.KEY_RE.match(key):
        raise ValueError(f"'key' must be {specials.KEY_RULE}")
    if isinstance(value, list):
        value = list(dict.fromkeys(v.strip() if isinstance(v, str) else v for v in value))
        if not 1 <= len(value) <= MAX_CHOICES or not all(_is_text(v) and not specials.value_problem(v) for v in value):
            raise ValueError(f"'value' must be a list of 1..{MAX_CHOICES} texts")
    elif value not in (None, "text", "number"):
        raise ValueError("'value' must be null, \"text\", \"number\" or a list of texts")
    if color is not None and not (isinstance(color, str) and COLOR_RE.match(color)):
        raise ValueError("'color' must look like #rrggbb")
    for k in ("name", "note"):
        if given.get(k) not in (None, "") and not _is_text(given[k]):
            raise ValueError(f"'{k}' must be text")
    return {"key": key, "name": (given.get("name") or key).strip(), "value": value, "color": color,
            "note": (given.get("note") or "").strip() or None}


SPECIAL_KEYS = ("key", "name", "value", "color", "note")


def _specials(r, data):
    given = data.get("specials", [])
    if not isinstance(given, list) or len(given) > MAX_SPECIALS:
        r.warn(f"'specials' must be a list of at most {MAX_SPECIALS} kinds of special values; it is ignored")
        return []
    out = {}
    for i, g in enumerate(given):
        try:
            kind = special_kind(g)
            if kind["key"] in out:
                raise ValueError(f"there are two with the key '{kind['key']}'")
            out[kind["key"]] = kind
        except ValueError as e:
            r.warn(f"specials[{i}]: {e}; it is left out")
    return list(out.values())


def _size(v):
    if isinstance(v, dict) and set(v) == {"w", "h"} and all(_is_int(v[k], 1, MAX_SIZE) for k in v):
        return {"w": v["w"], "h": v["h"]}
    return None


def _ramps(v):
    if isinstance(v, dict) and set(v) == {"size", "count"} and _is_int(v["size"], 1, 256) and _is_int(v["count"], 1, 4096):
        return {"size": v["size"], "count": v["count"]}
    return None


class Settings:
    """A project's settings, read by load(). The attributes are the keys of tumeric-sprite.json
    (see the top of this file), each valid or at its default, and:

    root      the project's folder (symlinks resolved)
    config    "tumeric-sprite.json" when the project has one, else None
    warnings  what in the file was ignored, and why
    skip      the folders the editor never reads or writes, for tqsprite.path_problem and
              project_files: the built-in ones, the project's skip_dirs and the editor's own folder
    """

    def __init__(self, root, data=None, config=None, warnings=()):
        r = _Reader()
        r.warnings += warnings
        data = data if isinstance(data, dict) else {}
        r.known(data, ("palette", "ramps", "sprites_dir", "export_dir", "skip_dirs", "open_skip_png", "recovery_dir",
                       "untitled", "default_preset", "presets", "rooms", "moods", "strips", "specials", "godot"))
        self.root = root
        self.config = config
        self.palette = r.get(data, "palette", DEFAULT_PALETTE,
                             lambda v: _folder(v) if isinstance(v, str) and v.lower().endswith(".gpl") else None,
                             "a .gpl file in the project")
        ramps = dict(BUNDLED_RAMPS) if self.palette == DEFAULT_PALETTE else None
        self.ramps = None if "ramps" in data and data["ramps"] is None else \
            r.get(data, "ramps", ramps, _ramps, '{"size": colors in a ramp, "count": ramps} or null')
        self.sprites_dir = r.get(data, "sprites_dir", "sprites", _folder, "a folder in the project")
        self.export_dir = r.get(data, "export_dir", "sprites/export", _folder, "a folder in the project")
        self.skip_dirs = _names(r, data, "skip_dirs", lambda v: (_folder(v, rooted=True) or "").casefold() or None,
                                "folder names")
        self.open_skip_png = tuple(_names(r, data, "open_skip_png",
                                          lambda v: v.strip().lstrip("/").casefold() if _is_text(v) else None,
                                          "path prefixes"))
        self.recovery_dir = None if data.get("recovery_dir") is None else \
            r.get(data, "recovery_dir", None, _folder, f"a folder in the project or null (${ENV_RECOVERY} names one "
                                                       "anywhere)")
        self.untitled = r.get(data, "untitled", {"w": 32, "h": 32}, _size, f'{{"w", "h"}} of 1..{MAX_SIZE} pixels')
        self.godot = r.get(data, "godot", True, lambda v: v if isinstance(v, bool) else None, "true or false")
        self.strips = _strips(r, data.get("strips"), self.godot)
        self.presets = _presets(r, data, bool(self.strips), self.godot)
        ids = [p["id"] for p in self.presets]
        first = "sprite" if "sprite" in ids else ids[0]
        self.default_preset = r.get(data, "default_preset", first, lambda v: v if v in ids else None,
                                    "the id of a preset (" + ", ".join(ids) + ")")
        self.rooms = _rooms(r, data.get("rooms"))
        if self.rooms and not self.godot:
            r.warn("'rooms' are Godot scenes; they are off, as 'godot' is false")
            self.rooms = None
        self.moods = _moods(r, data.get("moods"))
        self.specials = _specials(r, data)
        self.warnings = r.warnings
        self.tool = _tool_dirs(root)
        self.skip = frozenset(SKIP_DIRS) | frozenset(self.tool) | frozenset(self.skip_dirs)
        self._check_paths(r)

    def skipped(self):
        """Every folder the editor skips, by name (a path for one deeper down), hidden ones aside."""
        return list(dict.fromkeys(sorted(SKIP_DIRS) + self.tool + self.skip_dirs))

    def path_problem(self, rel, skip=None):
        """Why the editor must not read or write the project-relative path `rel`, or None: the rules
        of tqsprite.path_problem for the path as written and, where a link leads elsewhere, for where
        it leads, which must be inside the project. skip: instead of every skipped folder."""
        skip = self.skip if skip is None else skip
        problem = path_problem(rel, skip)
        if problem:
            return problem
        full = os.path.realpath(os.path.join(self.root, *rel.split("/")))
        if not full.startswith(self.root.rstrip(os.sep) + os.sep):
            return "is outside the project"
        return path_problem(os.path.relpath(full, self.root).replace(os.sep, "/"), skip)

    def _check_paths(self, r):
        """The paths that the editor reads or writes because the settings name them follow the rules
        of every other path; one that does not is a warning, and its default (or off)."""
        own = frozenset(SKIP_DIRS) | frozenset(self.tool)
        for f in list(self.strips["speeds_in"]) if self.strips else ():  # only read, as the storyboard below
            problem = self.path_problem(f["file"], own)
            if problem:
                r.warn(f"'strips.speeds_in' {problem}: {f['file']}; it is ignored")
                self.strips["speeds_in"].remove(f)
        problem = self.recovery_dir and self.path_problem(self.recovery_dir)
        if problem:
            r.warn(f"'recovery_dir' {problem}: {self.recovery_dir}; the default is used (${ENV_RECOVERY} names a "
                   "folder anywhere)")
            self.recovery_dir = None
        if not self.rooms:
            return
        problem = self.path_problem(self.rooms["base_scene"][6:])
        if problem:
            r.warn(f"'rooms.base_scene' {problem}: {self.rooms['base_scene']}; rooms stay off")
            self.rooms = None
            return
        # The storyboard is only read, and it is the project that names it: its own skip_dirs do not
        # hide it (a project may well skip the folder of the tool that writes it).
        storyboard = self.rooms["storyboard"]
        problem = storyboard and self.path_problem(storyboard, own)
        if problem:
            r.warn(f"'rooms.storyboard' {problem}: {storyboard}; it is ignored")
            self.rooms["storyboard"] = None

    def recovery_path(self):
        """The folder for copies of unsaved work: recovery_dir (in the project), else
        $TUMERIC_SPRITE_RECOVERY, else tumeric-sprite/recovery in the user's state folder. Never
        inside the editor's own folder."""
        if self.recovery_dir:
            return os.path.join(self.root, *self.recovery_dir.split("/"))
        state = os.environ.get("XDG_STATE_HOME") or ""
        if not os.path.isabs(state):
            state = os.path.join(os.path.expanduser("~"), ".local", "state")
        return os.environ.get(ENV_RECOVERY) or os.path.join(state, "tumeric-sprite", "recovery")

    def speeds(self):
        """({strip name: frames a second}, warnings): how fast the game plays its strips, from the
        settings and the files they name, as those are now."""
        out, warnings = dict(self.strips["speeds"]), []
        for f in self.strips["speeds_in"]:
            try:
                with open(os.path.join(self.root, *f["file"].split("/")), encoding="utf-8-sig") as file:
                    _speeds(json.load(file), f["name"], f["fps"], out)
            except (OSError, ValueError, RecursionError) as e:
                reason = e.strerror if isinstance(e, OSError) and e.strerror else e
                warnings.append(f"{CONFIG}: 'strips.speeds_in' cannot be read: {f['file']}: {reason}")
        return out, warnings

    def duration(self, name):
        """Milliseconds the game shows a frame of the strip called name."""
        return max(1, round(1000 / self.speeds()[0].get(name, self.strips["fps"])))

    def place_new(self, sprite, folder=None):
        """Sets up a sprite made from another file as the project wants its new sprites: the palette,
        where the game files go (folder: beside a strip it was read from) and what they are."""
        sprite.palette, sprite.export["dir"] = self.palette, folder or self.export_dir
        if self.strips:
            sprite.export["mode"] = "strip"

    def to_json(self):
        """What GET /api/project answers. (`godot`: whether there is a project.godot; `godot_files`:
        the setting. `strips` has every speed that is known.)"""
        speeds, unread = self.speeds() if self.strips else ({}, [])
        return {"name": os.path.basename(self.root) or self.root, "root": self.root,
                "godot": os.path.isfile(os.path.join(self.root, "project.godot")), "config": self.config,
                "palette": self.palette, "ramps": self.ramps, "sprites_dir": self.sprites_dir,
                "export_dir": self.export_dir, "skip_dirs": self.skipped(), "untitled": self.untitled,
                "default_preset": self.default_preset, "presets": self.presets, "rooms": self.rooms,
                "moods": self.moods, "strips": {"fps": self.strips["fps"], "speeds": speeds} if self.strips else None,
                "specials": self.specials, "godot_files": self.godot, "warnings": list(self.warnings) + unread}


def _tool_dirs(root):
    """The editor's own folder as the project sees it: its path in the project (lower case); []
    when it lies elsewhere."""
    tool = os.path.realpath(TOOL_DIR)
    if tool.startswith(root.rstrip(os.sep) + os.sep):
        return [os.path.relpath(tool, root).replace(os.sep, "/").casefold()]
    return []


_pinned = threading.local()  # .settings: what load() answers in this thread, see pinned()


@contextlib.contextmanager
def pinned(settings):
    """While the block runs, load() of that project gives this thread `settings` itself. The server
    wraps each request in it, so a request works with one set of settings, read once, whatever
    happens to the file meanwhile."""
    before = getattr(_pinned, "settings", None)
    _pinned.settings = settings
    try:
        yield settings
    finally:
        _pinned.settings = before


def load(root):
    """The Settings of the project at `root`, as its tumeric-sprite.json has them right now (the
    file is small, and read every time outside pinned(), so a change to it counts at once). Without
    the file these are the defaults. A file that is there but cannot be read (not JSON, not an
    object; a UTF-8 byte order mark is fine) is a ProjectError: defaults would drop what the project
    set, its skip_dirs among it."""
    root = os.path.realpath(root)
    held = getattr(_pinned, "settings", None)
    if held is not None and held.root == root:
        return held
    path = os.path.join(root, CONFIG)
    if not os.path.lexists(path):
        return Settings(root)
    try:
        with open(path, encoding="utf-8-sig") as f:
            text = f.read()
        if not text.strip():
            raise ValueError("the file is empty ({} is one with nothing set)")
        data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError('it must be a JSON object, like {"sprites_dir": "art"}')
    except (OSError, ValueError, RecursionError) as e:  # also bad UTF-8
        reason = e.strerror if isinstance(e, OSError) and e.strerror else e
        raise ProjectError(f"cannot read the project's settings, {path}: {reason}") from None
    return Settings(root, data, CONFIG)


# ---------------------------------------------------------------- the one setting the editor writes

def _with_key(text, key, value):
    """The JSON object in text with its key set to the JSON text `value`, everything else in it as it
    was, to the letter: the file is the project's own."""
    decoder, blank = json.JSONDecoder(), re.compile(r"[ \t\r\n]*")
    skip = lambda i: blank.match(text, i).end()  # noqa: E731
    first = i = skip(skip(0) + 1)  # past the {
    end = None
    while text[i] != "}":
        name, i = decoder.raw_decode(text, i)
        start = skip(skip(i) + 1)  # past the :
        end = decoder.raw_decode(text, start)[1]
        if name == key:
            return text[:start] + value + text[end:]
        i = skip(end)
        if text[i] == ",":
            i = skip(i + 1)
    line = f'"{key}": {value}'
    return text[:end] + ",\n  " + line + text[end:] if end else text[:first].rstrip() + "\n  " + line + "\n" + text[first:]


def _write_specials(root, change):
    """Sets the setting `specials` of the project at root to change(its list as the file has it)."""
    root = os.path.realpath(root)
    path = os.path.realpath(os.path.join(root, CONFIG))
    if not path.startswith(root + os.sep):
        raise ProjectError(f"{CONFIG} is a link out of the project; add the special value there by hand")
    with pinned(None):
        load(root)  # a file that cannot be read is never written over
    bom, text = "", "{\n}\n"
    if os.path.exists(path):
        with open(path, encoding="utf-8", newline="") as f:
            text = f.read()
        if text.startswith("\ufeff"):
            bom, text = text[0], text[1:]
    given = json.loads(text).get("specials", [])
    kinds = change(given if isinstance(given, list) else [])
    lines = ",\n".join("    " + json.dumps(k, ensure_ascii=False) for k in kinds)
    atomic_write(path, bom + _with_key(text, "specials", f"[\n{lines}\n  ]" if kinds else "[]"))


def _key_of(kind):
    return kind.get("key") if isinstance(kind, dict) else None


def put_special(root, given, key=None):
    """Writes a kind of special value into the project's settings file (made when there is none), in the
    place of the one called `key` (default: its own key), else last. ValueError when it will not do."""
    kind = special_kind(given)
    key = key or kind["key"]
    if kind["name"] == kind["key"]:
        del kind["name"]
    kind = {k: v for k, v in kind.items() if v is not None}  # as short as somebody would write it

    def change(kinds):
        keys = [_key_of(k) for k in kinds]
        if kind["key"] != key and kind["key"] in keys:
            raise ValueError(f"there is already a special value with the key '{kind['key']}'")
        if key in keys:
            return [kind if k == key else old for k, old in zip(keys, kinds)]
        if len(kinds) >= MAX_SPECIALS:
            raise ValueError(f"a project has at most {MAX_SPECIALS} kinds of special values")
        return kinds + [kind]

    _write_specials(root, change)


def delete_special(root, key):
    """Takes a kind of special value out of the project's settings file. The sprites keep theirs."""
    _write_specials(root, lambda kinds: [k for k in kinds if _key_of(k) != key])
