"""Tests for spritelib.tqsprite: validation, normalization, canonical text, compositing and checks."""
import base64
import os
import tempfile
import time
import unittest
import zlib
from unittest import mock

from spritelib import gpl, project, tqsprite
from spritelib.tqsprite import Drawing, Layer, Sprite, SpriteError, Tag

RED, WHITE, BLACK = bytes([255, 0, 0, 255]), bytes([255, 255, 255, 255]), bytes([0, 0, 0, 255])
CLEAR = bytes(4)
PALETTE = gpl.parse_gpl("GIMP Palette\n0 0 0\tBlack\n255 255 255\tWhite\n255 0 0\tRed\n")


def rgba_text(rgba):
    return base64.b64encode(zlib.compress(rgba)).decode("ascii")


def drawing_json(x, y, w, h, rgba):
    return {"x": x, "y": y, "w": w, "h": h, "rgba": rgba_text(rgba)}


def doc(**changes):
    """A valid 4x3, two-frame document; keyword arguments replace top-level keys."""
    d = {
        "format": "tqsprite", "version": 1, "width": 4, "height": 3, "palette": "tumeric-256.gpl",
        "frames": [{"duration": 100}, {"duration": 200}],
        "layers": [{"name": "A", "cels": [0, None], "drawings": [drawing_json(1, 1, 2, 1, RED * 2)]}],
        "tags": [{"name": "idle", "from": 0, "to": 1}],
        "export": {},
    }
    d.update(changes)
    return d


def pixels(img):
    return [img[i:i + 4] for i in range(0, len(img), 4)]


def sprite_of(*layers, width=3, height=1, frames=1):
    return Sprite(width, height, [100] * frames, list(layers))


