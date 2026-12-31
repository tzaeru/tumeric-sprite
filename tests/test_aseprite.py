"""Tests for spritelib.aseprite.

Synthetic files built here cover the format variants (old chunk counts and palette chunks, raw cels,
grayscale, RGBA, groups, tags). The fixture project's .aseprite files (tests/fixtures.py: 8-bit
indexed, as older Aseprite versions save them) are imported and round-tripped, and when the
`aseprite` CLI is on PATH the results are checked against Aseprite's own rendering and metadata.
With $TUMERIC_SPRITE_TEST_PROJECT naming a real project, the .aseprite files in its sprites folder
get the same checks. Project files are only ever read; everything Aseprite touches is a copy in a
temp folder.
"""
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import zlib
from array import array
from unittest import mock

from spritelib import aseprite, gpl, png, project, tqsprite
from spritelib.tqsprite import Drawing, Layer, Sprite, SpriteError, Tag
from tests import fixtures
from tests.fixtures import (ase_file, cel_chunk, chunk, layer_chunk, linked_chunk, new_palette_chunk,
                            old_palette_chunk, string, tags_chunk, user_data_chunk)

PALETTE_PATH = fixtures.PALETTE
REAL_PROJECT = os.environ.get("TUMERIC_SPRITE_TEST_PROJECT")  # a real project to check as well, read only
ASEPRITE = shutil.which("aseprite")

TEST_PALETTE = gpl.parse_gpl("""GIMP Palette
Name: test
0 0 0\tBlack
255 255 255\tWhite
255 0 0\tRed
0 128 0\tGreen
""")
RED, WHITE, BLACK, GREEN = (bytes(c) + b"\xff" for c in ((255, 0, 0), (255, 255, 255), (0, 0, 0), (0, 128, 0)))
CLEAR = bytes(4)


def project_files():
    """[(label, file bytes, stem, palette)] of the Aseprite files the tests read as a project's own:
    the fixture project's and, with $TUMERIC_SPRITE_TEST_PROJECT, those in that project's sprites
    folder, each with its project's palette."""
    bundled = gpl.load_gpl(PALETTE_PATH)
    out = [(name, data, os.path.splitext(name)[0], bundled) for name, data in fixtures.aseprite_files().items()]
    if REAL_PROJECT:
        settings = project.load(REAL_PROJECT)
        palette = gpl.load_gpl(project.palette_path(os.path.join(settings.root, *settings.palette.split("/")),
                                                    settings.palette))
        for path in tqsprite.project_files(settings.root, aseprite.EXTENSIONS, settings.skip):
            rel = os.path.relpath(path, settings.root).replace(os.sep, "/")
            if rel.startswith(settings.sprites_dir + "/"):
                with open(path, "rb") as f:
                    out.append(("project: " + rel, f.read(), os.path.splitext(os.path.basename(path))[0], palette))
    return out


def pixels_of(sprite, layer, frame):
    """Full-canvas image of one layer as a list of 4-byte pixels."""
    img = tqsprite.layer_frame_image(sprite, layer, frame)
    return [img[i:i + 4] for i in range(0, len(img), 4)]


def warning_with(warnings, *parts):
    return any(all(p in w for p in parts) for w in warnings)


# ---------------------------------------------------------------- reading synthetic files

