"""GIMP palette (.gpl) files: a header, optional Name/Columns lines, `#` comments,
then one `R G B<whitespace>Name` line per color."""


class Palette:
    def __init__(self, name, colors, names):
        self.name = name
        self.colors = colors  # [(r, g, b), ...]
        self.names = names

    def index_of(self):
        """{(r, g, b): index}; the first index wins if a color repeats."""
        out = {}
        for i, c in enumerate(self.colors):
            out.setdefault(c, i)
        return out

    def nearest(self, r, g, b):
        """Index of the closest color by squared RGB distance (the first one on a tie)."""
        dist = [(pr - r) ** 2 + (pg - g) ** 2 + (pb - b) ** 2 for pr, pg, pb in self.colors]
        return dist.index(min(dist))


def parse_gpl(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != "GIMP Palette":
        raise ValueError("not a GIMP palette (first line must be 'GIMP Palette')")
    name, colors, names = "", [], []
    for n, line in enumerate(lines[1:], 2):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if s.startswith("Name:"):
            name = s[5:].strip()
            continue
        if s.startswith("Columns:"):
            continue
        parts = s.split(None, 3)
        try:
            r, g, b = (int(p) for p in parts[:3])
        except ValueError:
            raise ValueError(f"palette line {n}: expected 'R G B name', got {line!r}") from None
        if not all(0 <= v <= 255 for v in (r, g, b)):
            raise ValueError(f"palette line {n}: color values must be 0-255")
        colors.append((r, g, b))
        names.append(parts[3].strip() if len(parts) > 3 else "")
    if not colors:
        raise ValueError("palette has no colors")
    return Palette(name, colors, names)


def load_gpl(path):
    with open(path, encoding="utf-8") as f:
        return parse_gpl(f.read())