class FromJsonTest(unittest.TestCase):
    def test_defaults_and_tidied_values(self):
        sprite, warnings = tqsprite.from_json({"format": "tqsprite", "version": 1, "width": 2, "height": 2,
                                               "frames": [{}], "layers": [{}]})
        self.assertEqual(warnings, [])
        self.assertEqual((sprite.palette, sprite.frames, sprite.tags), ("tumeric-256.gpl", [100], []))
        layer = sprite.layers[0]
        self.assertEqual((layer.name, layer.visible, layer.locked, layer.export, layer.front, layer.reference,
                          layer.opacity, layer.cels, layer.drawings),
                         ("Layer 1", True, False, True, False, False, 255, [None], []))
        self.assertEqual(sprite.export, {"mode": "sprite", "name": "", "dir": "sprites/export",
                                         "scene": False, "auto": True})
        tag = tqsprite.from_json(doc())[0].tags[0]
        self.assertEqual((tag.direction, tag.loop, tag.color), ("forward", True, None))

        def export(**ex):
            return tqsprite.from_json(doc(export=ex))[0].export
        self.assertEqual(export(dir="sprites/rooms/")["dir"], "sprites/rooms")
        self.assertEqual(export(dir="  ")["dir"], "sprites/export")
        self.assertEqual(export(dir="/sprites/x")["dir"], "sprites/x")  # read as project-relative
        self.assertEqual(export(name=" room_1-b ")["name"], "room_1-b")
        sprite, _ = tqsprite.from_json(doc(tags=[{"name": " walk ", "from": 0, "to": 1, "color": "#A0b0C0"}]))
        self.assertEqual((sprite.tags[0].name, sprite.tags[0].color), ("walk", "#A0b0C0"))

    def test_unknown_keys_are_dropped_with_warnings(self):
        d = doc(extra=1)
        d["frames"][0]["speed"] = 3
        d["layers"][0]["blend"] = "multiply"
        d["layers"][0]["drawings"][0]["z"] = 1
        d["tags"][0]["repeat"] = 2
        d["export"]["atlas"] = True
        sprite, warnings = tqsprite.from_json(d)
        for key in ("extra", "speed", "blend", "'z'", "repeat", "atlas"):
            self.assertTrue(any(key in w for w in warnings), (key, warnings))
        self.assertEqual(len(warnings), 6)
        text = tqsprite.dumps(sprite)
        for key in ("extra", "speed", "blend", '"z"', "repeat", "atlas"):
            self.assertNotIn(key, text)

    def test_errors(self):
        def layer(**changes):
            l = {"name": "A", "cels": [0, None], "drawings": [drawing_json(1, 1, 2, 1, RED * 2)]}
            l.update(changes)
            return doc(layers=[l])

        def drawing(**changes):
            d = drawing_json(1, 1, 2, 1, RED * 2)
            d.update(changes)
            return layer(drawings=[d])

        def tag(**changes):
            t = {"name": "idle", "from": 0, "to": 1}
            t.update(changes)
            return doc(tags=[t])

        cases = [
            ([], "JSON object"),
            (doc(format="png"), "not a tqsprite document"),
            (doc(version=2), "newer than this editor"),
            (doc(version="1"), "'version' must be an integer"),
            (doc(width=0), "'width' must be an integer"),
            (doc(width=True), "'width' must be an integer"),
            (doc(height=4097), "'height' must be an integer 1..4096"),
            (doc(palette=5), "'palette' must be a string"),
            (doc(frames=[]), "'frames' must be a non-empty list"),
            (doc(frames=[{"duration": 0}, {}]), "frame 1: 'duration'"),
            (doc(frames=[{}, 100]), "frame 2: must be an object"),
            (doc(frames=[{}] * 1001, layers=[], tags=[]), "more than 1000 frames"),
            (doc(layers={}), "'layers' must be a list"),
            (doc(layers=[5]), "layer 1: must be an object"),
            (doc(layers=[{"name": "A", "cels": [None, None]}] * 257), "more than 256 layers"),
            (layer(cels=[0]), "one entry per frame"),
            (layer(cels=[0, 5]), "frame 2 refers to drawing 5"),
            (layer(cels=[True, None]), "refers to drawing True"),
            (layer(cels=[-1, None]), "refers to drawing -1"),
            (layer(cels=[0.0, None]), "refers to drawing 0.0"),
            (layer(visible="yes"), "'visible' must be true or false"),
            (layer(front="yes"), "'front' must be true or false"),
            (layer(opacity=256), "'opacity' must be an integer 0..255"),
            (layer(name=None), "'name' must be a string"),
            (drawing(x=3), "extends past the 4x3 canvas"),
            (drawing(y=3, h=1), "extends past"),
            (drawing(x=-1), "'x' must be an integer"),
            (drawing(w=5), "'w' must be an integer"),
            (drawing(rgba="!!!"), "not valid base64 zlib"),
            (drawing(rgba=base64.b64encode(b"not zlib").decode()), "not valid base64 zlib"),
            (drawing(rgba=rgba_text(RED)), "expected 8"),
            (drawing(rgba=""), "not valid base64 zlib"),
            (doc(tags=[{"name": "a", "from": 0, "to": 0}, {"name": " a ", "from": 1, "to": 1}]),
             "two animations are called 'a'"),
            (tag(name="  "), "name must not be empty"),
            (tag(name=None), "'name' must be a string"),
            (tag(**{"from": 1, "to": 0}), "'to' must be an integer 1..1"),
            (tag(to=2), "'to' must be an integer 0..1"),
            (tag(**{"from": None}), "'from' must be an integer"),
            (tag(direction="sideways"), "direction must be one of"),
            (tag(loop=1), "'loop' must be true or false"),
            (tag(color="#12345"), "color must look like #rrggbb"),
            (doc(export=[]), "'export' must be an object"),
            (doc(export={"mode": "atlas"}), "mode must be one of"),
            (doc(export={"name": "puu.png"}), "name may only contain"),
            (doc(export={"dir": "../out"}), "inside the project"),
            (doc(export={"dir": "sprites/../../out"}), "inside the project"),
            (doc(export={"dir": "sprites\\sheets"}), "inside the project"),
            (doc(export={"scene": "yes"}), "'scene' must be true or false"),
            (doc(export={"auto": None}), "'auto' must be true or false"),
        ]
        for obj, message in cases:
            with self.subTest(message=message), self.assertRaises(SpriteError) as cm:
                tqsprite.from_json(obj)
            self.assertIn(message, str(cm.exception))


