"""Special values: what a project says about single pixels ("sparks fly from here", "door = cellar").

A drawing holds them as (x, y, key, value) in canvas pixels (tqsprite.Drawing.specials): the key names
what is there, the value (text, a number, or None for a key that needs none) says more about it. A
pixel has at most one value for a key and any number of keys, and it need not have a color.

They reach the game in the PNGs an export writes, as a tEXt chunk `Specials`: a JSON list of
{"x", "y", "key", "value"?} where x and y are the pixel of that PNG, sorted by y, x and key. A sprite
without any gives the files it always gave.

Which keys a project uses, with a color and the kind of value of each, is its own business: the setting
`specials` (project.py). Nothing here depends on it.
"""
import json
import math
import re

PNG_KEY = "Specials"
KEY_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$")
KEY_RULE = "1 to 64 letters, digits, '_', '-', '.' and ':' (starting with a letter, digit or '_')"
MAX_TEXT = 1000  # characters in a value
MAX_COUNT = 1 << 16  # values on one drawing
_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")


def value_problem(value):
    """Why a value will not do, or None."""
    if value is None or (isinstance(value, int) and not isinstance(value, bool) and abs(value) < 1 << 53):
        return None
    if isinstance(value, float):
        return None if math.isfinite(value) else "a number must be finite"
    if isinstance(value, str):
        return None if len(value) <= MAX_TEXT else f"a text has at most {MAX_TEXT} characters"
    return "a value is a text or a number"


def _plain(value):
    """The one form of a value: 2.0 is 2, and text holds no lone surrogates."""
    if isinstance(value, float) and value.is_integer() and abs(value) < 1 << 53:
        return int(value)
    return _SURROGATE_RE.sub("", value) if isinstance(value, str) else value


def ordered(entries):
    """The entries as a tuple sorted by y, x and key; of two with one pixel and key the last counts."""
    at = {(y, x, key): (x, y, key, _plain(value)) for x, y, key, value in entries}
    return tuple(at[k] for k in sorted(at))


def parse(items, width, height):
    """The entries of a file's [[x, y, key] or [x, y, key, value], ...] on a width x height canvas.
    ValueError says what is wrong."""
    if not isinstance(items, list) or len(items) > MAX_COUNT:
        raise ValueError(f"must be a list of at most {MAX_COUNT}")
    out = []
    for item in items:
        if not isinstance(item, list) or not 3 <= len(item) <= 4:
            raise ValueError(f"each is [x, y, key] or [x, y, key, value], got {json.dumps(item)[:60]}")
        x, y, key = item[:3]
        value = item[3] if len(item) == 4 else None
        for v, size in ((x, width), (y, height)):
            if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v < size:
                raise ValueError(f"{json.dumps(item)[:60]} is not on the {width}x{height} canvas")
        if not isinstance(key, str) or not KEY_RE.match(key):
            raise ValueError(f"a key is {KEY_RULE}, got {json.dumps(key)[:60]}")
        problem = value_problem(value)
        if problem:
            raise ValueError(f"'{key}' at {x}, {y}: {problem}")
        out.append((x, y, key, value))
    return ordered(out)


def to_json(entries):
    """What parse() reads: a key without a value has three items."""
    return [[x, y, key] if value is None else [x, y, key, value] for x, y, key, value in entries]


def of_layers(sprite, layer_ids, frame):
    """The entries that the drawings of those layers show in one frame; where two layers have the same
    key on one pixel, the upper one counts, as with colors."""
    out = []
    for i in layer_ids:
        d = sprite.layers[i].drawing_at(frame)
        if d is not None:
            out += d.specials
    return ordered(out) if out else ()


def placed(cells, spots):
    """The entries of a sheet: those of each cell moved to where the cell is."""
    return ordered((x + sx, y + sy, key, value) for entries, (sx, sy) in zip(cells, spots) for x, y, key, value in entries)


def to_objects(entries):
    """The entries as a game reads them: [{"x", "y", "key", "value" (only when there is one)}]."""
    return [dict({"x": x, "y": y, "key": key}, **({} if value is None else {"value": value}))
            for x, y, key, value in entries]


def png_text(entries):
    """{"Specials": JSON} for the text of a PNG with those entries; {} without any. (ASCII only: a
    tEXt chunk is Latin-1.)"""
    if not entries:
        return {}
    return {PNG_KEY: json.dumps(to_objects(entries), separators=(",", ":"))}


def from_png_text(text, width, height):
    """(entries, warnings) that a PNG's text (png.read_text) holds. What cannot be read, from another
    program say, is a warning."""
    if PNG_KEY not in text:
        return (), []
    try:
        items = json.loads(text[PNG_KEY])
        if not isinstance(items, list) or not all(isinstance(i, dict) for i in items):
            raise ValueError("not a list of objects")
        return parse([[i.get("x"), i.get("y"), i.get("key"), i.get("value")] for i in items], width, height), []
    except (ValueError, RecursionError) as e:
        return (), [f"the special values in the PNG could not be read ({e}); they are left out"]


def check(entries, kinds):
    """What a project's kinds (the setting `specials`) say against the entries: [text]."""
    known = {k["key"]: k["value"] for k in kinds}
    out = []
    for x, y, key, value in entries:
        want = known.get(key, False)
        if want is False:
            problem = "is not a special value of this project"
        elif want is None:
            problem = None if value is None else "takes no value"
        elif value is None:
            problem = "needs a value"
        elif want == "number":
            problem = "needs a number" if isinstance(value, str) else None
        elif isinstance(want, list):
            problem = None if value in want else f"must be one of {', '.join(map(str, want))}"
        else:
            problem = None
        if problem:
            out.append(f"{x}, {y}: '{key}'{'' if value is None else f' = {value!r}'} {problem}")
    return out