class ReadSyntheticTest(unittest.TestCase):
    def test_indexed_color_and_palette_chunks(self):
        # 16-bit chunk counts only, 6-bit palette chunk 0x000B, a raw cel and a compressed cel.
        pal64 = [(63, 0, 0), (63, 63, 63), (0, 0, 0), (0, 32, 0)]  # red, white, black, ~green
        data = ase_file(2, 2, 8, [(120, [
            old_palette_chunk(pal64, six_bit=True),
            layer_chunk("Background", flags=1 | 2 | 8),
            layer_chunk("Top"),
            cel_chunk(0, 0, 0, 2, 2, bytes([0, 1, 2, 3]), compressed=False),
            cel_chunk(1, 0, 0, 2, 2, bytes([0, 2, 0, 1])),
        ])], old_counts=True)
        sprite, warnings = aseprite.read(data, TEST_PALETTE)
        self.assertEqual(sprite.frames, [120])
        self.assertEqual([l.name for l in sprite.layers], ["Background", "Top"])
        # Index 0 is the transparent index, except on the background layer.
        self.assertEqual(pixels_of(sprite, 0, 0), [RED, WHITE, BLACK, GREEN])
        self.assertEqual(pixels_of(sprite, 1, 0), [CLEAR, BLACK, CLEAR, WHITE])
        # (0, 130, 0) is not in the palette: mapped to the nearest color, counted once.
        self.assertTrue(warning_with(warnings, "layer 'Background'", "1 pixel(s) in 1 color(s)"), warnings)
        self.assertEqual(len(warnings), 1, warnings)

        rgb = [(255, 0, 0), (255, 255, 255), (0, 0, 0), (0, 128, 0)]
        variants = {  # name: (palette chunks, transparent index, pixel indices, expected pixels)
            "6-bit chunk 0x0011 (as the spec names it)":
                ([old_palette_chunk([(0, 0, 0), (63, 0, 0), (0, 0, 0)], ctype=0x0011)], 0, [1, 2], [RED, BLACK]),
            "0x2019 wins over 0x0004": ([new_palette_chunk(rgb), old_palette_chunk([(0, 128, 0)] * 4)], 0, [1, 2],
                                        [WHITE, BLACK]),
            "0x0004 with skip": ([old_palette_chunk([(255, 0, 0), (0, 128, 0)], skip=5)], 0, [5, 6], [RED, GREEN]),
            "transparent index 1": ([new_palette_chunk(rgb[:3])], 1, [0, 1, 2], [RED, CLEAR, BLACK]),
        }
        for name, (chunks, tindex, indices, expected) in variants.items():
            with self.subTest(name):
                n = len(indices)
                data = ase_file(n, 1, 8, [(100, chunks + [layer_chunk("A"), cel_chunk(0, 0, 0, n, 1, bytes(indices))])],
                                tindex=tindex)
                sprite, warnings = aseprite.read(data, TEST_PALETTE)
                self.assertEqual((pixels_of(sprite, 0, 0), warnings), (expected, []))

    def test_rgba_and_grayscale_snap_to_the_palette(self):
        px = [(255, 0, 0, 255), (250, 5, 5, 255), (1, 2, 3, 0), (0, 0, 0, 100), (255, 255, 255, 200)]
        data = ase_file(5, 1, 32, [(100, [
            layer_chunk("A"),
            cel_chunk(0, 0, 0, 5, 1, b"".join(bytes(p) for p in px)),
        ])])
        sprite, warnings = aseprite.read(data, TEST_PALETTE)
        self.assertEqual(pixels_of(sprite, 0, 0), [RED, RED, CLEAR, bytes([0, 0, 0, 100]), bytes([255, 255, 255, 200])])
        self.assertTrue(warning_with(warnings, "2 half-transparent pixel(s) were kept"), warnings)
        self.assertTrue(warning_with(warnings, "1 pixel(s) in 1 color(s)", "#fa0505 -> Red"), warnings)
        data = ase_file(4, 1, 16, [(100, [
            layer_chunk("A"),
            cel_chunk(0, 0, 0, 4, 1, bytes([255, 255, 0, 255, 77, 0, 200, 255])),
        ])])
        sprite, warnings = aseprite.read(data, TEST_PALETTE)
        self.assertEqual(pixels_of(sprite, 0, 0), [WHITE, BLACK, CLEAR, WHITE])
        self.assertTrue(warning_with(warnings, "#c8c8c8 -> White"), warnings)

    def test_linked_and_identical_cels_share_a_drawing(self):
        red4 = RED * 4
        padded = CLEAR * 4 + CLEAR + RED + RED + CLEAR + CLEAR + RED + RED + CLEAR + CLEAR * 4
        frames = [
            (100, [layer_chunk("A"), cel_chunk(0, 1, 1, 2, 2, red4)]),
            (100, [linked_chunk(0, 0)]),
            (100, [cel_chunk(0, 1, 1, 2, 2, red4)]),            # identical bytes and position
            (100, [cel_chunk(0, 0, 0, 4, 4, padded)]),          # same visible pixels, padded
            (100, [cel_chunk(0, 1, 1, 2, 2, WHITE * 4)]),
            (100, []),
            (100, [cel_chunk(0, 0, 0, 2, 2, CLEAR * 4)]),       # fully transparent: no cel
            (100, [linked_chunk(0, 4)]),
        ]
        sprite, warnings = aseprite.read(ase_file(4, 4, 32, frames), TEST_PALETTE)
        layer = sprite.layers[0]
        self.assertEqual(layer.cels, [0, 0, 0, 0, 1, None, None, 1])
        self.assertEqual([(d.x, d.y, d.w, d.h) for d in layer.drawings], [(1, 1, 2, 2), (1, 1, 2, 2)])
        self.assertEqual(warnings, [])

    def test_groups_and_layer_flags(self):
        semi, odd = bytes([1, 2, 3, 40]), bytes([9, 8, 7, 255])
        data = ase_file(2, 1, 32, [(100, [
            layer_chunk("Trees", ltype=1, level=0),
            layer_chunk("Oak", level=1),
            layer_chunk("Inner", ltype=1, level=1, flags=2),     # hidden group
            layer_chunk("Leaf", level=2),
            layer_chunk("Sky", flags=1),                        # not editable
            layer_chunk("Ref flag", flags=3 | 64, opacity=90),
            layer_chunk("[ref] Photo", flags=3, opacity=128),
            cel_chunk(1, 0, 0, 1, 1, RED),
            cel_chunk(3, 1, 0, 1, 1, WHITE),
            cel_chunk(4, 0, 0, 2, 1, BLACK * 2),
            cel_chunk(5, 0, 0, 1, 1, semi),
            cel_chunk(6, 0, 0, 1, 1, odd),
        ])])
        sprite, warnings = aseprite.read(data, TEST_PALETTE)
        self.assertEqual([(l.name, l.visible, l.locked, l.reference, l.opacity) for l in sprite.layers], [
            ("Trees/Oak", True, False, False, 255),
            ("Trees/Inner/Leaf", False, False, False, 255),
            ("Sky", True, True, False, 255),
            ("Ref flag", True, False, True, 90),
            ("Photo", True, False, True, 128),
        ])
        # Reference layers keep their colors, even semi-transparent and off-palette ones.
        self.assertEqual([pixels_of(sprite, i, 0) for i in range(5)], [
            [RED, CLEAR], [CLEAR, WHITE], [BLACK, BLACK], [semi, CLEAR], [odd, CLEAR]])
        self.assertTrue(warning_with(warnings, "group 'Trees'", "flattened"), warnings)
        self.assertEqual([w for w in warnings if "group" not in w and " is hidden " not in w], [])

    def test_what_cannot_be_imported_is_dropped_with_a_warning(self):
        tiles = chunk(0x2004, struct.pack("<HHHHHHB3x", 3, 2, 0, 0, 0, 0, 255) + string("Tiles")
                      + struct.pack("<I", 0))
        tilemap_cel = chunk(0x2005, struct.pack("<HhhBHh5xHHH", 3, 0, 0, 255, 3, 0, 1, 1, 32) + bytes(32))
        damaged_cel = chunk(0x2005, struct.pack("<HhhBHh5xHH", 4, 0, 0, 255, 2, 0, 2, 2) + b"garbage")
        data = ase_file(2, 2, 32, [(100, [
            layer_chunk("Faded", opacity=128),
            layer_chunk("Multiply", blend=1),
            layer_chunk("Cels"),
            tiles,
            layer_chunk("Damaged"),
            cel_chunk(0, 0, 0, 1, 1, RED),
            cel_chunk(1, 0, 0, 1, 1, RED),
            cel_chunk(2, -1, -1, 3, 3, RED * 9, opacity=100, z=2),
            tilemap_cel,
            damaged_cel,
        ]), (100, [
            cel_chunk(2, 5, 5, 1, 1, RED),                      # entirely outside: dropped
        ])])
        sprite, warnings = aseprite.read(data, TEST_PALETTE)
        for parts in [("layer 'Faded'", "opacity 128"), ("layer 'Multiply'", "multiply"),
                      ("layer 'Cels'", "cel opacity", "frame 1"), ("layer 'Cels'", "z-index"),
                      ("layer 'Cels'", "cut off", "frame 1"), ("layer 'Cels'", "outside the canvas was dropped", "frame 2"),
                      ("layer 'Tiles'", "tilemap"), ("layer 'Damaged'", "damaged")]:
            self.assertTrue(warning_with(warnings, *parts), (parts, warnings))
        self.assertEqual(sprite.layers[0].opacity, 255)
        cels = sprite.layers[2]
        self.assertEqual(cels.cels, [0, None])
        self.assertEqual(cels.drawings[0].key()[:4], (0, 0, 2, 2))
        self.assertEqual([l.cels for l in sprite.layers[3:]], [[None, None], [None, None]])
        # Layer opacity only counts when the header says it is valid.
        _, warnings = aseprite.read(ase_file(1, 1, 32, [(100, [layer_chunk("A", opacity=7)])], flags=0),
                                    TEST_PALETTE)
        self.assertEqual(warnings, [])

    def test_tags(self):
        frames = [(100, [
            tags_chunk([
                ("walk", 0, 1, 0, 0, (0, 0, 0)),
                ("jump", 1, 2, 3, 3, (10, 20, 30)),
                ("walk", 2, 9, 1, 1, (0, 0, 0)),
                (" ", 0, 0, 2, 0, (0, 0, 0)),
            ]),
            user_data_chunk(rgb=(224, 164, 88)),
            user_data_chunk(text="no color here"),
            user_data_chunk(rgb=(0, 0, 0)),
            user_data_chunk(rgb=(1, 2, 3)),
            layer_chunk("A"),
        ]), (100, []), (100, [])]
        sprite, warnings = aseprite.read(ase_file(1, 1, 32, frames), TEST_PALETTE)
        got = [(t.name, t.from_, t.to, t.direction, t.loop, t.color) for t in sprite.tags]
        self.assertEqual(got, [
            ("walk", 0, 1, "forward", True, "#e0a458"),       # color from the 1.3 user data chunk
            ("jump", 1, 2, "pingpong", False, "#0a141e"),     # no user data color: deprecated rgb
            ("walk 2", 2, 2, "reverse", False, None),         # renamed, clipped; black = no color
            ("Tag 4", 0, 0, "pingpong", True, "#010203"),
        ])
        self.assertTrue(warning_with(warnings, "'jump'", "ping-pong reverse"), warnings)
        self.assertTrue(warning_with(warnings, "'jump'", "3 times"), warnings)
        self.assertTrue(warning_with(warnings, "renamed to 'walk 2'"), warnings)
        self.assertTrue(warning_with(warnings, "'walk 2'", "cut off"), warnings)
        self.assertFalse(warning_with(warnings, "'walk 2'", "times"), warnings)

    def test_defaults(self):
        # A frame without a duration of its own takes the header's speed.
        data = ase_file(1, 1, 32, [(0, [layer_chunk("A")]), (40, [])], speed=70)
        self.assertEqual(aseprite.read(data, TEST_PALETTE)[0].frames, [70, 40])

        # Rooms (at least 320x180, two or more layers that are not references) export by layer.
        def two_layers(w, h, ref=False):
            return ase_file(w, h, 32, [(100, [layer_chunk("A"), layer_chunk("[ref] B" if ref else "B")])])
        self.assertEqual(aseprite.read(two_layers(320, 180), TEST_PALETTE)[0].export["mode"], "layers")
        self.assertEqual(aseprite.read(two_layers(320, 179), TEST_PALETTE)[0].export["mode"], "sprite")
        self.assertEqual(aseprite.read(two_layers(480, 270, ref=True), TEST_PALETTE)[0].export["mode"],
                         "sprite")
        self.assertEqual(aseprite.read(two_layers(8, 8), TEST_PALETTE)[0].export["name"], "")
        self.assertEqual(aseprite.read(two_layers(8, 8), TEST_PALETTE, name="Metsä Room")[0].export["name"],
                         "metsa-room")
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "Big Tree.ase")
            with open(path, "wb") as f:
                f.write(two_layers(8, 8))
            sprite, _ = aseprite.read(path, TEST_PALETTE)
        self.assertEqual(sprite.export, dict(tqsprite.default_export(), name="big-tree"))
        tqsprite.from_json(tqsprite.to_json(sprite))  # the defaults validate

    def test_bad_files(self):
        good = ase_file(2, 2, 32, [(100, [layer_chunk("A"), cel_chunk(0, 0, 0, 2, 2, RED * 4)])])
        for data, text in [
            (b"nope", "not an Aseprite file"),
            (b"\0" * 128, "not an Aseprite file"),
            (good[:4] + b"\0\0" + good[6:], "not an Aseprite file"),
            (good[:12] + struct.pack("<H", 24) + good[14:], "color depth"),
            (good[:140], "ends before frame"),
            (good[:-10], "truncated"),
            (ase_file(2, 1, 32, [(100, [])] * 1001), "1001 frames"),
            (ase_file(2, 1, 32, [(100, [layer_chunk(f"L{i}") for i in range(257)])]), "more than 256 layers"),
        ]:
            with self.subTest(text=text), self.assertRaises(SpriteError) as cm:
                aseprite.read(data, TEST_PALETTE)
            self.assertIn(text, str(cm.exception))