class HostileInputTest(unittest.TestCase):
    """Documents that would cost far more memory or time than their size, or carry odd names."""

    def test_pixel_data_is_never_inflated_past_the_drawing(self):
        bomb = zlib.compressobj(9)
        z = b"".join(bomb.compress(bytes(1 << 24)) for _ in range(16)) + bomb.flush()  # 256 MiB of zeros
        d = doc(layers=[{"name": "A", "cels": [0, 0], "drawings": [
            {"x": 0, "y": 0, "w": 1, "h": 1, "rgba": base64.b64encode(z).decode()}]}])
        start = time.monotonic()
        with self.assertRaises(SpriteError) as cm:
            tqsprite.from_json(d)
        self.assertLess(time.monotonic() - start, 1)
        self.assertIn("more than the 4 bytes expected", str(cm.exception))
        d["layers"][0]["drawings"][0]["rgba"] = base64.b64encode(zlib.compress(RED) + b"junk").decode()
        with self.assertRaises(SpriteError) as cm:
            tqsprite.from_json(d)
        self.assertIn("extra data", str(cm.exception))
        d["layers"][0]["drawings"][0]["rgba"] = base64.b64encode(zlib.compress(RED)[:-3]).decode()
        with self.assertRaises(SpriteError) as cm:
            tqsprite.from_json(d)
        self.assertIn("incomplete", str(cm.exception))

    def test_limits_are_inclusive(self):
        tqsprite.from_json(doc(frames=[{}] * 1000, layers=[], tags=[]))
        tqsprite.from_json(doc(layers=[{"name": "A", "cels": [None, None]}] * 256))
        d = doc(layers=[{"name": n, "cels": [0, None], "drawings": [drawing_json(0, 0, 2, 1, RED * 2)]}
                        for n in "AB"])
        with mock.patch.object(tqsprite, "MAX_PIXEL_BYTES", 16):
            tqsprite.from_json(d)
        with mock.patch.object(tqsprite, "MAX_PIXEL_BYTES", 15), self.assertRaises(SpriteError) as cm:
            tqsprite.from_json(d)
        self.assertIn("more than 0 MiB of pixels", str(cm.exception))

    def test_control_characters_and_lone_surrogates_in_names(self):
        d = doc(layers=[{"name": "Sky\n\x00big\ud800", "cels": [None, None]}],
                tags=[{"name": "\x01walk\x7f", "from": 0, "to": 0}, {"name": "run\udfff", "from": 1, "to": 1}])
        sprite, warnings = tqsprite.from_json(d)
        self.assertEqual(sprite.layers[0].name, "Sky  big")
        self.assertEqual([t.name for t in sprite.tags], ["walk", "run"])
        self.assertEqual(warnings, ["layer 'Sky  big': control characters in the name were removed",
                                    "animation ' walk ': control characters in the name were removed",
                                    "animation 'run': control characters in the name were removed"])
        tqsprite.dumps(sprite).encode("utf-8")  # saves as valid UTF-8


class NormalizeTest(unittest.TestCase):
    def test_drops_renumbers_crops_and_cleans(self):
        junk = bytes([9, 9, 9, 0])  # transparent, with color left in it
        semi = bytes([1, 2, 3, 9])  # semi-transparent pixels are visible
        picture = Drawing(0, 0, 4, 3, CLEAR * 4 + CLEAR + RED + junk + CLEAR + CLEAR + junk + semi + CLEAR)
        unused = Drawing(1, 0, 1, 1, WHITE)
        invisible = Drawing(1, 0, 2, 1, junk * 2)
        layer = Layer("A", [2, None, 0, 2], [picture, unused, invisible])
        sprite = tqsprite.normalize(sprite_of(layer, width=4, height=3, frames=4))
        self.assertIs(sprite.layers[0], layer)  # in place
        self.assertEqual(layer.cels, [0, None, 1, 0])  # numbered by first use
        self.assertEqual([d.key() for d in layer.drawings],
                         [(0, 0, 0, 0, b""), (1, 1, 2, 2, RED + CLEAR + CLEAR + semi)])
        self.assertEqual(tqsprite.to_json(sprite)["layers"][0]["drawings"][0],
                         {"x": 0, "y": 0, "w": 0, "h": 0, "rgba": ""})


