"""Where a sprite's game files are used in the Godot project, and adding a room sprite to a room.

Reads Godot text resources (.tscn/.tres) directly; Godot need not run. Three jobs:

- usage(): which scenes and resources reference a sprite's outputs (by res:// path or uid), from
  which nodes, with the animation and autoplay those nodes ask for; problems() turns that into
  "this scene plays an animation the new export no longer has" and "this scene uses a file this
  sprite no longer writes".
- delete_stale(): removes outputs an earlier export of a sprite wrote and this one does not (or,
  after a rename, Outputs.retire(): all of the old sprite's outputs the new export does not
  write), but only the ones that are provably the sprite's own (marker, source, unedited) and that
  no other file in the project mentions. A room's folder that this empties goes too.
- add_to_room(): inserts the room sprite's scenes into a room scene (one that inherits the
  project's base scene): `<name>.tscn` as the room's first child, behind everything, and
  `<name>-front.tscn` right after the player. With a light mask (`<name>/light.png`, from the
  sprite's Light layer) and a root without the light property that the project's settings name
  (`rooms.light_property`), the root gets `<that property> = ExtResource(...)` too. Additive:
  ext_resource lines, node sections and that one property line are added; nothing else in the file
  changes but the header's load_steps, if it has one.

What a room is comes from the project's settings (`rooms` in tumeric-sprite.json, project.py): the
base scene, the player node and the light property. Without them the project has no rooms.

The parser keeps exact offsets of every [section] so an insertion leaves the rest of the file
byte-for-byte alone. Multi-line strings and values are handled (a line starting with "[" inside a
string is not a section).
"""
import os
import re
import secrets

from . import godot, project, strips
from .godot import _esc, _read, _unescape, side_files
from .tqsprite import FileCache, atomic_write, path_problem, project_files

NO_ROOMS = f"rooms are not set up in {project.CONFIG}"
TEXT_EXTS = (".tscn", ".tres")
# Files whose text may mention a game file (res:// path or uid); delete_stale() searches them all.
REFERENCE_EXTS = (".tscn", ".tres", ".scn", ".res", ".gd", ".cs", ".gdshader", ".cfg", ".godot", ".json")
MAX_SCAN = 32 << 20  # larger files are not parsed

_STR = r'"(?:[^"\\]|\\.)*"'
_ATTR = re.compile(r'\s*([\w/]+)=(' + _STR + r'|\w+\((?:[^()"]|' + _STR + r')*\)|\[(?:[^\]"]|' + _STR
                   + r')*\]|[^\s\]]+)')
_PROP = re.compile(r"([\w/:.\-]+) = ")
_EXTRES = re.compile(r'ExtResource\(\s*"((?:[^"\\]|\\.)*)"\s*\)')
_NAME_VALUE = re.compile(r'^&?"((?:[^"\\]|\\.)*)"$')


class SceneError(Exception):
    pass


def _unquote(v):
    if len(v) >= 2 and v[0] == '"' and v[-1] == '"':
        return _unescape(v[1:-1])
    return v


# ---------------------------------------------------------------- parsing

class Section:
    """One [kind attrs...] section: header attributes, properties (raw value text) and the offsets
    of the header line and of the whole section (up to the next section)."""

    __slots__ = ("kind", "attrs", "props", "start", "body", "end")

    def __init__(self, kind, attrs, start, body):
        self.kind, self.attrs, self.props = kind, attrs, {}
        self.start, self.body, self.end = start, body, body


def _header(text, i):
    """Inner text of a section header starting at text[i] == '[' (one line; brackets and strings
    inside it balanced), or None when the line is not a header."""
    j, n, quoted, depth = i + 1, len(text), False, 1
    while j < n:
        c = text[j]
        if c == "\n":
            return None
        if quoted:
            if c == "\\":
                j += 1
            elif c == '"':
                quoted = False
        elif c == '"':
            quoted = True
        elif c == "[":
            depth += 1
        elif c == "]":
            depth -= 1
            if not depth:
                return text[i + 1:j]
        j += 1
    return None


