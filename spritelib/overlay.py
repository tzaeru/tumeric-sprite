"""The room overlay: what a room scene that uses a sprite holds, in the sprite's canvas coordinates.

room_overlay() finds the room scenes (scenes that inherit the project's base scene) that use one of
the sprite's game files, reads one of them and returns, translated so that (0, 0) is the canvas's
top-left pixel as the room places the sprite:

- walkable: the NavigationRegion2D polygons (outlines, or vertices + polygons without outlines);
- obstacles (StaticBody2D), with their CollisionShape2D / CollisionPolygon2D shapes;
- what the project's settings tell apart (`rooms.overlay` in tumeric-sprite.json; a kind it leaves
  out is not looked for): exits (a node with the property, or with the script, that the settings
  name), NPCs and pickups (a node with the property they name for each), each with its shapes, and
  entrances (nodes whose names start with the prefix they name);
- the spawn (the player node's position) and player: the first frame of the player's
  AnimatedSprite2D, where it sits relative to the player's position, and the feet (its Marker2D).

Positions add up along the node path, in the room and in the base scene it inherits. Shapes under a
rotation, scale or skew, unknown shape types and shapes kept in other files are not drawn: they are
listed in `skipped`. Read-only: nothing is ever written.
"""
import base64
import re
import zlib

from . import png, scenes
from .scenes import Resource, _unquote, from_res, load, to_res
from .tqsprite import project_files

_NUM = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")
_SUBRES = re.compile(r'\s*SubResource\(\s*"((?:[^"\\]|\\.)*)"\s*\)\s*')
_EXTRES = re.compile(r'\s*ExtResource\(\s*"((?:[^"\\]|\\.)*)"\s*\)\s*')
SHAPE_NODES = ("CollisionShape2D", "CollisionPolygon2D")


def _nums(text):
    return [float(v) for v in _NUM.findall(text or "")]


def _args(raw, kind):
    """The argument lists of every kind(...) in raw: 'PackedVector2Array' -> ['0, 0, 4, 0', ...]."""
    return re.findall(re.escape(kind) + r"\(([^()]*)\)", raw or "")


def _vec(raw, default):
    a = _args(raw, "Vector2") or _args(raw, "Vector2i")
    n = _nums(a[0]) if a else []
    return (n[0], n[1]) if len(n) == 2 else default


def _pairs(text):
    n = _nums(text)
    return [[n[i], n[i + 1]] for i in range(0, len(n) - 1, 2)]


def _num(raw, default):
    return float(raw) if raw and _NUM.fullmatch(raw.strip()) else default


class _Tree:
    """The room's nodes merged over the base scene's: path -> {prop: (raw, the Resource it is in)}."""

    def __init__(self, *resources):
        self.props, self.types, self.order = {}, {}, []
        for res in resources:
            for s in res.nodes:
                path = Resource.node_path(s)
                if path not in self.props:
                    self.props[path] = {}
                    self.order.append(path)
                self.props[path].update({k: (v, res) for k, v in s.props.items()})
                if "type" in s.attrs:
                    self.types[path] = _unquote(s.attrs["type"])

    def raw(self, path, key):
        return self.props.get(path, {}).get(key, (None, None))[0]

    def children(self, path, types=None):
        prefix = "" if path == "." else path + "/"
        return [p for p in self.order if p != "." and p.startswith(prefix) and "/" not in p[len(prefix):]
                and (types is None or self.types.get(p) in types)]

    def position(self, path):
        """(x, y) of the node in the scene, adding up its ancestors; None under a rotation, scale or skew."""
        x = y = 0.0
        parts = [] if path == "." else path.split("/")
        for p in ["."] + ["/".join(parts[:i]) for i in range(1, len(parts) + 1)]:
            if _num(self.raw(p, "rotation"), 0.0) or _num(self.raw(p, "skew"), 0.0) \
                    or _vec(self.raw(p, "scale"), (1.0, 1.0)) != (1.0, 1.0):
                return None
            dx, dy = _vec(self.raw(p, "position"), (0.0, 0.0))
            x, y = x + dx, y + dy
        return x, y


def _sub(res, raw):
    """The sub_resource section a SubResource("id") value names, or None."""
    m = _SUBRES.fullmatch(raw or "")
    if not m or res is None:
        return None
    return next((s for s in res.sections if s.kind == "sub_resource" and _unquote(s.attrs.get("id", "")) == m.group(1)),
                None)