class DumpsTest(unittest.TestCase):
    def sprite(self):
        layers = [
            Layer("Pohja", [0, 0], [Drawing(0, 0, 2, 1, RED + WHITE)]),
            Layer("Tötterö", [None, 0], [Drawing(1, 0, 1, 1, BLACK)], visible=False, locked=True,
                  export=False, front=True),
        ]
        tags = [Tag("walk", 0, 1, "pingpong", False, "#e0a458"), Tag("idle", 1, 1)]
        return Sprite(2, 1, [100, 250], layers, tags, export={"mode": "layers", "name": "puu"})

    def test_canonical_layout(self):
        sprite = self.sprite()
        sprite.layers[0].drawings.append(Drawing(0, 0, 1, 1, RED))  # unreferenced: dumps normalizes
        text = tqsprite.dumps(sprite)
        r0, r1 =(tqsprite.to_json(sprite)["layers"][i]["drawings"][0]["rgba"] for i in (0, 1))
        self.assertEqual(text, """{
  "format": "tqsprite",
  "version": 1,
  "width": 2,
  "height": 1,
  "palette": "tumeric-256.gpl",
  "frames": [
    {"duration": 100},
    {"duration": 250}
  ],
  "layers": [
    {
      "name": "Pohja",
      "visible": true,
      "locked": false,
      "export": true,
      "front": false,
      "reference": false,
      "opacity": 255,
      "cels": [0, 0],
      "drawings": [
        {"x": 0, "y": 0, "w": 2, "h": 1, "rgba": "%s"}
      ]
    },
    {
      "name": "Tötterö",
      "visible": false,
      "locked": true,
      "export": false,
      "front": true,
      "reference": false,
      "opacity": 255,
      "cels": [null, 0],
      "drawings": [
        {"x": 1, "y": 0, "w": 1, "h": 1, "rgba": "%s"}
      ]
    }
  ],
  "tags": [
    {"name": "walk", "from": 0, "to": 1, "direction": "pingpong", "loop": false, "color": "#e0a458"},
    {"name": "idle", "from": 1, "to": 1, "direction": "forward", "loop": true}
  ],
  "export": {"mode": "layers", "name": "puu", "dir": "sprites/export", "scene": false, "auto": true}
}
""" % (r0, r1))
        self.assertEqual(zlib.decompress(base64.b64decode(r0)), RED + WHITE)
        self.assertEqual(tqsprite.dumps(tqsprite.parse(text)[0]), text)  # reading it back changes nothing

    def test_color_variants_round_trip(self):
        sprite, warnings = tqsprite.from_json(doc(variants=[
            {"name": "blue", "map": {"57": 167, "3": 3, "12": 40}},  # 3 -> 3 changes nothing: dropped
            {"name": "night", "map": {}}]))
        self.assertEqual(warnings, [])
        self.assertEqual(sprite.variants, [{"name": "blue", "map": {12: 40, 57: 167}}, {"name": "night", "map": {}}])
        text = tqsprite.dumps(sprite)
        self.assertIn('  "variants": [\n    {"name": "blue", "map": {"12": 40, "57": 167}},\n'
                      '    {"name": "night", "map": {}}\n  ],\n  "export": ', text)
        self.assertEqual(tqsprite.dumps(tqsprite.parse(text)[0]), text)
        self.assertNotIn('"variants"', tqsprite.dumps(tqsprite.from_json(doc())[0]))  # none: the text as before
        for bad, message in (([{"name": "Blue"}], "name may only contain"),
                             ([{"name": "a"}, {"name": "a"}], "two color variants are called 'a'"),
                             ([{"name": "a", "map": {"x": 1}}], "palette index to palette index"),
                             ([{"name": "a", "map": {"1": 4096}}], "palette index to palette index")):
            with self.subTest(bad), self.assertRaisesRegex(SpriteError, message):
                tqsprite.from_json(doc(variants=bad))

    def test_save_is_atomic(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "sub", "puu.tqsprite")
            tqsprite.save(self.sprite(), path)
            self.assertEqual(os.listdir(os.path.dirname(path)), ["puu.tqsprite"])  # no temp file left
            with open(path, encoding="utf-8") as f:
                self.assertEqual(f.read(), tqsprite.dumps(self.sprite()))
            with mock.patch("os.replace", side_effect=OSError("disk full")), self.assertRaises(OSError):
                tqsprite.save(Sprite(1, 1), path)
            self.assertEqual(os.listdir(os.path.dirname(path)), ["puu.tqsprite"])
            with open(path, encoding="utf-8") as f:
                self.assertEqual(f.read(), tqsprite.dumps(self.sprite()))  # the old file is untouched


