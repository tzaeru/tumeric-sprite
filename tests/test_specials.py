"""Tests for special values (spritelib/specials.py): in the sprite file, in the PNGs of both kinds of
export and back out of them, and the project's own list of them, which the editor writes into
tumeric-sprite.json. What Godot reads of them is in test_godot.py.
"""
import io
import json
import os
import tempfile
import unittest
from unittest import mock

import server
import sprite_tool
from spritelib import godot, png, project, specials, tqsprite as tq

RED = bytes([192, 48, 38, 255])
KINDS = [{"key": "sparks", "color": "#ff8800"}, {"key": "door", "name": "Leads to", "value": "text"},
         {"key": "speed", "value": "number"}, {"key": "ground", "value": ["stone", "mud"], "note": "How a step sounds"}]


def text_of(path):
    with open(path, "rb") as f:
        return png.read_text(f.read())


class SpecialsCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="tq-specials-")
        self.addCleanup(tmp.cleanup)
        self.root = os.path.realpath(tmp.name)
        self.config = os.path.join(self.root, project.CONFIG)

    def settings(self, text):
        with open(self.config, "w", encoding="utf-8", newline="") as f:
            f.write(text)

    def sprite(self, **export):
        """Two frames of 4x2 that look the same; the second has a value on an empty pixel."""
        body = lambda *values: tq.Drawing(0, 0, 1, 1, RED, specials=values)  # noqa: E731
        return tq.Sprite(4, 2, frames=[100, 100], layers=[
            tq.Layer("Body", [0, 1], [body((0, 0, "sparks", None)), body((3, 1, "door", "Käme 1"), (0, 0, "sparks", None))]),
            tq.Layer("Hand", [None, 0], [tq.Drawing(specials=((0, 0, "sparks", 2.0), (1, 0, "speed", 1.5)))]),
            tq.Layer("Notes", [0, 0], [tq.Drawing(0, 0, 1, 1, RED, specials=((2, 0, "mine", None),))], export=False),
        ], export=dict(export, name="lamp"))


class FileTest(SpecialsCase):
    def test_a_sprite_file_keeps_them(self):
        text = tq.dumps(tq.normalize(self.sprite()))
        self.assertIn('"specials": [[0, 0, "sparks"], [3, 1, "door", "Käme 1"]]', text)
        sprite, warnings = tq.parse(text)
        self.assertEqual((tq.dumps(tq.normalize(sprite)), warnings), (text, []))
        self.assertEqual(sprite.layers[1].drawings[0].specials, ((0, 0, "sparks", 2), (1, 0, "speed", 1.5)))
        self.assertEqual(sprite.layers[1].cels, [None, 0], "a drawing with nothing but values is a drawing")
        self.assertEqual(tq.check(sprite, _Palette, [
            {"key": "sparks", "value": None}, {"key": "door", "value": ["mill"]}, {"key": "mine", "value": None}]), [
                "layer 'Body' drawing 1: special value at 3, 1: 'door' = 'Käme 1' must be one of mill",
                "layer 'Hand' drawing 0: special value at 0, 0: 'sparks' = 2 takes no value",
                "layer 'Hand' drawing 0: special value at 1, 0: 'speed' = 1.5 is not a special value of this project"])

    def test_what_a_file_cannot_hold(self):
        for bad in ({}, [[0, 0]], [[4, 0, "a"]], [[0, True, "a"]], [[0, 0, "a b"]], [[0, 0, ""]], [[0, 0, "a", []]],
                    [[0, 0, "a", True]], [[0, 0, "a", float("inf")]], [[0, 0, "a", "x" * 1001]]):
            with self.subTest(str(bad)[:40]), self.assertRaises(ValueError):
                specials.parse(bad, 4, 2)