class HostileFileTest(unittest.TestCase):
    """Small files that would cost far more memory or time than their size."""

    def read_quickly(self, data):
        start = time.monotonic()
        try:
            return aseprite.read(data, TEST_PALETTE)
        finally:
            self.assertLess(time.monotonic() - start, 2)

    def test_hostile_files_stay_cheap(self):
        # A cel of 0 pixels holding 256 MiB of zeros, and a cel over the pixel limit: both skipped.
        bomb = zlib.compressobj(9)
        z = b"".join(bomb.compress(bytes(1 << 24)) for _ in range(16)) + bomb.flush()
        empty = chunk(0x2005, struct.pack("<HhhBHh5xHH", 0, 0, 0, 255, 2, 0, 0, 1) + z)
        big = chunk(0x2005, struct.pack("<HhhBHh5xHH", 1, 0, 0, 255, 2, 0, 4097, 4096) + zlib.compress(b""))
        # 3000 animations of the same name each get a name of their own.
        tags = tags_chunk([("same", 0, 0, 0, 0, (0, 0, 0))] * 3000)
        sprite, warnings = self.read_quickly(ase_file(2, 1, 32, [(100, [
            tags, layer_chunk("A"), layer_chunk("B"), empty, big])]))
        self.assertEqual([l.cels for l in sprite.layers], [[None], [None]])
        self.assertTrue(warning_with(warnings, "a cel over 16777216 pixels was skipped"), warnings)
        self.assertEqual([t.name for t in sprite.tags[:2]] + [sprite.tags[-1].name], ["same", "same 2", "same 3000"])
        # A palette chunk that claims 4 billion colors; only the one it holds is used.
        body = struct.pack("<III8x", 0xFFFFFFFF, 0, 0) + struct.pack("<HBBBB", 0, 255, 0, 0, 255)
        sprite, _ = self.read_quickly(ase_file(2, 1, 8, [(100, [chunk(0x2019, body), layer_chunk("A"),
                                                                 cel_chunk(0, 0, 0, 2, 1, bytes([0, 1]))])], tindex=5))
        self.assertEqual(pixels_of(sprite, 0, 0), [RED, BLACK])
        # The most frames allowed, and the pixel budget over all cels.
        self.read_quickly(ase_file(2, 1, 32, [(100, [])] * 1000))
        cels = ase_file(2, 1, 32, [(100, [layer_chunk("A"), cel_chunk(0, 0, 0, 2, 1, RED * 2)]),
                                   (100, [cel_chunk(0, 0, 0, 2, 1, WHITE * 2)])])
        with mock.patch.object(tqsprite, "MAX_PIXEL_BYTES", 16):
            aseprite.read(cels, TEST_PALETTE)
        with mock.patch.object(tqsprite, "MAX_PIXEL_BYTES", 15), self.assertRaises(SpriteError) as cm:
            aseprite.read(cels, TEST_PALETTE)
        self.assertIn("MiB of pixels", str(cm.exception))