def _value_end(text, i):
    """Offset of the line end that closes the value starting at i (strings and brackets balanced)."""
    n, depth, quoted = len(text), 0, False
    while i < n:
        c = text[i]
        if quoted:
            if c == "\\":
                i += 1
            elif c == '"':
                quoted = False
        elif c == '"':
            quoted = True
        elif c in "[{(":
            depth += 1
        elif c in "]})":
            depth -= 1
        elif c == "\n" and depth <= 0:
            return i
        i += 1
    return n


def parse(text):
    """[Section] of a Godot text resource (.tscn/.tres)."""
    sections, current, i, n = [], None, 0, len(text)
    while i < n:
        eol = text.find("\n", i)
        eol = n if eol < 0 else eol
        if text.startswith("[", i):
            inner = _header(text, i)
            m = re.match(r"(\w+)", inner or "")
            if m:
                if current is not None:
                    current.end = i
                attrs = {k: v for k, v in _ATTR.findall(inner[m.end():])}
                current = Section(m.group(1), attrs, i, min(eol + 1, n))
                sections.append(current)
                i = current.body
                continue
        m = _PROP.match(text, i)
        if m and current is not None:
            vend = _value_end(text, m.end())
            current.props[m.group(1)] = text[m.end():vend]
            i = min(vend + 1, n)
            continue
        i = eol + 1
    if current is not None:
        current.end = n
    return sections


class Resource:
    """A parsed .tscn/.tres: header, ext_resources by id and nodes with their paths."""

    def __init__(self, text):
        self.text = text
        self.sections = parse(text)
        self.header = self.sections[0] if self.sections and self.sections[0].kind in ("gd_scene", "gd_resource") else None
        self.ext = {}  # id -> {"path", "uid", "type"}
        self.nodes = []  # sections of kind node, with .path set
        for s in self.sections:
            if s.kind == "ext_resource":
                a = s.attrs
                self.ext[_unquote(a.get("id", ""))] = {"path": _unquote(a.get("path", "")),
                                                       "uid": _unquote(a.get("uid", "")),
                                                       "type": _unquote(a.get("type", ""))}
            elif s.kind == "node":
                self.nodes.append(s)

    def uid(self):
        return _unquote(self.header.attrs.get("uid", "")) if self.header else ""

    @staticmethod
    def node_path(node):
        """'.' for the root, 'A' for a child of the root, 'A/B' deeper."""
        name, parent = _unquote(node.attrs.get("name", "")), node.attrs.get("parent")
        if parent is None:
            return "."
        parent = _unquote(parent)
        return name if parent == "." else f"{parent}/{name}"

    def root(self):
        return next((s for s in self.nodes if "parent" not in s.attrs), None)

    def instance_of(self, node):
        """The ext_resource a node instances ({"path", "uid", ...}), or None."""
        m = _EXTRES.fullmatch(node.attrs.get("instance", ""))
        return self.ext.get(m.group(1)) if m else None


_cache = FileCache(2048)


def load(path):
    """Resource of the file at path (cached by mtime and size), or None when unreadable."""
    def parse_file():
        with open(path, "rb") as f:
            return Resource(f.read().decode("utf-8", "replace"))

    try:
        st = os.stat(path)
        return _cache.get(path, parse_file, st) if st.st_size <= MAX_SCAN else None
    except OSError:
        return None


def to_res(root, path):
    return "res://" + os.path.relpath(path, root).replace(os.sep, "/")


def from_res(root, res):
    return os.path.join(root, *res[6:].split("/")) if res.startswith("res://") else None


# ---------------------------------------------------------------- a sprite's outputs

