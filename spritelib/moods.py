"""A project's moods: `<name>.json` files in one folder, each `{"map": {"#rrggbb": "#rrggbb", ...}}`,
which the game reads to draw a room's colors as others (night, dusk, a memory). A color the map
leaves out stays as it is. Other keys in the file (a "_note") are the author's: a save changes only
"map" and keeps them, in their place.

A project turns moods on by naming the folder (`moods.dir` in tumeric-sprite.json, project.py).
Everything here works on that one folder: `folder` is its path, which the server checks is inside
the project, and `label` its name in the project ("art/moods"), for messages. The folder may hold
other JSON: a file is a mood only when it is an object with a "map" object, and only moods are
listed, read, written over, renamed and deleted. A file is only ever written whole (atomic_write),
and deleted only by delete(), one named file at a time.
"""
import hashlib
import json
import os
import re

from .tqsprite import atomic_write

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")  # a mood's name: its file name, and what the game calls it
HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
MAX_ENTRIES = 1 << 16
MAX_BYTES = 4 << 20


class MoodError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def name_problem(name):
    """Why a mood name will not do, or None."""
    if not isinstance(name, str) or not name:
        return "a mood needs a name"
    if not NAME_RE.match(name):
        return "a mood's name may only contain a-z, 0-9, '-' and '_' (and starts with a letter or digit)"
    return None


def _path(folder, name):
    problem = name_problem(name)
    if problem:
        raise MoodError(400, f"{problem}: {name!r}")
    return os.path.join(folder, name + ".json")


def _read(path):
    try:
        with open(path, "rb") as f:
            data = f.read(MAX_BYTES + 1)
    except FileNotFoundError:
        return None
    if len(data) > MAX_BYTES:
        raise MoodError(400, f"{os.path.basename(path)} is too large to be a mood")
    return data


def version(data):
    return None if data is None else hashlib.sha1(data).hexdigest()


def _parse(label, name, data):
    """The mood in a file's bytes; MoodError(409) for a file that is not one (no object with a "map"
    object: some other JSON of the project's)."""
    try:
        obj = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError):
        obj = None
    if not isinstance(obj, dict) or not isinstance(obj.get("map"), dict):
        raise MoodError(409, f"{label}/{name}.json is not a mood the editor can read (it wants "
                             '{"map": {"#rrggbb": "#rrggbb"}}); fix or delete it by hand')
    return obj


def clean_map(mapping):
    """The map as the file gets it: lowercase #rrggbb on both sides, colors that stay as they are left
    out, in the order given. MoodError(400) for anything else."""
    if not isinstance(mapping, dict):
        raise MoodError(400, 'a mood\'s map is {"#rrggbb": "#rrggbb", ...}')
    if len(mapping) > MAX_ENTRIES:
        raise MoodError(400, f"a mood maps at most {MAX_ENTRIES} colors")
    out = {}
    for a, b in mapping.items():
        bad = next((c for c in (a, b) if not (isinstance(c, str) and HEX_RE.match(c))), None)
        if bad is not None:
            raise MoodError(400, f"not a #rrggbb color: {bad!r}")
        a, b = a.lower(), b.lower()
        if a in out:
            raise MoodError(400, f"{a} is mapped twice")
        if a != b:
            out[a] = b
    return out


def listing(folder, label):
    """{"dir", "moods": [{"name", "version", "count"}], "skipped": [file names]} of the folder's .json
    files (sorted); a file whose name is not a mood name, or that is not a mood, is skipped."""
    moods, skipped = [], []
    try:
        names = sorted(os.listdir(folder))
    except OSError:
        names = []
    for n in names:
        if not n.endswith(".json") or not os.path.isfile(os.path.join(folder, n)):
            continue
        name = n[:-5]
        try:
            if name_problem(name):
                raise MoodError(400, "")
            data = _read(os.path.join(folder, n))
            count = len(_parse(label, name, data)["map"])
        except (MoodError, OSError):
            skipped.append(n)
            continue
        moods.append({"name": name, "version": version(data), "count": count})
    return {"dir": label, "moods": moods, "skipped": skipped}


def read(folder, label, name):
    """{"name", "map", "version", "keys", "unreadable"}: the map's #rrggbb entries in lowercase, the
    file's other keys (kept on save) and the entries that are not two #rrggbb colors (dropped on
    save)."""
    data = _read(_path(folder, name))
    if data is None:
        raise MoodError(404, f"{label}/{name}.json not found")
    obj = _parse(label, name, data)
    mapping, unreadable = {}, []
    for a, b in obj["map"].items():
        if isinstance(b, str) and HEX_RE.match(a) and HEX_RE.match(b):
            mapping[a.lower()] = b.lower()
        else:
            unreadable.append(a)
    return {"name": name, "map": mapping, "version": version(data), "keys": [k for k in obj if k != "map"],
            "unreadable": unreadable}


def write(folder, label, name, mapping, base=None, rename_from=None):
    """Write the mood's map. Without `base` the mood is new: its file must not exist yet. With it, the
    file (or with `rename_from`, that mood's file, which is then deleted) must still be that version,
    and its other keys are kept. Returns {"name", "version", "map"}."""
    mapping = clean_map(mapping)
    path = _path(folder, name)
    old_name = rename_from if rename_from and rename_from != name else None
    old_path = _path(folder, old_name) if old_name else path
    if old_name and os.path.lexists(path):
        raise MoodError(409, f"there is already a mood called {name}")
    old = _read(old_path)
    if base is None:
        if old is not None:  # a mood or not: a new mood never replaces a file
            raise MoodError(409, f"there is already a mood called {old_name or name}")
        obj = {"map": mapping}
    else:
        if old is None or version(old) != base:
            raise MoodError(409, f"{label}/{old_name or name}.json changed or went away since it was opened; "
                                 "close Moods and open it again")
        obj = _parse(label, old_name or name, old)
        obj["map"] = mapping  # in its place, with the other keys around it
    data = json.dumps(obj, indent=1, ensure_ascii=False).encode("utf-8") + b"\n"
    if old_name or data != old:
        atomic_write(path, data)
    if old_name:
        os.unlink(old_path)
    return {"name": name, "version": version(data), "map": mapping}


def delete(folder, label, name, base):
    """Delete this one mood's file, if it is still the version the user saw, and a mood."""
    path = _path(folder, name)
    old = _read(path)
    if old is None:
        raise MoodError(404, f"{label}/{name}.json not found")
    if version(old) != base:
        raise MoodError(409, f"{label}/{name}.json changed since it was opened; it was not deleted")
    _parse(label, name, old)
    os.unlink(path)
    return {"name": name, "deleted": True}