def _shapes(tree, owner, skipped):
    """The shapes of the CollisionShape2D / CollisionPolygon2D children of owner, in scene coordinates."""
    out = []
    for path in tree.children(owner, SHAPE_NODES):
        pos = tree.position(path)
        if pos is None:
            skipped.append({"node": path, "reason": "rotated or scaled"})
            continue
        x, y = pos
        if tree.types[path] == "CollisionPolygon2D":
            pts = [[x + a, y + b] for a, b in _pairs("".join(_args(tree.raw(path, "polygon"), "PackedVector2Array")))]
            if len(pts) >= 3:
                out.append({"kind": "polygon", "points": pts,
                            "segments": _num(tree.raw(path, "build_mode"), 0.0) == 1})
            continue
        raw, res = tree.props[path].get("shape", (None, None))
        shape = _sub(res, raw)
        kind = _unquote(shape.attrs.get("type", "")) if shape else ""
        if kind == "RectangleShape2D":
            w, h = _vec(shape.props.get("size"), (20.0, 20.0))
            out.append({"kind": "rect", "x": x - w / 2, "y": y - h / 2, "w": w, "h": h})
        elif kind == "CircleShape2D":
            out.append({"kind": "circle", "x": x, "y": y, "r": _num(shape.props.get("radius"), 10.0)})
        elif kind == "CapsuleShape2D":  # as its bounding box
            r, h = _num(shape.props.get("radius"), 10.0), _num(shape.props.get("height"), 30.0)
            out.append({"kind": "rect", "x": x - r, "y": y - h / 2, "w": 2 * r, "h": h})
        else:
            why = f"{kind} is not drawn" if kind else ("no shape" if not raw else "its shape is in another file")
            skipped.append({"node": path, "reason": why})
    return out


def _walkable(tree, skipped):
    polys = []
    for path in tree.order:
        if tree.types.get(path) != "NavigationRegion2D":
            continue
        pos = tree.position(path)
        raw, res = tree.props[path].get("navigation_polygon", (None, None))
        nav = _sub(res, raw)
        if pos is None or nav is None:
            skipped.append({"node": path, "reason": "rotated or scaled" if pos is None else "its polygon is in another file"})
            continue
        found = [_pairs(a) for a in _args(nav.props.get("outlines"), "PackedVector2Array")]
        if not any(found):
            verts = _pairs("".join(_args(nav.props.get("vertices"), "PackedVector2Array")))
            found = [[verts[int(i)] for i in _nums(a) if 0 <= int(i) < len(verts)]
                     for a in _args(nav.props.get("polygons"), "PackedInt32Array")]
        found = [p for p in found if len(p) >= 3]
        if not found:
            skipped.append({"node": path, "reason": "no polygon in the scene (baked when the game runs)"})
        polys += [[[pos[0] + a, pos[1] + b] for a, b in p] for p in found]
    return polys


def _scene_names(root, skip):
    """uid -> res path of every scene in the project (for exits that name their target by uid)."""
    out = {}
    for path in project_files(root, (".tscn",), skip):
        res = load(path)
        if res is not None and res.uid():
            out[res.uid()] = to_res(root, path)
    return out


def _sprite_node(tree, path, files):
    """(x, y, centered) of a node that draws one of files (the sprite's SpriteFrames): its
    position in tree plus its offset. None when it draws none of them or is rotated or scaled."""
    raw, res = tree.props.get(path, {}).get("sprite_frames", (None, None))
    m = _EXTRES.fullmatch(raw or "")
    e = res.ext.get(m.group(1)) if m else None
    if not e or not (e["path"] in files or (e["uid"] and e["uid"] in files.values())):
        return None
    pos = tree.position(path)
    if pos is None:
        return None
    off = _vec(tree.raw(path, "offset"), (0.0, 0.0))
    return pos[0] + off[0], pos[1] + off[1], (tree.raw(path, "centered") or "true").strip() != "false"


def _origin(root, tree, uses, files, size):
    """(x, y) where the room puts the sprite's top-left pixel: through a node that draws one of
    its SpriteFrames, or an instance of one of its scenes. None when no use tells."""
    for u in uses:
        node = u["node"]
        if not node or node not in tree.props:
            continue
        got, at = None, (0.0, 0.0)
        if u["how"] == "property":
            got = _sprite_node(tree, node, files)
        elif u["how"] == "instance":
            sub, at = load(from_res(root, u["file"]) or ""), tree.position(node)
            inner = _Tree(sub) if sub and at is not None else None
            got = next((g for g in (_sprite_node(inner, p, files) for p in inner.order) if g), None) if inner else None
        if got is None:
            continue
        x, y, centered = got
        if centered:
            x, y = x - size[0] / 2, y - size[1] / 2
        return at[0] + x, at[1] + y
    return None