def file_uid(path):
    """The uid Godot knows a file by: a .tres/.tscn header uid, a PNG's .import uid, a .uid file."""
    if path.endswith(TEXT_EXTS):
        res = load(path)
        uid = res.uid() if res else ""
        if uid:
            return uid
    if path.endswith(".png"):
        return godot.import_uid(path) or ""
    try:
        with open(path + ".uid", encoding="utf-8") as f:
            uid = f.read().strip()
        return uid if godot.uid_from_text(uid) else ""
    except (OSError, UnicodeDecodeError):
        return ""


def output_paths(sprite, source_path, root):
    """(folder, dir res path, [res paths]) of the game files that an export of the sprite writes,
    Godot's or strips."""
    module = strips if sprite.export["mode"] == strips.MODE else godot
    return module.output_paths(sprite, source_path, root)


class Outputs:
    """A saved sprite's game files: the current ones (what export() writes) and stale ones (an
    earlier export wrote them, the current one does not, into the export folder or a room's folder
    in it), each {res: uid}."""

    def __init__(self, sprite, source_path, project_root, extra_dirs=()):
        self.root = os.path.realpath(project_root)
        self.skip = project.load(self.root).skip  # the folders the project's files are not looked for in
        self.source_res = godot.res_path(source_path, self.root)
        self.animations = [a[0] for a in godot.animations(sprite)]
        self.error = None
        try:
            folder, dir_res, files = output_paths(sprite, source_path, self.root)
        except godot.ExportError as e:
            folder, dir_res, files, self.error = None, None, [], str(e)
        folders = [(folder, dir_res)] if folder else []
        for d in extra_dirs:
            try:
                folders.append(godot.export_folder(self.root, d))
            except godot.ExportError:
                pass
        self.current = {res: self._uid(res) for res in files}
        self.stale = {res: self._uid(res) for f, d in folders
                      for _, res in godot.own_outputs(f, d, self.source_res) if res not in self.current}

    def _uid(self, res):
        path = from_res(self.root, res)
        return file_uid(path) if path and os.path.isfile(path) else ""

    def all(self):
        return {**self.current, **self.stale}

    def retire(self, keep=()):
        """For a sprite whose source file is gone (renamed): every output, current or stale, now
        counts as stale, except the res paths in keep (another export writes them now), so that
        delete_stale() can delete them. Returns self."""
        self.stale = {res: uid for res, uid in self.all().items() if res not in keep}
        self.current = {}
        return self


# ---------------------------------------------------------------- usage

def _name_value(raw):
    m = _NAME_VALUE.match(raw.strip()) if raw else None
    return _unescape(m.group(1)) if m else None


def usage(outputs):
    """[{scene, node, file, animation, autoplay, how}] for every place in the project that uses
    one of outputs.all(): a node property (how: "property"), an instance (how: "instance"), a
    property of a node inside such an instance (how: "override"), or a resource that only
    lists it (node None, how: "resource"). scene/file are res paths, node a node path or None.
    The outputs' own files (one generated scene using its SpriteFrames) are not listed."""
    files = outputs.all()
    by_path = set(files)
    by_uid = {uid: res for res, uid in files.items() if uid}
    out = []
    for path in project_files(outputs.root, TEXT_EXTS, outputs.skip):
        scene = to_res(outputs.root, path)
        if scene in by_path:
            continue
        res = load(path)
        if res is None:
            continue
        hits = {}  # ext id -> output res
        for ext_id, e in res.ext.items():
            target = by_uid.get(e["uid"]) or (e["path"] if e["path"] in by_path else None)
            if target:
                hits[ext_id] = target
        if not hits:
            continue
        used = set()
        instances = {}  # node path -> output res
        for node in res.nodes:
            npath = Resource.node_path(node)
            anim, auto = _name_value(node.props.get("animation")), _name_value(node.props.get("autoplay"))
            m = _EXTRES.fullmatch(node.attrs.get("instance", ""))
            if m and m.group(1) in hits:
                instances[npath] = hits[m.group(1)]
                used.add(m.group(1))
                out.append({"scene": scene, "node": npath, "file": hits[m.group(1)], "animation": None,
                            "autoplay": None, "how": "instance"})
                continue
            direct = False
            for key, raw in node.props.items():
                for ext_id in _EXTRES.findall(raw):
                    if ext_id in hits:
                        used.add(ext_id)
                        direct = True
                        out.append({"scene": scene, "node": npath, "file": hits[ext_id], "animation": anim,
                                    "autoplay": auto, "how": "property", "property": key})
            owner = next((p for p in instances if npath.startswith(p + "/")), None)
            if not direct and owner and (anim or auto):
                out.append({"scene": scene, "node": npath, "file": instances[owner], "animation": anim,
                            "autoplay": auto, "how": "override"})
        for ext_id, target in hits.items():
            if ext_id not in used:
                out.append({"scene": scene, "node": None, "file": target, "animation": None, "autoplay": None,
                            "how": "resource"})
    return out