# ---------------------------------------------------------------- writing

def sample_sprite():
    """Features the round trip must keep: hidden, locked, reference, tags, holds, gaps, padding."""
    face = (RED * 3 + WHITE + BLACK + WHITE + RED * 3)
    padded = CLEAR * 5 + CLEAR + GREEN * 3 + CLEAR + CLEAR * 5   # 5x3 with a transparent border
    photo = bytes([10, 20, 30, 100, 200, 150, 100, 255]) * 2   # semi-transparent, off-palette
    layers = [
        Layer("Body", [0, 0, 1, None, 0], [Drawing(1, 1, 3, 3, face), Drawing(0, 0, 5, 3, padded)]),
        Layer("Hidden", [None, 0, 0, 0, 0], [Drawing(4, 4, 1, 1, GREEN)], visible=False, locked=True),
        Layer("Sketch", [0, 0, 0, 0, 0], [Drawing(0, 0, 2, 2, photo)], reference=True, opacity=128),
        Layer("Empty", [None] * 5, []),
        Layer("Tötterö", [0, None, 0, None, 0], [Drawing(0, 4, 1, 1, BLACK)]),
    ]
    tags = [Tag("idle", 0, 1, "forward", True, "#e0a458"), Tag("walk", 2, 4, "pingpong", False),
            Tag("blink", 1, 2, "forward", True, "#405060"), Tag("back", 1, 3, "reverse", True, "#102030")]
    return Sprite(5, 5, [100, 150, 70, 1000, 65535], layers, tags, export={"name": "sample"})


