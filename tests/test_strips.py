"""Tests for strips (spritelib/strips.py): PNGs of frames side by side with a glow beside them, opened
as sprites and written again where the game reads them; whose a PNG is, and what the server makes of
a link to one. Synthetic sprites in a project that has no use for Godot.
"""
import json
import os
import tempfile
import unittest
from unittest import mock

import server
import sprite_tool
from spritelib import gpl, png, project, strips, tqsprite as tq

COLORS = gpl.load_gpl(project.BUNDLED_PALETTE).colors
RED, BLUE, SKY = (bytes((*COLORS[i], 255)) for i in (57, 160, 170))
ODD, FAINT, NONE = bytes([1, 2, 3, 255]), bytes((*COLORS[57], 90)), bytes(4)  # ODD: not a palette color
SETTINGS = {
    "godot": False, "sprites_dir": "art", "export_dir": "art",
    "strips": {"fps": 8, "speeds": {"torch": 5},
               "speeds_in": [{"file": "data/foes.json", "name": "looks", "fps": "fps"}]},
}


class StripCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="tq-strips-")
        self.addCleanup(tmp.cleanup)
        self.root = os.path.join(os.path.realpath(tmp.name), "game")
        self.kept = os.path.join(os.path.realpath(tmp.name), "state", "replaced")
        os.makedirs(os.path.join(self.root, "art"))
        self.write("tumeric-sprite.json", json.dumps(SETTINGS))
        self.write("data/foes.json", json.dumps({"bat": {"looks": "bat", "fps": 13.0}, "big": [{"looks": "bat", "fps": 9}]}))
        self.project = server.Project(self.root, os.path.dirname(self.kept))

    def path(self, rel):
        return os.path.join(self.root, *rel.split("/"))

    def write(self, rel, text):
        os.makedirs(os.path.dirname(self.path(rel)), exist_ok=True)
        with open(self.path(rel), "w", encoding="utf-8") as f:
            f.write(text)

    def paint(self, rel, *rows):
        """A PNG drawn by hand: rows of pixels."""
        with open(self.path(rel), "wb") as f:
            f.write(png.encode_rgba(len(rows[0]) // 4, len(rows), b"".join(rows)))

    def bytes(self, rel):
        with open(self.path(rel), "rb") as f:
            return f.read()

    def pixels(self, rel):
        return png.decode(self.bytes(rel))[2]

    def pngs(self):
        return sorted(f for f in os.listdir(self.path("art")) if f.endswith(".png"))

    def bat(self):
        """Two frames of 3x1, one with pixels no palette color has and a faint one; what shines in the second."""
        self.paint("art/bat@2.png", RED + BLUE + NONE + RED + ODD + FAINT)
        self.paint("art/bat@2.glow.png", NONE * 4 + SKY + FAINT)

    def change(self, answer, edit):
        """Opens the answer's document, lets edit(sprite) change it and saves it."""
        sprite = tq.from_json(answer["doc"])[0]
        edit(sprite)
        return self.project.save(answer["path"], tq.to_json(tq.normalize(sprite)))


class RoundTripTest(StripCase):
    def test_a_strip_opens_with_its_frames_and_its_glow_and_saves_as_it_was(self):
        self.bat()
        before = {f: self.bytes("art/" + f) for f in self.pngs()}
        answer = self.project.open("art/bat@2.png")
        self.assertEqual((answer["path"], answer["importedFrom"], answer["exists"]), ("art/bat.tqsprite", "art/bat@2.png", False))
        sprite = tq.from_json(answer["doc"])[0]
        self.assertEqual((sprite.width, sprite.height, sprite.frames), (3, 1, [77, 77]))  # 13 frames a second
        self.assertEqual([(l.name, l.glow, l.reference, l.cels) for l in sprite.layers],
                         [("Image", False, False, [0, 1]), ("Glow", True, True, [None, 0])])
        self.assertEqual(sprite.export, {"mode": "strip", "name": "bat", "dir": "art", "scene": False, "auto": True})
        # What the palette has not is told, never changed unasked.
        self.assertEqual(answer["unlike"], {"remapped": 1, "colors": ["#010203"]})
        snapped = tq.from_json(self.project.open("art/bat@2.png", snap=True)["doc"])[0]
        self.assertEqual(tq.check(snapped, self.project.palette()), [])

        saved = self.project.save(answer["path"], answer["doc"])
        self.assertEqual((saved["export"]["error"], saved["export"]["foreign"]), (None, []))
        self.assertEqual(saved["export"]["files"], ["res://art/bat@2.png", "res://art/bat@2.glow.png"])
        self.assertEqual({f: self.bytes("art/" + f) for f in self.pngs()}, before, "the files are left alone")
        # The game's own files, written anew with this sprite's marks: the same pixels.
        self.project.export(answer["path"], replace=True)
        self.assertNotEqual(self.bytes("art/bat@2.png"), before["bat@2.png"])
        self.assertEqual({f: png.decode(d)[2] for f, d in before.items()}, {f: self.pixels("art/" + f) for f in before})
        self.assertFalse(os.path.exists(self.kept), "nothing was lost, so nothing is kept")

    def test_a_faint_pixel_over_another_layer_is_written_as_it_is_shown(self):
        sprite = tq.Sprite(1, 1, layers=[tq.Layer("Under", [0], [tq.Drawing(0, 0, 1, 1, bytes([0, 0, 200, 255]))]),
                                         tq.Layer("Over", [0], [tq.Drawing(0, 0, 1, 1, bytes([200, 0, 0, 51]))])])
        self.assertEqual(strips._strip(sprite, [0, 1]), bytes([40, 0, 160, 255]))  # doc.js `over`
        # A color variant swaps the palette's colors, not the mix of two.
        lut = {200 | 255 << 24: 100 << 8 | 255 << 24}
        self.assertEqual(strips._strip(sprite, [0, 1], lut), bytes([0, 20, 160, 255]))

    def test_a_width_that_the_frames_do_not_divide_is_an_error(self):
        self.paint("art/bat@2.png", RED * 3)
        with self.assertRaisesRegex(server.ApiError, "3 pixels wide, which 2 frames do not divide"):
            self.project.open("art/bat@2.png")


class OwnershipTest(StripCase):
    def repaint(self, answer, color=BLUE):
        return self.change(answer, lambda s: setattr(s.layers[0], "drawings", [tq.Drawing(0, 0, 3, 1, color * 3)] * 2))

    def test_a_hand_drawn_strip_is_replaced_after_one_question_and_a_copy_is_kept(self):
        self.bat()
        before = self.bytes("art/bat@2.png")
        saved = self.repaint(self.project.open("art/bat@2.png"))
        self.assertEqual(saved["export"]["foreign"], [{"file": "res://art/bat@2.png", "why": "not made by this sprite"}])
        self.assertEqual((saved["export"]["files"], self.bytes("art/bat@2.png")), ([], before))
        self.assertTrue(os.path.isfile(self.path("art/bat.tqsprite")), "the sprite itself is saved")

        agreed = self.project.export("art/bat.tqsprite", replace=True)
        self.assertEqual((agreed["foreign"], len(agreed["copies"])), ([], 1))
        with open(agreed["copies"][0], "rb") as f:
            self.assertEqual((os.path.dirname(agreed["copies"][0]), f.read()), (self.kept, before))
        # From now on both files are the sprite's own.
        again = self.repaint(self.project.open("art/bat.tqsprite"), RED)
        self.assertEqual((again["export"]["foreign"], again["export"]["copies"]), ([], []))
        self.assertEqual(self.pixels("art/bat@2.png"), RED * 6)
        # Until another program changes one, or it turns out to be another sprite's.
        self.paint("art/bat@2.png", SKY * 6)
        self.assertEqual(self.repaint(self.project.open("art/bat.tqsprite"))["export"]["foreign"][0]["file"], "res://art/bat@2.png")
        other = self.project.open("art/bat.tqsprite")["doc"]
        self.assertRegex(self.project.save("art/other.tqsprite", other)["export"]["error"],
                         "bat@2.glow.png belongs to another sprite, art/bat.tqsprite")

    def test_there_is_one_strip_of_a_name(self):
        self.bat()
        self.project.save("art/bat.tqsprite", self.project.open("art/bat@2.png")["doc"])
        self.project.export("art/bat.tqsprite", replace=True)

        def third_frame(sprite):
            sprite.frames.append(100)
            for layer in sprite.layers:
                layer.cels.append(0)

        saved = self.change(self.project.open("art/bat.tqsprite"), third_frame)
        self.assertEqual(saved["export"]["removed"], ["res://art/bat@2.glow.png", "res://art/bat@2.png"])
        self.assertRegex(saved["export"]["warnings"][0], "different durations")
        self.assertEqual(self.pngs(), ["bat@3.glow.png", "bat@3.png"])
        # Without anything that shines there is no glow; one frame has no number. A color variant
        # is a strip of its own, whose name the game does not take for a number of frames.
        self.paint("art/bat@9.png", RED * 9)  # by hand: not taken away unasked

        def single(sprite):
            sprite.frames, sprite.layers = [100], sprite.layers[:1]
            sprite.layers[0].cels = [0]
            sprite.variants = [{"name": "blue", "map": {57: 160}}]

        saved = self.change(self.project.open("art/bat.tqsprite"), single)
        self.assertEqual([f["file"] for f in saved["export"]["foreign"]], ["res://art/bat@9.png"])
        self.assertEqual(self.pngs(), ["bat@3.glow.png", "bat@3.png", "bat@9.png"])
        self.project.export("art/bat.tqsprite", replace=True)
        self.assertEqual(self.pngs(), ["bat-blue.png", "bat.png"])
        self.assertEqual(self.pixels("art/bat-blue.png"), BLUE * 2 + NONE)

    def test_the_command_line_asks_too(self):
        self.bat()
        self.repaint(self.project.open("art/bat@2.png"))
        with self.assertRaisesRegex(sprite_tool.ToolError, "bat@2.png was not made by this sprite. Pass --replace"):
            args = mock.Mock(replace=False, project=self.root)
            sprite_tool.export_strips(args, self.path("art/bat.tqsprite"), tq.load(self.path("art/bat.tqsprite")), [])


class LinkTest(StripCase):
    def test_a_link_to_a_strip_opens_its_sprite(self):
        self.bat()
        self.paint("art/bat@2.glow.png", NONE * 4 + SKY + SKY)
        listed = {f["path"]: f for f in self.project.files()["files"]}
        self.assertEqual(list(listed), ["art/bat@2.png"])  # not its glow
        self.assertEqual([listed["art/bat@2.png"][k] for k in ("frames", "width", "height")], [2, 3, 1])
        self.assertEqual(png.read_header(self.project.thumb("art/bat@2.png").body), (3, 1))  # its first frame
        # A glow opens with its picture, and an old number of frames finds the strip there is.
        for link in ("art/bat@2.glow.png", "art/bat@4.png", "art/bat.png"):
            answer = self.project.open(link)
            self.assertEqual(answer["importedFrom"], "art/bat@2.png", link)
        self.assertIn("art/bat.png is not there; bat@2.png is the strip of that name", answer["warnings"])

        # Once there is a sprite it is what opens, whatever became of the PNG; the strip only when asked for.
        self.project.save("art/bat.tqsprite", self.project.open("art/bat@2.png")["doc"])
        answer = self.project.open("art/bat@4.png")
        self.assertEqual((answer["path"], answer["importedFrom"]), ("art/bat.tqsprite", None))
        self.assertEqual(answer["strip"], {"path": "art/bat@4.png", "differs": False})
        self.paint("art/bat@2.png", SKY * 6)
        self.assertTrue(self.project.open("art/bat@2.png")["strip"]["differs"])
        answer = self.project.open("art/bat@2.png", picture=True)
        self.assertEqual((answer["importedFrom"], answer["exists"]), ("art/bat@2.png", True))
        with self.assertRaises(server.ApiError) as caught:
            self.project.open("art/ghost@6.png")
        self.assertEqual(caught.exception.status, 404)

    def test_a_renamed_sprite_takes_its_strips_along(self):
        self.bat()
        self.project.save("art/bat.tqsprite", self.project.open("art/bat@2.png")["doc"])
        self.project.export("art/bat.tqsprite", replace=True)
        doc = self.project.open("art/bat.tqsprite")["doc"]
        doc["export"]["name"] = "wolf"
        renamed = self.project.save("art/wolf.tqsprite", doc, rename_from="art/bat.tqsprite")["renamed"]
        self.assertEqual((sorted(renamed["deleted"]), renamed["kept"]), (["res://art/bat@2.glow.png", "res://art/bat@2.png"], []))
        self.assertEqual(self.pngs(), ["wolf@2.glow.png", "wolf@2.png"])


class SettingsTest(StripCase):
    def test_strips_and_a_project_without_godot(self):
        answer = self.project.project_json()
        self.assertEqual(answer["strips"], {"fps": 8, "speeds": {"torch": 5, "bat": 13.0}})
        self.assertEqual((answer["godot_files"], {p["export"]["mode"] for p in answer["presets"]}), (False, {"strip"}))
        self.assertEqual((answer["root"], answer["warnings"]), (self.root, []))
        # Without Godot strips are all there is; with it they are off until they are asked for.
        for data, on in (({"godot": False}, True), ({"strips": True}, True), ({}, False), ({"strips": False}, False)):
            self.write("tumeric-sprite.json", json.dumps(data))
            settings = project.load(self.root)
            self.assertEqual((bool(settings.strips), settings.warnings), (on, []), data)
        self.write("tumeric-sprite.json", json.dumps({
            "godot": False, "strips": {"fps": 0, "speeds": {"a": "x", "b": 4}, "speeds_in": [{"file": "../x"}, dict(
                SETTINGS["strips"]["speeds_in"][0], file="gone.json")]},
            "presets": [{"id": "a", "title": "A", "w": 1, "h": 1}, {"id": "b", "title": "B", "w": 1, "h": 1, "export": {"mode": "layers"}}]}))
        answer = self.project.project_json()
        self.assertEqual((answer["strips"], [p["id"] for p in answer["presets"]]), ({"fps": 10, "speeds": {"b": 4}}, ["a"]))
        for text, warning in zip(("fps", "speeds", "speeds_in", "'godot' is false", "gone.json: No such file"), answer["warnings"]):
            self.assertIn(text, warning)
        self.assertEqual(len(answer["warnings"]), 5)


if __name__ == "__main__":
    unittest.main()