def problems(outputs, uses):
    """[{kind, scene, node, file, name?, text}] for uses that break with the current export:
    "animation" (a node asks for an animation the SpriteFrames no longer has) and "stale" (it
    uses a file this sprite no longer writes)."""
    have = set(outputs.animations)
    out = []
    for u in uses:
        where = f"{u['scene'][6:]}" + (f" › {u['node']}" if u["node"] and u["node"] != "." else "")
        short = u["file"].rsplit("/", 1)[-1]
        if u["file"] in outputs.stale:
            out.append(dict(u, kind="stale", text=f"{where} uses {short}, which this sprite no longer exports "
                                                  "(the old file is still there, so it shows the old picture)"))
            continue
        for key in ("animation", "autoplay"):
            name = u.get(key)
            if name and name not in have:
                label = "plays the animation" if key == "animation" else "autoplays"
                out.append(dict(u, kind="animation", name=name, text=(
                    f"{where} {label} “{name}”, which {short} no longer has "
                    f"(it has: {', '.join(outputs.animations)})")))
                break
    return out


# ---------------------------------------------------------------- deleting stale outputs

def delete_stale(outputs, files=None):
    """Delete stale outputs (all of outputs.stale, or the res paths in files) that are this
    sprite's own, unedited and mentioned by no other file in the project, with their side files
    (godot.side_files) and with the room's folder they were in, once that is empty.
    Returns {"deleted": [res], "kept": [{"file", "reason", "used_by": [res]}]}."""
    root = outputs.root
    wanted = list(outputs.stale) if files is None else list(dict.fromkeys(files))
    kept, candidates = [], {}
    for res in wanted:
        rel = res[6:] if isinstance(res, str) and res.startswith("res://") else None
        bad = rel is None or any(p in ("", ".", "..") for p in rel.split("/")) or path_problem(rel, outputs.skip)
        path = None if bad else from_res(root, res)
        if res in outputs.current:
            kept.append({"file": res, "reason": "the export still writes it", "used_by": []})
            continue
        if not path or not res.endswith((".png", ".tres", ".tscn")) or not os.path.isfile(path):
            kept.append({"file": str(res), "reason": "not found", "used_by": []})
            continue
        real = os.path.realpath(path)
        if not real.startswith(root + os.sep) or real != os.path.abspath(path):
            kept.append({"file": res, "reason": "not a plain file inside the project", "used_by": []})
            continue
        ours, src, edited = godot.owner_info(path)
        if not ours or not godot.same_source(src, outputs.source_res):
            kept.append({"file": res, "reason": "not exported from this sprite", "used_by": []})
            continue
        if edited:
            kept.append({"file": res, "reason": "edited in Godot after the export wrote it", "used_by": []})
            continue
        candidates[res] = {"path": path, "uid": file_uid(path)}

    # Who mentions each candidate (res path or uid), other than the candidates themselves and
    # Godot's side files of them.
    skip = {os.path.realpath(c["path"]) for c in candidates.values()}
    needles = {}
    for res, c in candidates.items():
        needles[res.encode("utf-8")] = res
        if c["uid"]:
            needles[c["uid"].encode("utf-8")] = res
    mentions = {res: set() for res in candidates}  # candidate -> res paths of files that mention it
    for path in project_files(root, REFERENCE_EXTS, outputs.skip):
        real = os.path.realpath(path)
        if real in skip:
            continue
        try:
            if os.path.getsize(path) > MAX_SCAN:
                continue
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            continue
        for needle, res in needles.items():
            if needle in data:
                mentions[res].add(to_res(root, path))
    # Candidates mentioned by another candidate go (or stay) together with it.
    for res, c in candidates.items():
        data = (_read(c["path"]) or b"") if c["path"].endswith(TEXT_EXTS) else b""
        for needle, other in needles.items():
            if other != res and needle in data:
                mentions[other].add(res)
    gone = set(candidates)
    changed = True
    while changed:
        changed = False
        for res in list(gone):
            if any(m not in gone for m in mentions[res]):
                gone.discard(res)
                changed = True
    deleted, notes = [], {k["file"]: k for k in kept}
    for res in wanted:
        if res not in candidates:
            continue
        if res not in gone:
            users = sorted(m for m in mentions[res] if m not in gone)
            notes[res] = {"file": res, "reason": "still used", "used_by": users}
            continue
        path = candidates[res]["path"]
        for p in [path] + side_files(path):
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass
        deleted.append(res)
        folder = os.path.dirname(path)
        if os.path.basename(path).startswith(os.path.basename(folder) + "-"):  # <name>/<name>-<layer>.*
            try:
                os.rmdir(folder)
            except OSError:  # not empty yet
                pass
    return {"deleted": deleted, "kept": [notes[r] for r in dict.fromkeys(map(str, wanted)) if r in notes]}