def _dicts(raw):
    """The top-level {...} items of a Godot array value, as text."""
    out, depth, start, quoted, i = [], 0, None, False, 0
    while raw and i < len(raw):
        c = raw[i]
        if quoted:
            if c == "\\":
                i += 1
            elif c == '"':
                quoted = False
        elif c == '"':
            quoted = True
        elif c in "[{(":
            depth += 1
            if c == "{" and depth == 2:
                start = i
        elif c in "]})":
            if c == "}" and depth == 2 and start is not None:
                out.append(raw[start:i + 1])
            depth -= 1
        i += 1
    return out


def _frame(root, res_path, animation):
    """{"w", "h", "rgba": base64 of zlib-compressed RGBA} of the first frame of an animation (or the
    first animation) in a SpriteFrames .tres; None when it cannot be read."""
    tres = load(from_res(root, res_path) or "")
    main = next((s for s in tres.sections if s.kind == "resource"), None) if tres else None
    anims = _dicts(main.props.get("animations", "")) if main else []
    pick = next((a for a in anims if re.search(r'"name":\s*&?"' + re.escape(animation or "") + '"', a)), None)
    m = re.search(r'"texture":\s*(\w+\("[^"]*"\))', pick or (anims[0] if anims else ""))
    if not m:
        return None
    tex, region = m.group(1), None
    atlas = _sub(tres, tex)
    if atlas is not None:
        tex = atlas.props.get("atlas", "")
        n = _nums("".join(_args(atlas.props.get("region"), "Rect2")))
        region = [int(v) for v in n] if len(n) == 4 else None
    e = _EXTRES.fullmatch(tex)
    e = tres.ext.get(e.group(1)) if e else None
    path = from_res(root, e["path"]) if e else None
    try:
        with open(path or "", "rb") as f:
            w, h, rgba = png.decode(f.read())
    except (OSError, ValueError):
        return None
    x, y, fw, fh = region or (0, 0, w, h)
    x, y = max(0, x), max(0, y)
    fw, fh = min(fw, w - x), min(fh, h - y)
    if fw <= 0 or fh <= 0:
        return None
    crop = b"".join(rgba[((y + r) * w + x) * 4:((y + r) * w + x + fw) * 4] for r in range(fh))
    return {"w": fw, "h": fh, "rgba": base64.b64encode(zlib.compress(crop)).decode("ascii"), "frames": res_path}


def _player(root, tree, player, skipped):
    """The player stand-in: its first frame, where its top-left sits relative to the player's
    position (anchor) and where the feet are (the Marker2D)."""
    sprite = next(iter(tree.children(player, ("AnimatedSprite2D",))), None)
    raw, res = tree.props.get(sprite, {}).get("sprite_frames", (None, None))
    m = _EXTRES.fullmatch(raw or "")
    e = res.ext.get(m.group(1)) if m and res else None
    anim = (tree.raw(sprite, "animation") or "").strip().lstrip("&")
    frame = _frame(root, e["path"], _unquote(anim)) if e else None
    if frame is None:
        skipped.append({"node": f"{player}/{sprite.rsplit('/', 1)[-1]}" if sprite else player,
                        "reason": "the player's picture could not be read"})
        return None
    x, y = _vec(tree.raw(sprite, "position"), (0.0, 0.0))
    ox, oy = _vec(tree.raw(sprite, "offset"), (0.0, 0.0))
    if (tree.raw(sprite, "centered") or "true").strip() != "false":
        ox, oy = ox - frame["w"] // 2, oy - frame["h"] // 2
    marker = next(iter(tree.children(player, ("Marker2D",))), None)
    feet = _vec(tree.raw(marker, "position"), (0.0, 0.0)) if marker else (0.0, 0.0)
    return dict(frame, anchor=[x + ox, y + oy], feet=list(feet))