class CompositeTest(unittest.TestCase):
    def test_frame_image(self):
        sprite = sprite_of(
            Layer("bottom", [0, 0], [Drawing(0, 0, 3, 1, RED * 3)]),
            Layer("hidden", [0, None], [Drawing(1, 0, 1, 1, WHITE)], visible=False),
            Layer("sketch", [0, 0], [Drawing(0, 0, 1, 1, BLACK)], export=False),
            Layer("photo", [0, 0], [Drawing(2, 0, 1, 1, bytes([7, 7, 7, 100]))], reference=True),
            Layer("top", [None, 0], [Drawing(2, 0, 1, 1, BLACK)]),
            frames=2)
        # By default what the export draws: hidden layers too, but not export=False or reference layers.
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 0)), [RED, WHITE, RED])
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 1)), [RED, RED, BLACK])
        # Given layers, in that order; any visible pixel replaces the one below.
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 0, [2, 0])), [RED, RED, RED])
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 0, [0, 2])), [BLACK, RED, RED])
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 0, [0, 3])), [RED, RED, bytes([7, 7, 7, 100])])
        self.assertEqual(tqsprite.frame_image(sprite, 0, []), bytes(12))

    def test_check(self):
        sprite = sprite_of(
            Layer("A", [0], [Drawing(0, 0, 3, 1, bytes([1, 2, 3, 255]) * 2 + bytes([4, 5, 6, 255]))]),
            Layer("B", [0], [Drawing(0, 0, 2, 1, bytes([255, 0, 0, 128]) + RED)]),
            Layer("Clean", [0], [Drawing(0, 0, 3, 1, RED + bytes([9, 9, 9, 0]) + WHITE)]),  # alpha 0: no color
            Layer("Photo", [0], [Drawing(0, 0, 1, 1, bytes([1, 2, 3, 77]))], reference=True),
            Layer("Sketch", [0], [Drawing(0, 0, 1, 1, bytes([1, 2, 3, 255]))], export=False),
            Layer("Unused", [None], [Drawing(0, 0, 1, 1, bytes([1, 1, 1, 255]))]),  # checked too
            Layer("Empty", [0], [Drawing()]))
        self.assertEqual(tqsprite.check(sprite, PALETTE), [
            "layer 'A' drawing 0: 2 color(s) not in the palette (#010203, #040506)",
            "layer 'B' drawing 0: 1 semi-transparent color(s)",
            "layer 'Unused' drawing 0: 1 color(s) not in the palette (#010101)",
        ])

    def test_cli_check_names_an_export_that_would_be_refused(self):
        import sprite_tool
        with tempfile.TemporaryDirectory() as tmp:
            open(os.path.join(tmp, "project.godot"), "w").close()
            path, palette = os.path.join(tmp, "hero.tqsprite"), os.path.join(tmp, "p.gpl")
            with open(palette, "w", encoding="utf-8") as f:
                f.write("GIMP Palette\n255 0 0\tRed\n")
            sprite = sprite_of(Layer("A", [0], [Drawing(0, 0, 1, 1, RED)]))
            for folder, status in (("sprites/export", 0), ("addons/x", 1)):
                sprite.export["dir"] = folder
                tqsprite.save(sprite, path)
                with mock.patch("sys.stdout") as out:
                    self.assertEqual(sprite_tool.main(["check", path, "--palette", palette]), status)
                said = "".join(c.args[0] for c in out.write.call_args_list)
                self.assertEqual("addons/x" in said, bool(status), said)


REAL_PROJECT = os.environ.get("TUMERIC_SPRITE_TEST_PROJECT")  # a real project to check as well, read only
GREEN = bytes([0, 255, 0, 255])