class WriteTest(unittest.TestCase):
    def test_round_trip(self):
        data, warnings = aseprite.encode(sample_sprite(), TEST_PALETTE)
        self.assertEqual(warnings, [])
        back, warnings = aseprite.read(data, TEST_PALETTE, name="sample")
        self.assertEqual([w for w in warnings if ' is hidden ' not in w], [])
        self.assertEqual(tqsprite.dumps(back), tqsprite.dumps(sample_sprite()))
        # What Aseprite cannot hold: a held empty drawing (it has no empty cels), frames over 65535 ms.
        sprite = Sprite(2, 2, [100, 70000], [Layer("A", [0, 1], [Drawing(0, 0, 1, 1, RED), Drawing()])])
        data, warnings = aseprite.encode(sprite, TEST_PALETTE)
        self.assertTrue(warning_with(warnings, "65535"), warnings)
        back = aseprite.read(data, TEST_PALETTE)[0]
        self.assertEqual((back.frames, back.layers[0].cels), ([100, 65535], [0, None]))

    def test_proposal_layers_become_layers_of_their_own(self):
        sprite = sample_sprite()
        body = sprite.layers[0]
        body.proposal = {"visible": False, "game": True}
        body.drawings[0].proposal = Drawing(2, 2, 1, 1, GREEN)  # frames 1, 2 and 5 (linked)
        sketch = sprite.layers[2]
        sketch.proposal = {"visible": True, "game": False}  # no pixels: an empty layer
        data, warnings = aseprite.encode(tqsprite.normalize(sprite), TEST_PALETTE)
        self.assertEqual(warnings, [])
        back = aseprite.read(data, TEST_PALETTE, name="sample")[0]
        self.assertEqual([(l.name, l.visible, l.reference) for l in back.layers][:5], [
            ("Body", True, False), ("Body (proposal)", False, False), ("Hidden", False, False),
            ("Sketch", True, True), ("Sketch (proposal)", True, True)])
        proposal = back.layers[1]
        self.assertEqual(proposal.cels, [0, 0, None, None, 0])
        self.assertEqual(proposal.drawings[0].key(), (2, 2, 1, 1, GREEN))
        self.assertEqual(back.layers[4].cels, [None] * 5)
        # The rest reads back as it was written.
        self.assertEqual([l.name for l in back.layers[5:]], ["Empty", "Tötterö"])
        self.assertEqual(back.layers[0].cels, body.cels)

    def test_cli_never_overwrites(self):
        import sprite_tool
        with tempfile.TemporaryDirectory() as tmp:
            src, out = os.path.join(tmp, "hero.tqsprite"), os.path.join(tmp, "hero.aseprite")
            tqsprite.save(sample_sprite(), src)
            with open(out, "wb") as f:
                f.write(b"hand-made")
            args = ["to-aseprite", src, "-o", out, "--palette", PALETTE_PATH]
            with mock.patch("sys.stderr") as err:
                self.assertEqual(sprite_tool.main(args), 1)
            self.assertIn("never overwritten", "".join(c.args[0] for c in err.write.call_args_list))
            with mock.patch("sys.stderr"), self.assertRaises(SystemExit):
                sprite_tool.main(args + ["--force"])  # no such option any more
            with open(out, "rb") as f:
                self.assertEqual(f.read(), b"hand-made")


# ---------------------------------------------------------------- a project's files