# ---------------------------------------------------------------- rooms

def settings(root):
    """The project's `rooms` settings (project.py); SceneError for a project without rooms."""
    cfg = project.load(root).rooms
    if cfg is None:
        raise SceneError(NO_ROOMS)
    return cfg


def base_info(root):
    """(uid, player node name, [names of the base scene root's children]) of the project's base
    scene; the player is the node the settings name, else the first CharacterBody2D. SceneError when
    the scene is missing (or the project has no rooms)."""
    cfg = settings(root)
    path = from_res(root, cfg["base_scene"])
    res = load(path) if path else None
    if res is None or res.root() is None:
        raise SceneError(f"{cfg['base_scene']} is missing, so rooms cannot be found")
    kids = [s for s in res.nodes if _unquote(s.attrs.get("parent", "\0")) == "."]
    names = [_unquote(s.attrs.get("name", "")) for s in kids]
    player = cfg["player_node"] if cfg["player_node"] in names else next(
        (n for n, s in zip(names, kids) if _unquote(s.attrs.get("type", "")) == "CharacterBody2D"), None)
    return res.uid(), player, names


def is_room(res, base_uid, base_scene):
    """Whether a parsed scene inherits the base scene (base_scene: its res path)."""
    root = res.root()
    e = res.instance_of(root) if root is not None else None
    return bool(e) and (e["path"] == base_scene or (base_uid and e["uid"] == base_uid))


def rooms(root):
    """[{"path": project-relative, "res", "name"}] of the scenes that inherit the base scene."""
    try:
        base_uid = base_info(root)[0]
    except SceneError:
        return []
    base = settings(root)["base_scene"]
    out = []
    for path in project_files(root, (".tscn",), project.load(root).skip):
        res = load(path)
        if res is not None and to_res(root, path) != base and is_room(res, base_uid, base):
            r = to_res(root, path)
            out.append({"path": r[6:], "res": r, "name": os.path.splitext(os.path.basename(path))[0]})
    return out