class ProposalTest(unittest.TestCase):
    """Proposal layers: machine-made pixels hanging off the drawings, apart from the hand-drawn ones."""

    def sprite(self, game=False, visible=True):
        sky = Drawing(0, 0, 3, 1, RED * 3, proposal=Drawing(0, 0, 3, 1, CLEAR + WHITE + CLEAR))
        hills = Drawing(0, 0, 1, 1, BLACK, proposal=Drawing(0, 0, 1, 1, CLEAR))  # an empty proposal
        return sprite_of(
            Layer("Sky", [0, 0, 1], [sky, Drawing(0, 0, 1, 1, BLACK)], proposal={"visible": visible, "game": game}),
            Layer("Hills", [0, None, 0], [hills], proposal={"visible": True, "game": True}),
            Layer("Top", [None, 0, None], [Drawing(2, 0, 1, 1, BLACK)]),
            frames=3)

    def test_file_format(self):
        sprite = self.sprite(game=True, visible=False)
        text = tqsprite.dumps(sprite)
        r = base64.b64encode(zlib.compress(WHITE, 9)).decode("ascii")
        sky = text[text.index('"name": "Sky"'):text.index('"name": "Hills"')]
        # The layer key after "opacity"; the drawing key cropped like a drawing, at the end of its line.
        self.assertIn('"opacity": 255,\n      "proposal": {"visible": false, "game": true},\n      "cels": [0, 0, 1],', sky)
        line = [s for s in sky.splitlines() if '"w": 3' in s][0]
        self.assertTrue(line.endswith('"proposal": {"x": 1, "y": 0, "w": 1, "h": 1, "rgba": "%s"}},' % r), line)
        self.assertEqual(sky.count('"proposal"'), 2)  # the drawing without a proposal has no key
        hills = text[text.index('"name": "Hills"'):text.index('"name": "Top"')]
        self.assertIn('"proposal": {"visible": true, "game": true}', hills)  # an empty proposal layer stays
        self.assertEqual(hills.count('"proposal"'), 1)  # and its empty proposal is not written
        self.assertNotIn('"proposal"', text[text.index('"name": "Top"'):])
        back, warnings = tqsprite.parse(text)
        self.assertEqual(warnings, [])
        self.assertEqual(tqsprite.dumps(back), text)
        layer = back.layers[0]
        self.assertEqual(layer.proposal, {"visible": False, "game": True})
        self.assertEqual(layer.drawings[0].proposal.key(), (1, 0, 1, 1, WHITE))
        self.assertIsNone(layer.drawings[1].proposal)
        # to_json (what the editor opens) has the same keys.
        js = tqsprite.to_json(back)["layers"]
        self.assertEqual(list(js[0]), ["name", "visible", "locked", "export", "front", "reference", "opacity",
                                       "proposal", "cels", "drawings"])
        self.assertNotIn("proposal", js[2])

    def test_validation(self):
        layer = {"name": "A", "cels": [0, None], "drawings": [dict(drawing_json(0, 0, 1, 1, RED),
                                                                    proposal=drawing_json(1, 1, 1, 1, WHITE))]}
        # Proposal pixels without a proposal layer: the layer gets one (not in the game), with a warning.
        sprite, warnings = tqsprite.from_json(doc(layers=[layer]))
        self.assertEqual(sprite.layers[0].proposal, {"visible": True, "game": False})
        self.assertEqual(sprite.layers[0].drawings[0].proposal.key(), (1, 1, 1, 1, WHITE))
        self.assertEqual(len(warnings), 1)
        self.assertIn("proposal layer", warnings[0])
        # Unknown keys are dropped with a warning; a proposal has no proposal of its own.
        nested = dict(drawing_json(0, 0, 1, 1, WHITE), proposal=drawing_json(0, 0, 1, 1, RED))
        odd = dict(layer, proposal={"visible": False, "glow": 1},
                   drawings=[dict(drawing_json(0, 0, 1, 1, RED), proposal=nested)])
        sprite, warnings = tqsprite.from_json(doc(layers=[odd]))
        self.assertEqual(sprite.layers[0].proposal, {"visible": False, "game": False})
        self.assertEqual(warnings, ["layer 'A' proposal: unknown key 'glow' dropped",
                                    "layer 'A' drawing 0 proposal: unknown key 'proposal' dropped"])
        self.assertIsNone(sprite.layers[0].drawings[0].proposal.proposal)
        bad = [
            (dict(layer, proposal=True), "'proposal' must be an object"),
            (dict(layer, proposal={"game": "yes"}), "'game' must be true or false"),
            (dict(layer, drawings=[dict(drawing_json(0, 0, 1, 1, RED), proposal=drawing_json(3, 2, 2, 1, RED * 2))]),
             "drawing 0 proposal: extends past"),
            (dict(layer, drawings=[dict(drawing_json(0, 0, 1, 1, RED), proposal=[1])]), "drawing 0 proposal: must be an object"),
            (dict(layer, drawings=[dict(drawing_json(0, 0, 1, 1, RED), proposal={"w": 1, "h": 1, "rgba": "x"})]),
             "not valid base64"),
        ]
        for lo, message in bad:
            with self.subTest(message), self.assertRaisesRegex(SpriteError, message):
                tqsprite.from_json(doc(layers=[lo]))
        # Proposal pixels count towards the size limit.
        with mock.patch.object(tqsprite, "MAX_PIXEL_BYTES", 6):
            with self.assertRaisesRegex(SpriteError, "MiB of pixels"):
                tqsprite.from_json(doc(layers=[layer]))

    def test_normalize(self):
        junk = bytes([9, 9, 9, 0])
        used = Drawing(0, 0, 3, 1, RED * 3, proposal=Drawing(0, 0, 3, 1, junk + WHITE + CLEAR))
        unused = Drawing(0, 0, 1, 1, RED, proposal=Drawing(0, 0, 1, 1, WHITE))
        blank = Drawing(0, 0, 1, 1, BLACK, proposal=Drawing(0, 0, 1, 1, junk))
        layer = Layer("A", [2, 0], [used, unused, blank], proposal={"visible": True, "game": False})
        tqsprite.normalize(sprite_of(layer, frames=2))
        self.assertEqual(layer.cels, [0, 1])
        self.assertIsNone(layer.drawings[0].proposal)  # nothing visible in it
        self.assertEqual(layer.drawings[1].proposal.key(), (1, 0, 1, 1, WHITE))
        # Proposals of a layer without a proposal layer are dropped.
        stray = Layer("B", [0], [Drawing(0, 0, 1, 1, RED, proposal=Drawing(0, 0, 1, 1, WHITE))])
        tqsprite.normalize(sprite_of(stray))
        self.assertIsNone(stray.drawings[0].proposal)

    def test_game_export_semantics(self):
        sprite = self.sprite(game=False)
        # Not in the game: the drawings alone. In the game: flattened over the drawing.
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 0)), [BLACK, RED, RED])
        self.assertEqual(pixels(tqsprite.layer_frame_image(sprite, 0, 0)), [RED] * 3)
        self.assertEqual(pixels(tqsprite.layer_frame_image(sprite, 0, 0, proposal=True)), [RED, WHITE, RED])
        sprite.layers[0].proposal["game"] = True
        cache = {}
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 0, cache=cache)), [BLACK, WHITE, RED])
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 1, cache=cache)), [RED, WHITE, BLACK])
        self.assertEqual(pixels(tqsprite.layer_frame_image(sprite, 0, 0, cache, proposal=False)), [RED] * 3)
        # Hidden proposal layers still go into the game (the eye only helps you see) ...
        sprite.layers[0].proposal["visible"] = False
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 0)), [BLACK, WHITE, RED])
        # ... but not when the layer itself stays out.
        sprite.layers[0].export = False
        self.assertEqual(pixels(tqsprite.frame_image(sprite, 0)), [BLACK, CLEAR, CLEAR])
        # A proposal over an empty drawing shows on its own.
        lone = sprite_of(Layer("A", [0], [Drawing(proposal=Drawing(1, 0, 1, 1, WHITE))],
                               proposal={"visible": True, "game": True}))
        self.assertEqual(pixels(tqsprite.frame_image(lone, 0)), [CLEAR, WHITE, CLEAR])

    def test_check(self):
        off = bytes([1, 2, 3, 255])
        semi = bytes([255, 0, 0, 128])
        sprite = sprite_of(
            Layer("In", [0], [Drawing(0, 0, 1, 1, RED, proposal=Drawing(0, 0, 2, 1, off + semi))],
                  proposal={"visible": False, "game": True}),
            Layer("Out", [0], [Drawing(0, 0, 1, 1, RED, proposal=Drawing(0, 0, 1, 1, off))],
                  proposal={"visible": True, "game": False}),
            Layer("Guide", [0], [Drawing(0, 0, 1, 1, RED, proposal=Drawing(0, 0, 1, 1, off))],
                  proposal={"visible": True, "game": True}, export=False))
        self.assertEqual(tqsprite.check(sprite, PALETTE), [
            "layer 'In' drawing 0 proposal: 1 semi-transparent color(s)",
            "layer 'In' drawing 0 proposal: 1 color(s) not in the palette (#010203)",
        ])

    def test_cli_info(self):
        import sprite_tool
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "sky.tqsprite")
            sprite = self.sprite(game=True, visible=False)
            sprite.layers[1].export = False
            tqsprite.save(sprite, path)
            with mock.patch("sys.stdout") as out:
                self.assertEqual(sprite_tool.main(["info", path]), 0)
            said = "".join(c.args[0] for c in out.write.call_args_list)
        lines = said.splitlines()
        sky = lines.index([s for s in lines if s.strip().startswith("Sky")][0])
        self.assertEqual(lines[sky + 1].split(), ["+", "proposal", "pixels", "in", "A", "(frames", "1,", "2)",
                                                  "[in", "the", "game,", "hidden]"])
        hills = [s for s in lines if s.strip().startswith("+ proposal  empty")]
        self.assertEqual(len(hills), 1, said)
        self.assertIn("[in the game, but its layer is not]", hills[0])

    @unittest.skipUnless(REAL_PROJECT, "no real project to check: $TUMERIC_SPRITE_TEST_PROJECT is not set")
    def test_real_sprites_resave_to_the_same_bytes(self):
        # Saving a real project's sprites, with proposals or without, gives exactly their text.
        # They are only read.
        settings = project.load(REAL_PROJECT)
        paths = tqsprite.project_files(settings.root, (".tqsprite",), settings.skip)
        self.assertTrue(paths)
        for path in paths:
            with self.subTest(os.path.relpath(path, settings.root)), open(path, "rb") as f:
                data = f.read()
                sprite, warnings = tqsprite.parse(data.decode("utf-8"))
                self.assertEqual(warnings, [])
                self.assertEqual(tqsprite.dumps(sprite).encode("utf-8"), data)