class ProjectFilesTest(unittest.TestCase):
    def test_fixture_files_are_what_the_tests_take_them_for(self):
        """The generated files keep what the browser tests rely on (see tests/fixtures.py)."""
        palette = gpl.load_gpl(PALETTE_PATH)
        files = fixtures.aseprite_files()
        self.assertEqual(sorted(files), ["bedroom-01.aseprite", "main-character.aseprite", "main-palette.ase",
                                         "screen1.aseprite"])
        for data in files.values():  # 8-bit indexed, starting with the old palette chunk
            self.assertEqual((struct.unpack_from("<H", data, 12)[0], struct.unpack_from("<IH", data, 128 + 16)[1]),
                             (8, 0x0004))
        room = aseprite.read(files["screen1.aseprite"], palette, name="screen1")[0]
        self.assertEqual((room.width, room.height, room.frames, room.export["mode"]), (480, 270, [250] * 7, "layers"))
        self.assertEqual([(t.name, t.from_, t.to, t.direction, t.loop) for t in room.tags],
                         [("CloudShift", 0, 6, "forward", True)])
        letters = {l.name: "".join("ABCDEFG"[c] for c in l.cels) for l in room.layers}
        self.assertEqual(letters, {  # bottom first
            "Sky": "AAAAAAA", "Cloud3": "AAAAAAA", "Cloud2": "AAAAAAA", "Cloud1": "ABBCCCC", "Terrain": "ABCDEFG",
            "Background trees": "AAAAAAA", "Tree Shadow": "AABBCDB", "Big Tree": "ABCDEEF", "Blur Layer": "AAAAAAA"})
        self.assertEqual(list(letters), [l.name for l in room.layers])
        self.assertEqual([l.name for l in room.layers if not l.locked], ["Big Tree"])
        self.assertTrue(all(l.visible and not l.reference for l in room.layers))
        tree, blur = room.layers[7], tqsprite.layer_frame_image(room, 8, 0)
        self.assertGreater(len(tree.drawings[2].rgba[3::4].strip(b"\0")), 50)
        for f in range(7):  # opaque everywhere; the top layer leaves the middle free to paint under
            image = tqsprite.frame_image(room, f)
            self.assertNotIn(0, image[3::4])
            band = [(y * 480 + x) * 4 for y in range(110, 160) for x in range(120, 360)]
            self.assertTrue(all(blur[o + 3] == 0 and image[o:o + 4] != b"\xff" * 4 for o in band))
        hero = aseprite.read(files["main-character.aseprite"], palette)[0]
        self.assertEqual((hero.width, hero.height, hero.frames), (70, 70, [1500, 150, 150, 1200]))
        self.assertEqual([(t.name, t.from_, t.to, t.direction, t.loop) for t in hero.tags],
                         [("PingPong", 0, 3, "pingpong", True)])
        self.assertEqual([(l.name, l.visible, l.locked, l.cels) for l in hero.layers],
                         [("Layer 1", True, False, [0, 1, 2, 3])])
        first, last = tqsprite.frame_image(hero, 0), tqsprite.frame_image(hero, 3)
        self.assertEqual(first[:4], bytes(4))  # transparent around the figure
        self.assertTrue(any(first[o:o + 4] != last[o:o + 4] and last[o + 3] == 255 for o in range(0, len(first), 4)))
        bedroom = aseprite.read(files["bedroom-01.aseprite"], palette)[0]
        self.assertEqual((bedroom.width, bedroom.height, bedroom.frames, len(bedroom.layers)), (480, 270, [100], 1))
        self.assertNotIn(0, tqsprite.frame_image(bedroom, 0)[3::4])
        swatches = aseprite.read(files["main-palette.ase"], palette)[0]
        self.assertEqual((swatches.width, swatches.height, [l.name for l in swatches.layers]), (16, 16, ["Background"]))
        self.assertEqual(len(set(tqsprite.u32(tqsprite.frame_image(swatches, 0)))), 256)  # index 0 too: a background layer

    def test_read_and_round_trip(self):
        for label, data, stem, palette in project_files():
            with self.subTest(label):
                start = time.perf_counter()
                sprite, warnings = aseprite.read(data, palette, name=stem)
                self.assertLess(time.perf_counter() - start, 1.0)  # screen1 is a 480x270 room
                self.assertEqual((warnings, tqsprite.check(sprite, palette)), ([], []))
                expected = tqsprite.dumps(sprite)
                data, warnings = aseprite.encode(sprite, palette)
                self.assertEqual(warnings, [])
                back, warnings = aseprite.read(data, palette, name=stem)
                self.assertEqual((warnings, tqsprite.dumps(back)), ([], expected))


# ---------------------------------------------------------------- against the real Aseprite

INFO_LUA = r"""
local spr = app.sprite
local function b(v) if v then return 1 else return 0 end end
print(string.format("SPRITE|%d|%d|%d", spr.width, spr.height, #spr.frames))
for _, f in ipairs(spr.frames) do
  print(string.format("FRAME|%d", math.floor(f.duration * 1000 + 0.5)))
end
for _, l in ipairs(spr.layers) do
  print(string.format("LAYER|%s|%d|%d|%d|%d|%d|%d", l.name, b(l.isVisible), b(l.isEditable),
    b(l.isBackground), l.opacity or 255, b(l.blendMode == BlendMode.NORMAL), b(l.isGroup)))
end
for _, t in ipairs(spr.tags) do
  local c = t.color
  print(string.format("TAG|%s|%d|%d|%d|%d|%d|%d|%d|%d", t.name, t.fromFrame.frameNumber - 1,
    t.toFrame.frameNumber - 1, t.aniDir, t.repeats, c.red, c.green, c.blue, c.alpha))
end
for _, c in ipairs(spr.cels) do
  print(string.format("CEL|%s|%d|%d|%d|%d|%d|%d|%d", c.layer.name, c.frameNumber - 1,
    c.position.x, c.position.y, c.image.width, c.image.height, c.image.id, c.opacity))
end
"""

ANI_DIRS = {0: "forward", 1: "reverse", 2: "pingpong", 3: "pingpong"}


def aseprite_tag_order(tag):
    """Aseprite keeps tags sorted by first frame, longer ones first on ties."""
    return tag.from_, -tag.to