def _child_order(res, base_children):
    """Names of the room root's children in the order Godot builds them: the base scene's, then
    each node added to the root in file order, moved to its `index` when it has one."""
    order = list(base_children)
    for s in res.nodes:
        if _unquote(s.attrs.get("parent", "\0")) != ".":
            continue
        name = _unquote(s.attrs.get("name", ""))
        if name in order and "type" not in s.attrs and "instance" not in s.attrs:
            continue  # an override of a node the base scene has
        order.append(name)
        try:
            index = int(_unquote(s.attrs.get("index", "-1")))
        except ValueError:
            index = -1
        if 0 <= index < len(order) - 1:
            order.insert(index, order.pop())
    return order


def scene_files(outputs):
    """[(res, uid, front)] of the sprite's current .tscn outputs (back first)."""
    return [(r, uid, r.endswith("-front.tscn")) for r, uid in outputs.current.items() if r.endswith(".tscn")]


def light_file(outputs):
    """(res, uid) of the sprite's light mask (godot.light_unit), or None."""
    return next(((r, uid) for r, uid in outputs.current.items() if r.endswith("/" + godot.LIGHT_FILE)), None)


def room_light(root, outputs):
    """light_file() in a project that names the property a room's root takes it as; else None."""
    return light_file(outputs) if settings(root)["light_property"] else None


def room_status(root, room_rel, outputs):
    """Which of the sprite's scenes a room already references, and for its light mask whether the
    room's root has the project's light property (any value): {res: bool}."""
    res = load(os.path.join(root, *room_rel.split("/")))
    present = {}
    for r, uid, _ in scene_files(outputs):
        present[r] = bool(res) and any(e["path"] == r or (uid and e["uid"] == uid) for e in res.ext.values())
    light = room_light(root, outputs)
    if light:
        top = res.root() if res else None
        present[light[0]] = top is not None and settings(root)["light_property"] in top.props
    return present