def room_overlay(root, sprite, outputs, scene=None):
    """{"rooms": [{"path", "name"}], "scene", "origin", "walkable", "exits", "entrances", "npcs",
    "pickups", "obstacles", "spawn", "player", "skipped", "error"} for the sprite (see the top of
    this file); scene: a project-relative room path to show instead of the first."""
    out = {"rooms": [], "scene": None, "origin": None, "walkable": [], "exits": [], "entrances": [], "npcs": [],
           "pickups": [], "obstacles": [], "spawn": None, "player": None, "skipped": [], "error": outputs.error}
    try:
        base_uid, player, _ = scenes.base_info(root)
    except scenes.SceneError as e:
        out["error"] = str(e)
        return out
    cfg = scenes.settings(root)
    base_scene, kinds = cfg["base_scene"], cfg["overlay"]
    uses = scenes.usage(outputs)
    rooms = []
    for u in uses:
        res = load(from_res(root, u["scene"]) or "")
        if u["scene"] not in rooms and u["scene"] != base_scene and res and scenes.is_room(res, base_uid, base_scene):
            rooms.append(u["scene"])
    out["rooms"] = [{"path": r[6:], "name": r.rsplit("/", 1)[-1][:-5]} for r in rooms]
    if not rooms:
        return out
    chosen = "res://" + scene if scene and "res://" + scene in rooms else rooms[0]
    out["scene"] = chosen[6:]
    room, base = load(from_res(root, chosen)), load(from_res(root, base_scene))
    tree = _Tree(base, room)
    skipped = out["skipped"]
    origin = _origin(root, tree, [u for u in uses if u["scene"] == chosen], outputs.current,
                     (sprite.width, sprite.height))
    if origin is None:
        origin = (0.0, 0.0)
        skipped.append({"node": ".", "reason": "where the room places the sprite is unknown: shown at 0, 0"})
    out["origin"] = list(origin)
    ox, oy = origin

    def shift(shapes):
        for s in shapes:
            if s["kind"] == "polygon":
                s["points"] = [[x - ox, y - oy] for x, y in s["points"]]
            else:
                s["x"], s["y"] = s["x"] - ox, s["y"] - oy
        return shapes

    def point(path):
        p = tree.position(path)
        if p is None:
            skipped.append({"node": path, "reason": "rotated or scaled"})
        return None if p is None else {"x": p[0] - ox, "y": p[1] - oy}

    out["walkable"] = [[[x - ox, y - oy] for x, y in p] for p in _walkable(tree, skipped)]
    # How the project tells its nodes apart: a property a node sets, a script it runs, how its name starts.
    exit_ = kinds["exit"] or {}
    exit_property, exit_script = exit_.get("property"), exit_.get("script")
    npc_property = (kinds["npc"] or {}).get("property")
    pickup_property = (kinds["pickup"] or {}).get("property")
    entrance_prefix = (kinds["entrance"] or {}).get("name_prefix")
    names = None
    for path in tree.order:
        name = path.rsplit("/", 1)[-1]
        props = tree.props[path]
        script = props.get("script", (None, None))
        m = _EXTRES.fullmatch(script[0] or "")
        script = script[1].ext.get(m.group(1), {}).get("path", "") if m else ""
        if (exit_property and exit_property in props) or (exit_script and script.endswith("/" + exit_script.lstrip("/"))):
            target = _unquote((tree.raw(path, exit_property) or "").strip()) if exit_property else ""
            if target.startswith("uid://"):
                names = _scene_names(root, outputs.skip) if names is None else names
                target = names.get(target, target)
            label = target.rsplit("/", 1)[-1][:-5] if target.endswith(".tscn") else target or "?"
            out["exits"].append({"node": path, "label": label, "target": target, "shapes": shift(_shapes(tree, path, skipped))})
        elif npc_property and npc_property in props:
            out["npcs"].append({"node": path, "label": _unquote(tree.raw(path, npc_property).strip()),
                                "shapes": shift(_shapes(tree, path, skipped))})
        elif pickup_property and pickup_property in props:
            out["pickups"].append({"node": path, "label": _unquote(tree.raw(path, pickup_property).strip()),
                                   "shapes": shift(_shapes(tree, path, skipped))})
        elif tree.types.get(path) == "StaticBody2D":
            shapes = shift(_shapes(tree, path, skipped))
            if shapes:
                out["obstacles"].append({"node": path, "label": name, "shapes": shapes})
        elif entrance_prefix and name.startswith(entrance_prefix):
            p = point(path)
            if p:
                out["entrances"].append(dict(p, node=path, label=name))
    if player and player in tree.props:
        out["spawn"] = point(player)
        out["player"] = _player(root, tree, player, skipped)
    return out