def run_aseprite(*args):
    result = subprocess.run([ASEPRITE, "-b"] + list(args), capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        raise AssertionError(f"aseprite {' '.join(args)} failed: {result.stderr or result.stdout}")
    return result.stdout


def u32(data):
    a = array("I")
    a.frombytes(data)
    if sys.byteorder == "big":
        a.byteswap()
    return a


def snap_to_palette(rgba, palette):
    """What read() should make of an image Aseprite rendered: its alpha, colors exact or nearest."""
    exact = palette.index_of()
    values = u32(rgba)
    table = {}
    for v in set(values):
        if not v >> 24:
            table[v] = 0
            continue
        rgb = (v & 255, v >> 8 & 255, v >> 16 & 255)
        r, g, b = rgb if rgb in exact else palette.colors[palette.nearest(*rgb)]
        table[v] = r | g << 8 | b << 16 | v & 0xFF000000
    out = array("I", map(table.__getitem__, values))
    if sys.byteorder == "big":
        out.byteswap()
    return out.tobytes()


def first_difference(a, b, width):
    for i in range(0, len(a), 4):
        if a[i:i + 4] != b[i:i + 4]:
            n = i // 4
            return f"first at ({n % width}, {n // width}): ours {a[i:i + 4].hex()} vs aseprite {b[i:i + 4].hex()}"
    return "none"


def synthetic_variants(P):
    """Old chunk counts, the 6-bit palette chunk, raw cels, background layers, cels past the canvas,
    grayscale, RGBA with semi-transparent and off-palette pixels, and groups; P: palette colors."""
    rgba_px = b"".join(bytes([i * 37 % 256, i * 91 % 256, i * 53 % 256, i * 29 % 256]) for i in range(24))
    return {
        "old-format": ase_file(4, 3, 8, [(120, [
            old_palette_chunk([tuple(v >> 2 for v in P[i]) for i in range(8)], six_bit=True),
            layer_chunk("Background", flags=1 | 2 | 8),
            layer_chunk("Top"),
            cel_chunk(0, 0, 0, 4, 3, bytes([0, 1, 2, 3, 4, 5, 6, 7, 0, 0, 1, 1]), compressed=False),
            cel_chunk(1, -1, 1, 3, 3, bytes([0, 2, 3, 4, 0, 6, 7, 7, 0])),
        ]), (90, [linked_chunk(0, 0), cel_chunk(1, 2, 2, 3, 2, bytes([5] * 6))])], old_counts=True),
        "old-palette-0004": ase_file(3, 1, 8, [(100, [
            old_palette_chunk([P[10], P[11], P[12]], skip=4),
            layer_chunk("A"),
            cel_chunk(0, 0, 0, 3, 1, bytes([4, 5, 6])),
        ])], tindex=5),
        "grayscale": ase_file(3, 2, 16, [(100, [
            layer_chunk("G"),
            cel_chunk(0, 0, 0, 3, 2, bytes([255, 255, 0, 255, 77, 0, 200, 255, 128, 255, 9, 100])),
        ])]),
        "rgba": ase_file(6, 4, 32, [(100, [layer_chunk("C"), cel_chunk(0, 0, 0, 6, 4, rgba_px)])]),
        "groups": ase_file(3, 1, 32, [(100, [
            layer_chunk("Trees", ltype=1, level=0),
            layer_chunk("Oak", level=1),
            layer_chunk("Inner", ltype=1, level=1, flags=2),
            layer_chunk("Leaf", level=2),
            layer_chunk("Sky", flags=1),
            cel_chunk(1, 0, 0, 1, 1, bytes(P[3]) + b"\xff"),
            cel_chunk(3, 1, 0, 1, 1, bytes(P[4]) + b"\xff"),
            cel_chunk(4, 0, 0, 3, 1, (bytes(P[5]) + b"\xff") * 3),
        ])]),
    }


def aseprite_name(layer):
    return aseprite.REF_PREFIX + layer.name if layer.reference else layer.name


@unittest.skipUnless(ASEPRITE, "the aseprite CLI is not on PATH")
class AsepriteCliTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.palette = gpl.load_gpl(PALETTE_PATH)
        cls.tmpdir = tempfile.TemporaryDirectory(prefix="tq-aseprite-test-")
        cls.tmp = cls.tmpdir.name
        cls.lua = os.path.join(cls.tmp, "info.lua")
        with open(cls.lua, "w") as f:
            f.write(INFO_LUA)
        cls.copies = {}  # label -> (a copy of the file, the stem its sprite is named after, its palette)
        for i, (label, data, stem, palette) in enumerate(project_files()):
            folder = os.path.join(cls.tmp, f"orig-{i}")
            os.mkdir(folder)
            cls.copies[label] = (os.path.join(folder, stem + ".aseprite"), stem, palette)
            with open(cls.copies[label][0], "wb") as f:
                f.write(data)

    @classmethod
    def tearDownClass(cls):
        cls.tmpdir.cleanup()

    def render(self, path):
        """{(layer name, frame): full-canvas RGBA} for every layer, hidden ones included."""
        out = tempfile.mkdtemp(dir=self.tmp)
        run_aseprite("--all-layers", "--split-layers", path, "--save-as", os.path.join(out, "{layer}__{frame}.png"))
        images = {}
        for fn in os.listdir(out):
            layer, frame = fn[:-len(".png")].rsplit("__", 1)
            with open(os.path.join(out, fn), "rb") as f:
                images[(layer, int(frame))] = png.decode(f.read())[2]
        return images

    def info(self, path):
        out = {"frames": [], "layers": [], "tags": [], "cels": []}
        for line in run_aseprite(path, "--script", self.lua).splitlines():
            kind, *f = line.split("|")
            if kind == "SPRITE":
                out["size"] = (int(f[0]), int(f[1]))
            elif kind == "FRAME":
                out["frames"].append(int(f[0]))
            elif kind == "LAYER":
                out["layers"].append({"name": f[0], "visible": f[1] == "1", "editable": f[2] == "1",
                                      "background": f[3] == "1", "opacity": int(f[4]),
                                      "normal": f[5] == "1", "group": f[6] == "1"})
            elif kind == "TAG":
                out["tags"].append((f[0],) + tuple(int(v) for v in f[1:]))
            elif kind == "CEL":
                out["cels"].append((f[0],) + tuple(int(v) for v in f[1:]))
        return out

    def assert_metadata(self, sprite, info):
        self.assertEqual(info["size"], (sprite.width, sprite.height))
        self.assertEqual(info["frames"], sprite.frames)
        self.assertEqual([l["name"] for l in info["layers"]], [aseprite_name(l) for l in sprite.layers])
        self.assertEqual([l["visible"] for l in info["layers"]], [l.visible for l in sprite.layers])
        self.assertEqual([not l["editable"] for l in info["layers"]], [l.locked for l in sprite.layers])
        tags = []
        for name, f0, f1, ani_dir, repeats, r, g, b, _ in info["tags"]:
            color = "#%02x%02x%02x" % (r, g, b) if (r, g, b) != (0, 0, 0) else None
            tags.append((name, f0, f1, ANI_DIRS[ani_dir], repeats == 0, color))
        self.assertEqual(tags, [(t.name, t.from_, t.to, t.direction, t.loop, t.color)
                                for t in sorted(sprite.tags, key=aseprite_tag_order)])

    def test_read_matches_aseprite(self):
        """Our reading of a project's files and of synthetic variants, against Aseprite's own
        rendering (snapped to the palette as read() does) and metadata."""
        files = {label: (path, palette) for label, (path, _, palette) in self.copies.items()}
        for name, data in synthetic_variants(self.palette.colors).items():
            files[name] = (os.path.join(self.tmp, f"synthetic-{name}.aseprite"), self.palette)
            with open(files[name][0], "wb") as f:
                f.write(data)
        for name, (path, palette) in files.items():
            with self.subTest(name):
                sprite, _ = aseprite.read(path, palette)
                images = self.render(path)
                for li, layer in enumerate(sprite.layers):
                    short = layer.name.split("/")[-1]  # Aseprite names the files after the layer only
                    for f in range(len(sprite.frames)):
                        ours = tqsprite.layer_frame_image(sprite, li, f)
                        theirs = snap_to_palette(images[(short, f)], palette)
                        if ours != theirs:
                            self.fail(f"{name} layer '{layer.name}' frame {f}: pixels differ, "
                                      f"{first_difference(ours, theirs, sprite.width)}")
                info = self.info(path)
                if name in self.copies:  # no groups: the layers are Aseprite's
                    self.assertEqual(set(images), {(l.name, f) for l in sprite.layers for f in range(len(sprite.frames))})
                    self.assert_metadata(sprite, info)
                else:
                    self.assertEqual(info["frames"], sprite.frames)

    def test_written_files_match_aseprite(self):
        """What write() makes of a project's files and of sample_sprite(): Aseprite renders it as we
        do, sees the same layers, tags and cels (one shared image per drawing), and its own resave
        reads back to the same sprite."""
        sprites = {label: (aseprite.read(path, palette)[0], palette, stem)
                   for label, (path, stem, palette) in self.copies.items()}
        sprites["sample"] = (sample_sprite(), TEST_PALETTE, "sample")
        for i, (label, (sprite, palette, name)) in enumerate(sprites.items()):
            with self.subTest(label):
                out = os.path.join(self.tmp, f"written-{i}-{name}.aseprite")
                self.assertEqual(aseprite.write(sprite, out, palette), [])
                info = self.info(out)
                self.assert_metadata(sprite, info)
                self.assertEqual([(l["opacity"], l["normal"], l["background"]) for l in info["layers"]],
                                 [(l.opacity, True, False) for l in sprite.layers])
                self.assertEqual([t[4] for t in info["tags"]],  # loop -> repeat 0, once -> 1
                                 [0 if t.loop else 1 for t in sorted(sprite.tags, key=aseprite_tag_order)])
                cels = {(c[0], c[1]): c for c in info["cels"]}
                for layer in sprite.layers:
                    image_ids = {}
                    for f, c in enumerate(layer.cels):
                        if c is None:
                            self.assertNotIn((aseprite_name(layer), f), cels)
                            continue
                        _, _, x, y, w, h, image_id, opacity = cels[(aseprite_name(layer), f)]
                        d = layer.drawings[c]
                        self.assertEqual((x, y, w, h, opacity), (d.x, d.y, d.w, d.h, 255))
                        image_ids.setdefault(c, set()).add(image_id)
                    # Every drawing is one shared (linked) image in Aseprite, and drawings differ.
                    self.assertTrue(all(len(ids) == 1 for ids in image_ids.values()), (layer.name, image_ids))
                    self.assertEqual(len({min(ids) for ids in image_ids.values()}), len(image_ids))
                images = self.render(out)
                for li, layer in enumerate(sprite.layers):
                    if layer.reference:
                        continue  # Aseprite draws reference layers at their opacity
                    for f in range(len(sprite.frames)):
                        ours = tqsprite.layer_frame_image(sprite, li, f)
                        theirs = tqsprite.clean(images[(layer.name, f)])
                        if ours != theirs:
                            self.fail(f"{name} layer '{layer.name}' frame {f}: Aseprite renders our file "
                                      f"differently, {first_difference(ours, theirs, sprite.width)}")
                resaved = os.path.join(self.tmp, f"resaved-{i}-{name}.aseprite")
                run_aseprite(out, "--save-as", resaved)
                back, warnings = aseprite.read(resaved, palette, name=name)
                self.assertEqual([w for w in warnings if " is hidden " not in w], [])
                expected = tqsprite.parse(tqsprite.dumps(sprite))[0]
                expected.tags.sort(key=aseprite_tag_order)
                self.assertEqual(tqsprite.dumps(back), tqsprite.dumps(expected))


if __name__ == "__main__":
    unittest.main()