def add_to_room(root, room_path, outputs):
    """Insert instances of the sprite's scenes into the room scene at room_path (absolute):
    `<name>.tscn` as the first child of the room's root and `<name>-front.tscn` right after the
    player node, and the light mask as the root's light property when it has none. Returns {"added":
    [{"file", "node", "index"} or, for the light, {"file", "node", "property"}], "already": [res],
    "order": [names]}.
    Raises SceneError (nothing written) when the room is not one, or already has them all."""
    room_res = to_res(root, room_path)
    with open(room_path, "rb") as f:
        raw = f.read()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise SceneError(f"{room_res} is not UTF-8 text") from None
    res = Resource(text)
    base_uid, player, base_children = base_info(root)
    base_scene, light_property = settings(root)["base_scene"], settings(root)["light_property"]
    if res.header is None or res.header.kind != "gd_scene" or not is_room(res, base_uid, base_scene):
        raise SceneError(f"{room_res} is not a room scene (it does not inherit {base_scene})")
    files = scene_files(outputs)
    if not files:
        raise SceneError("the sprite writes no scene: turn on “Also write a scene” in Game export… "
                         "and save")
    missing = [r for r, _, _ in files if not os.path.isfile(from_res(root, r))]
    if missing:
        raise SceneError(f"{', '.join(missing)} does not exist yet: save (or export) the sprite first")
    present = room_status(root, room_res[6:], outputs)
    todo = [(r, uid, front) for r, uid, front in files if not present[r]]
    already = [r for r, _, _ in files if present[r]]
    light = room_light(root, outputs)
    if light and not os.path.isfile(from_res(root, light[0])):
        raise SceneError(f"{light[0]} does not exist yet: save (or export) the sprite first")
    if light and present[light[0]]:
        already.append(light[0])
        light = None
    if not todo and not light:
        raise SceneError(f"{room_res} already has {' and '.join(r.rsplit('/', 1)[-1] for r in already)}")

    nl = "\r\n" if "\r\n" in text else "\n"
    order = _child_order(res, base_children)
    if player not in order and any(front for _, _, front in todo):
        raise SceneError(f"cannot find the player node in {room_res}, so the front layers have no place")
    taken_ids = {_unquote(i) for i in res.ext}
    used_unique = set(re.findall(r"\bunique_id=(\d+)", text))
    base_text = load(from_res(root, base_scene))
    if base_text is not None:
        used_unique |= set(re.findall(r"\bunique_id=(\d+)", base_text.text))

    def new_ext_id(n):
        while True:
            i = f"{n}_{''.join(secrets.choice('abcdefghijklmnopqrstuvwxyz0123456789') for _ in range(5))}"
            if i not in taken_ids:
                taken_ids.add(i)
                return i

    def new_unique():
        while True:
            u = str(secrets.randbelow((1 << 31) - 2) + 1)
            if u not in used_unique:
                used_unique.add(u)
                return u

    def node_name(base):
        name, n = base, 2
        while name in order:
            name, n = f"{base}{n}", n + 1
        return name

    ext_lines, node_secs, added = [], [], []
    n_ext = len(res.ext)
    for r, uid, front in todo:
        n_ext += 1
        ext_id = new_ext_id(n_ext)
        uid_attr = f' uid="{uid}"' if uid else ""
        ext_lines.append(f'[ext_resource type="PackedScene"{uid_attr} path="{_esc(r)}" id="{ext_id}"]')
        scene = load(from_res(root, r))
        root_node = scene.root() if scene else None
        name = node_name(_unquote(root_node.attrs.get("name", "")) if root_node is not None else
                         r.rsplit("/", 1)[-1][:-5])
        index = order.index(player) + 1 if front else 0
        order.insert(index, name)
        node_secs.append(f'[node name="{_esc(name)}" parent="." index="{index}" unique_id={new_unique()} '
                         f'instance=ExtResource("{ext_id}")]')
        added.append({"file": r, "node": name, "index": index})
    root_at, root_line = None, ""
    if light:  # the room's root keeps its colors where the mask is lit, in any mood
        n_ext += 1
        ext_id = new_ext_id(n_ext)
        uid_attr = f' uid="{light[1]}"' if light[1] else ""
        ext_lines.append(f'[ext_resource type="Texture2D"{uid_attr} path="{_esc(light[0])}" id="{ext_id}"]')
        top = res.root()
        root_at = top.body + len(text[top.body:top.end].rstrip())  # after its last property
        if root_at > top.body:
            root_line = nl + f'{light_property} = ExtResource("{ext_id}")'
        else:
            root_at, root_line = top.body, f'{light_property} = ExtResource("{ext_id}")' + nl
        added.append({"file": light[0], "node": _unquote(top.attrs.get("name", "")), "property": light_property})

    # ext_resources go after the last one; nodes after the last node section (before connections
    # and [editable] sections, which Godot writes after the nodes).
    exts = [s for s in res.sections if s.kind == "ext_resource"]
    ext_at = exts[-1].body if exts else res.header.body
    node_at = res.nodes[-1].end
    ext_block = "".join(l + nl for l in ext_lines)
    if not exts:
        ext_block = nl + ext_block
    node_block = "".join(nl + s + nl for s in node_secs)
    tail = text[node_at:]
    if not node_secs:
        pass
    elif node_at < len(text):  # a section follows: keep one blank line before it
        node_block = node_block.lstrip("\r\n") + nl
        if not text[:node_at].endswith(nl + nl):
            node_block = nl + node_block
    elif not text.endswith(nl):
        node_block = nl + node_block
    if root_at is None:
        root_at = node_at
    out = text[:ext_at] + ext_block + text[ext_at:root_at] + root_line + text[root_at:node_at] + node_block + tail
    m = re.search(r"\bload_steps=(\d+)", out[:res.header.body])
    if m:
        out = out[:m.start(1)] + str(int(m.group(1)) + len(ext_lines)) + out[m.end(1):]
    atomic_write(room_path, out.encode("utf-8"))
    return {"added": added, "already": already, "order": order}