class ExportTest(SpecialsCase):
    def test_a_strip_holds_them_and_gives_them_back(self):
        self.settings(json.dumps({"godot": False, "strips": {}, "sprites_dir": "art", "export_dir": "art"}))
        editor = server.Project(self.root, os.path.join(self.root, "state"))
        doc = tq.to_json(tq.normalize(self.sprite(mode="strip", dir="art")))
        self.assertIsNone(editor.save("art/lamp.tqsprite", doc)["export"]["error"])
        path = os.path.join(self.root, "art", "lamp@2.png")
        # In pixels of the picture, by row; the upper layer's where two have one; a guide's are not in the game.
        self.assertEqual(json.loads(text_of(path)["Specials"]), [
            {"x": 0, "y": 0, "key": "sparks"}, {"x": 4, "y": 0, "key": "sparks", "value": 2},
            {"x": 5, "y": 0, "key": "speed", "value": 1.5}, {"x": 7, "y": 1, "key": "door", "value": "Käme 1"}])
        with mock.patch("sys.stdout", new=io.StringIO()) as out:
            self.assertEqual(sprite_tool.main(["info", path]), 0)
        self.assertIn("  specials    4\n    0, 0: sparks\n    4, 0: sparks = 2\n", out.getvalue())
        with mock.patch("sys.stdout", new=io.StringIO()) as out:
            self.assertEqual(sprite_tool.main(["specials", path]), 0)
        self.assertEqual(json.loads(out.getvalue()), {path: json.loads(text_of(path)["Specials"])})
        os.remove(os.path.join(self.root, "art", "lamp.tqsprite"))
        doc = editor.open("art/lamp@2.png")["doc"]
        self.assertEqual([d.get("specials") for d in doc["layers"][0]["drawings"]], [
            [[0, 0, "sparks"]], [[0, 0, "sparks", 2], [1, 0, "speed", 1.5], [3, 1, "door", "Käme 1"]]])
        # Without any, the picture is the one it would have been without this feature.
        for drawing in doc["layers"][0]["drawings"]:
            drawing.pop("specials")
        self.assertEqual(editor.save("art/lamp.tqsprite", doc)["export"]["foreign"], [])
        self.assertEqual(sorted(text_of(path)), ["Hash", "Software", "Source"])

    def test_a_sheet_has_a_cell_for_each_set_of_them(self):
        os.makedirs(os.path.join(self.root, "sprites"))
        self.settings("{}")
        path = os.path.join(self.root, "sprites", "lamp.tqsprite")
        sprite = self.sprite(mode="sprite", dir="out")
        tq.save(sprite, path)
        godot.export(sprite, path, self.root)
        sheet = os.path.join(self.root, "out", "lamp.png")
        with open(sheet, "rb") as f:
            data = f.read()
        self.assertEqual(png.decode(data)[:2], (8, 2), "two cells, though the frames look the same")
        self.assertEqual([(i["x"], i["y"], i["key"]) for i in json.loads(png.read_text(data)["Specials"])],
                         [(0, 0, "sparks"), (4, 0, "sparks"), (5, 0, "speed"), (7, 1, "door")])
        self.assertEqual(godot.owner_info(sheet), (True, "res://sprites/lamp.tqsprite", False))
        # Values that somebody else wrote into the file are a change to it like any other.
        with open(sheet, "wb") as f:
            f.write(data.replace(b'"sparks"', b'"embers"'))
        self.assertTrue(png.image_hash(data.replace(b'"sparks"', b'"embers"')) != png.read_text(data)["Hash"])


class ProjectTest(SpecialsCase):
    def test_the_settings_name_them(self):
        self.settings(json.dumps({"specials": KINDS + [{"key": "a b"}, {"key": "door"}, {"key": "x", "value": []},
                                                       {"key": "y", "color": "red"}, {"key": "z", "size": 1}, 5]}))
        settings = project.load(self.root)
        self.assertEqual(settings.to_json()["specials"][:2], [
            {"key": "sparks", "name": "sparks", "value": None, "color": "#ff8800", "note": None},
            {"key": "door", "name": "Leads to", "value": "text", "color": None, "note": None}])
        self.assertEqual(([k["key"] for k in settings.specials], len(settings.warnings)),
                         (["sparks", "door", "speed", "ground"], 6), settings.warnings)

    def test_the_editor_writes_its_own_key_and_no_other_byte(self):
        editor = server.Project(self.root, os.path.join(self.root, "state"))
        put = lambda kind, key="": editor.put_special(key, json.dumps(kind).encode())["specials"]  # noqa: E731
        # No settings file yet: one with nothing else in it.
        self.assertEqual([k["key"] for k in put({"key": "sparks"})], ["sparks"])
        with open(self.config, encoding="utf-8") as f:
            self.assertEqual(f.read(), '{\n  "specials": [\n    {"key": "sparks"}\n  ]\n}\n')
        before, after = '{ "untitled" : {"w":8,\r\n\t"h": 8},\r\n "specials"', ',  "moods": null, "x": [1.50, "\\u00e4}"]}\r\n\r\n'
        self.settings(before + ":[ ]" + after)
        put({"key": "sparks", "color": "#ff8800", "note": ""})
        put({"key": "door", "name": "Leads to", "value": ["Käme", "mill"]})
        kinds = put({"key": "ember"}, "sparks")  # renamed, in its place
        self.assertEqual([k["key"] for k in kinds], ["ember", "door"])
        for bad in ({"key": "door"}, {"key": "a b"}, {"key": "a", "value": "date"}):
            with self.subTest(bad), self.assertRaises(server.ApiError):
                put(bad, "ember")
        self.assertEqual([k["key"] for k in editor.delete_special("ember")["specials"]], ["door"])
        with open(self.config, encoding="utf-8", newline="") as f:
            text = f.read()
        self.assertEqual(text, before + ':[\n    {"key": "door", "name": "Leads to", "value": ["Käme", "mill"]}\n  ]' + after)
        # A key that is not there yet goes last.
        self.settings('{"godot": false}')
        put({"key": "a"})
        with open(self.config, encoding="utf-8") as f:
            self.assertEqual(f.read(), '{"godot": false,\n  "specials": [\n    {"key": "a"}\n  ]}')


class _Palette:
    colors = [(192, 48, 38)]


if __name__ == "__main__":
    unittest.main()