class SlugifyTest(unittest.TestCase):
    def test_slugify(self):
        # web/js/tests/test-files.js checks the editor's own slugify against the same cases.
        cases = {
            "Background trees": "background-trees",
            "Metsä": "metsa",
            "Ä/Ö": "a-o",
            "Big_Tree 2": "big_tree-2",
            "  --Cloud 1--  ": "cloud-1",
            "screen1": "screen1",
            "": "layer",
            "!!!": "layer",
        }
        for name, slug in cases.items():
            with self.subTest(name=name):
                self.assertEqual(tqsprite.slugify(name), slug)
                self.assertRegex(slug, tqsprite.NAME_RE)
        self.assertEqual(tqsprite.slugify("???", fallback="sprite"), "sprite")


class PerformanceTest(unittest.TestCase):
    def test_room_sized_sprite(self):
        """The spec's budget: 960x270, 12 layers x 8 frames load, normalize, save and composite < 2 s."""
        width, height = 960, 270
        colors = [bytes([i * 13 % 256, i * 29 % 256, i * 47 % 256, 255]) for i in range(16)]
        layers = []
        for li in range(12):
            drawings = []
            for k in range(3):
                rows = [colors[(li + k + y // 9) % 16] * (width - 10) + bytes(40) for y in range(height)]
                drawings.append(Drawing(0, 0, width, height, b"".join(rows)))
            layers.append(Layer(f"L{li}", [f % 3 for f in range(8)], drawings))
        sprite = Sprite(width, height, [100] * 8, layers)
        start = time.perf_counter()
        text = tqsprite.dumps(sprite)
        loaded = tqsprite.parse(text)[0]
        tqsprite.normalize(loaded)
        self.assertEqual(tqsprite.dumps(loaded), text)
        cache = {}
        for f in range(8):
            tqsprite.frame_image(loaded, f, cache=cache)
        self.assertLess(time.perf_counter() - start, 2.0)


if __name__ == "__main__":
    unittest.main()
