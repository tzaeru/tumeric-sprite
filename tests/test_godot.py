"""Tests for spritelib/godot.py: sheets, SpriteFrames text, UIDs, ownership guard, and (when a
Godot binary is available) that the export loads in a Godot 4 project.

    python3 -m unittest discover -s tests -t .

The Godot tests use $GODOT, else a `godot` binary in the real project under test or next to the
editor's own folder, and always run in a temp project. With $TUMERIC_SPRITE_TEST_PROJECT naming a
real project that has rooms (tumeric-sprite.json), a room sprite is also added to rooms in a
throwaway copy of that project and run there.
"""
import difflib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
EDITOR_DIR = os.path.dirname(HERE)
if EDITOR_DIR not in sys.path:
    sys.path.insert(0, EDITOR_DIR)

from spritelib import godot, png, project, tqsprite as tq  # noqa: E402

REAL_PROJECT = os.environ.get("TUMERIC_SPRITE_TEST_PROJECT")  # a real project to check as well; only ever copied
GODOT = next((path for path in (os.environ.get("GODOT"), REAL_PROJECT and os.path.join(REAL_PROJECT, "godot"),
                                os.path.join(os.path.dirname(EDITOR_DIR), "godot"))
              if path and os.path.isfile(path) and os.access(path, os.X_OK)), None)

DARK = (20, 16, 24, 255)
RED = (200, 40, 40, 255)
GREEN = (40, 200, 40, 255)
BLUE = (40, 40, 200, 255)
YELLOW = (230, 220, 40, 255)
SKY = (120, 170, 230, 255)
WHITE = (250, 250, 250, 255)
TRUNK = (90, 60, 30, 255)
CLEAR = (0, 0, 0, 0)
# A synthetic palette for color variants: index 0 is RED, 1 is YELLOW.
PALETTE_GPL = "GIMP Palette\nName: test\n#\n200 40 40 Red\n230 220 40 Yellow\n"


def rect(x, y, w, h, color):
    return tq.Drawing(x, y, w, h, bytes(color) * (w * h))


def hero_sprite():
    """6x5, five frames, three tags; a hidden layer (exported), a sketch and a reference (not)."""
    return tq.Sprite(6, 5, frames=[100, 250, 150, 150, 400], layers=[
        tq.Layer("Shadow", [0] * 5, [rect(0, 4, 6, 1, DARK)], visible=False),
        tq.Layer("Body", [0, 1, 0, 2, 1], [rect(1, 0, 2, 3, RED), rect(2, 0, 2, 3, GREEN),
                                            rect(3, 1, 2, 3, BLUE)]),
        tq.Layer("Sketch", [0] * 5, [rect(0, 0, 6, 5, YELLOW)], export=False),
        tq.Layer("Ref", [0] * 5, [rect(0, 0, 1, 1, (10, 20, 30, 128))], reference=True),
    ], tags=[
        tq.Tag("idle", 0, 1),
        tq.Tag("walk", 1, 4, "pingpong"),
        tq.Tag("back", 2, 4, "reverse", loop=False),
    ], export={"mode": "sprite", "name": "", "dir": "sprites/export", "scene": True})


def room_sprite():
    """8x4, three frames, no tags, layers mode with a scene."""
    return tq.Sprite(8, 4, frames=[250, 250, 250], layers=[
        tq.Layer("Sky", [0, 0, 0], [rect(0, 0, 8, 4, SKY)]),
        tq.Layer("Photo", [0, 0, 0], [rect(0, 0, 8, 4, (1, 2, 3, 77))], reference=True),
        tq.Layer("Cloud 1", [0, 1, 2], [rect(k, 0, 3, 1, WHITE) for k in range(3)]),
        tq.Layer("Notes", [0, 0, 0], [rect(0, 0, 2, 2, YELLOW)], export=False),
        tq.Layer("Big Tree", [0, None, 0], [rect(5, 1, 2, 3, TRUNK)]),
    ], export={"mode": "layers", "name": "woods", "dir": "sprites/export", "scene": True})


# Expected animations, written out by hand: (name, speed, loop, [(duration, cell), ...]).
HERO_ANIMS = [
    ("back", 1000 / 150, False, [(400 / 150, 1), (1.0, 2), (1.0, 0)]),
    ("idle", 10.0, True, [(1.0, 0), (2.5, 1)]),
    ("walk", 1000 / 150, True, [(250 / 150, 1), (1.0, 0), (1.0, 2), (400 / 150, 1), (1.0, 2),
                                (1.0, 0)]),
]


def make_project(root):
    os.makedirs(os.path.join(root, "sprites"), exist_ok=True)
    with open(os.path.join(root, "project.godot"), "w", encoding="utf-8") as f:
        f.write('config_version=5\n\n[application]\n\nconfig/name="tq-export-test"\n')
    return root


def read(path, mode="r"):
    with open(path, mode, **({} if "b" in mode else {"encoding": "utf-8"})) as f:
        return f.read()


def write(path, data):
    with open(path, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode("utf-8"))


def tree(folder, exts=("",)):
    """{path inside folder, with "/": bytes} of the files in it and its subfolders (names ending with exts)."""
    out = {}
    for dirpath, _, names in os.walk(folder):
        for n in names:
            if n.endswith(exts):
                path = os.path.join(dirpath, n)
                out[os.path.relpath(path, folder).replace(os.sep, "/")] = read(path, "rb")
    return dict(sorted(out.items()))


def pixel(rgba, width, x, y):
    o = (y * width + x) * 4
    return tuple(rgba[o:o + 4])


def parse_tres_animations(text):
    """[(name, speed, loop, [(duration, cell index)])] from our .tres text."""
    regions = {m.group(1): tuple(map(int, m.group(2).split(", "))) for m in re.finditer(
        r'\[sub_resource type="AtlasTexture" id="([^"]+)"\]\natlas = [^\n]+\nregion = Rect2\(([^)]+)\)', text)}
    body = text.split("animations = ", 1)[1].split("\nmetadata/", 1)[0]
    anims = json.loads(re.sub(r'SubResource\("([^"]+)"\)', r'"\1"', body).replace('&"', '"'))
    out = []
    for a in anims:
        frames = [(f["duration"], regions[f["texture"]]) for f in a["frames"]]
        out.append((a["name"], a["speed"], a["loop"], frames))
    return out


class UidTest(unittest.TestCase):
    def test_uid_text(self):
        # Godot's base 34: a..y = 0..24, 0..8 = 25..33.
        self.assertEqual([godot.uid_to_text(n) for n in (1, 25, 34)], ["uid://b", "uid://0", "uid://ba"])
        # UIDs as Godot wrote them, and a new one, read back to themselves.
        for uid in ("uid://cgoah5aknqh5n", "uid://06etwaheg74q", "uid://ccaukcfiuquv1", godot.new_uid()):
            self.assertRegex(uid, r"^uid://[a-y0-8]+$")
            self.assertEqual(godot.uid_to_text(godot.uid_from_text(uid)), uid)
        for bad in ("uid://", "uid://z", "uid://9", "res://a", "", None):
            self.assertIsNone(godot.uid_from_text(bad))


class ExportTest(unittest.TestCase):
    def setUp(self):
        self.root = make_project(tempfile.mkdtemp(prefix="tq-export-"))
        self.sheets = os.path.join(self.root, "sprites", "export")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def save(self, sprite, name):
        path = os.path.join(self.root, "sprites", name)
        tq.save(sprite, path)
        return path

    def outputs(self):
        return tree(self.sheets)

    def test_sprite_mode_sheet_and_frames(self):
        src = self.save(hero_sprite(), "Hero.tqsprite")
        result = godot.export(tq.load(src), src, self.root)
        self.assertEqual(result.files, ["res://sprites/export/hero.png", "res://sprites/export/hero.tres",
                                        "res://sprites/export/hero.tscn"])
        self.assertEqual(result.warnings, [])
        data = read(os.path.join(self.sheets, "hero.png"), "rb")
        self.assertEqual(png.read_text(data), {"Software": "tumeric-sprite-editor",
                                               "Source": "res://sprites/Hero.tqsprite",
                                               "Hash": png.image_hash(data)})
        w, h, rgba = png.decode(data)
        self.assertEqual((w, h), (18, 5))  # three unique frames side by side
        cases = [((1, 0), RED), ((0, 0), CLEAR), ((0, 4), DARK), ((8, 0), GREEN), ((7, 0), CLEAR),
                 ((15, 1), BLUE), ((15, 0), CLEAR), ((15, 4), DARK), ((17, 4), DARK)]
        for (x, y), color in cases:
            self.assertEqual(pixel(rgba, w, x, y), color, (x, y))

        tres = read(os.path.join(self.sheets, "hero.tres"))
        self.assertRegex(tres.splitlines()[0], r'^\[gd_resource type="SpriteFrames" format=3 uid="uid://[a-y0-8]+"\]$')
        self.assertIn('[ext_resource type="Texture2D" path="res://sprites/export/hero.png" id="1_', tres)
        self.assertIn('metadata/generator = "tumeric-sprite-editor"\n'
                      'metadata/source = "res://sprites/Hero.tqsprite"\n', tres)
        got = parse_tres_animations(tres)
        cells = {0: (0, 0, 6, 5), 1: (6, 0, 6, 5), 2: (12, 0, 6, 5)}
        self.assertEqual([a[0] for a in got], [a[0] for a in HERO_ANIMS])
        for (name, speed, loop, frames), (_, xspeed, xloop, xframes) in zip(got, HERO_ANIMS):
            self.assertAlmostEqual(speed, xspeed, places=9, msg=name)
            self.assertEqual(loop, 1 if xloop else 0, name)
            self.assertEqual([r for _, r in frames], [cells[c] for _, c in xframes], name)
            for (d, _), (xd, _) in zip(frames, xframes):
                self.assertAlmostEqual(d, xd, places=6, msg=name)
        # Floats as Godot writes them: float32 durations, float64 speeds.
        self.assertIn('"duration": 1.6666666,', tres)
        self.assertIn('"speed": 6.666666666666667\n', tres)

        tscn = read(os.path.join(self.sheets, "hero.tscn"))
        self.assertIn('[node name="hero" type="Node2D" unique_id=', tscn)
        self.assertIn('[node name="AnimatedSprite2D" type="AnimatedSprite2D" parent="." unique_id=', tscn)
        # The origin is at the feet: the bottom centre of the picture.
        self.assertIn('animation = &"idle"\nautoplay = "idle"\ncentered = false\noffset = Vector2(-3, -5)\n', tscn)

    def test_reexport_is_byte_identical_and_keeps_uids(self):
        # "ő" does not fit the PNG's latin-1 text (it holds "?" instead); the files are still ours.
        for name in ("hero.tqsprite", "Kuusi ő.tqsprite"):
            with self.subTest(name):
                shutil.rmtree(self.sheets, ignore_errors=True)
                src = self.save(hero_sprite(), name)
                godot.export(tq.load(src), src, self.root)
                first = self.outputs()
                mtimes = {n: os.stat(os.path.join(self.sheets, n)).st_mtime_ns for n in first}
                self.assertEqual(godot.export(tq.load(src), src, self.root).warnings, [])
                self.assertEqual(self.outputs(), first)
                self.assertEqual({n: os.stat(os.path.join(self.sheets, n)).st_mtime_ns for n in first}, mtimes)

                # A change elsewhere keeps the resource UIDs.
                sprite = tq.load(src)
                sprite.frames[0] = 120
                godot.export(sprite, src, self.root)
                second = self.outputs()
                self.assertEqual(second.keys(), first.keys())
                for n in second:
                    if n.endswith(".tres"):
                        self.assertNotEqual(second[n], first[n])
                    if n.endswith((".tres", ".tscn")):
                        self.assertEqual(godot.resource_uid(second[n].decode()),
                                         godot.resource_uid(first[n].decode()))

    def test_layers_mode_scenes(self):
        sprite = room_sprite()
        sprite.layers[4].front = True  # Big Tree: in front of the characters
        sprite.layers[3].front = True  # Notes: not exported, so it does not count
        src = self.save(sprite, "room.tqsprite")
        result = godot.export(tq.load(src), src, self.root)
        # The scenes are in the export folder; each layer's files are in a folder named after the sprite.
        self.assertEqual(result.files, [
            "res://sprites/export/woods/woods-sky.png", "res://sprites/export/woods/woods-sky.tres",
            "res://sprites/export/woods/woods-cloud-1.png", "res://sprites/export/woods/woods-cloud-1.tres",
            "res://sprites/export/woods/woods-big-tree.png", "res://sprites/export/woods/woods-big-tree.tres",
            "res://sprites/export/woods.tscn", "res://sprites/export/woods-front.tscn"])
        self.assertEqual(godot.output_paths(tq.load(src), src, self.root)[2], result.files)
        self.assertEqual(sorted(os.listdir(self.sheets)), ["woods", "woods-front.tscn", "woods.tscn"])
        self.assertEqual(sorted("res://sprites/export/" + n for n in self.outputs()), sorted(result.files))
        layers = os.path.join(self.sheets, "woods")
        sizes = {n: png.decode(read(os.path.join(layers, n + ".png"), "rb"))[:2]
                 for n in ("woods-sky", "woods-cloud-1", "woods-big-tree")}
        self.assertEqual(sizes, {"woods-sky": (8, 4), "woods-cloud-1": (24, 4), "woods-big-tree": (16, 4)})
        _, _, rgba = png.decode(read(os.path.join(layers, "woods-sky.png"), "rb"))
        self.assertEqual(pixel(rgba, 8, 0, 0), SKY)  # reference layer above it is not baked in
        tres = read(os.path.join(layers, "woods-big-tree.tres"))
        self.assertIn('path="res://sprites/export/woods/woods-big-tree.png"', tres)
        anims = parse_tres_animations(tres)
        self.assertEqual(anims, [("default", 4.0, 1, [(1.0, (0, 0, 8, 4)), (1.0, (8, 0, 8, 4)),
                                                      (1.0, (0, 0, 8, 4))])])
        back = read(os.path.join(self.sheets, "woods.tscn"))
        front = read(os.path.join(self.sheets, "woods-front.tscn"))
        self.assertEqual(re.findall(r'\[node name="([^"]+)" type="AnimatedSprite2D"', back), ["Sky", "Cloud 1"])
        self.assertEqual(re.findall(r'\[node name="([^"]+)" type="AnimatedSprite2D"', front), ["Big Tree"])
        self.assertIn('[node name="woods-front" type="Node2D"', front)
        self.assertIn('path="res://sprites/export/woods/woods-big-tree.tres"', front)
        self.assertNotIn("animation = ", back)  # "default" is Godot's default value
        self.assertEqual(back.count('autoplay = "default"'), 2)
        self.assertNotIn("offset", back)  # rooms keep the top-left origin
        self.assertNotEqual(godot.resource_uid(back), godot.resource_uid(front))
        # No front layers any more: the front scene is stale; sprite mode never splits.
        sprite.layers[4].front = False
        result = godot.export(sprite, src, self.root)
        self.assertEqual(result.stale, ["res://sprites/export/woods-front.tscn"])
        sprite.layers[4].front = True
        sprite.export["mode"] = "sprite"
        self.assertEqual(godot.scene_names(sprite, "woods"), [("woods", False)])

    def test_flat_layer_files_move_into_the_room_folder(self):
        sprite = room_sprite()
        sprite.layers[4].front = True
        src = self.save(sprite, "room.tqsprite")
        godot.export(tq.load(src), src, self.root)
        # As exports left a room before rooms had folders: the layer files flat in the export
        # folder, their paths written that way, and Godot's .import next to each sheet.
        layers = os.path.join(self.sheets, "woods")
        for n in os.listdir(layers):
            os.rename(os.path.join(layers, n), os.path.join(self.sheets, n))
            if n.endswith(".png"):
                write(os.path.join(self.sheets, n + ".import"),
                      f'[remap]\n\nimporter="texture"\nuid="{godot.new_uid()}"\n')
        os.rmdir(layers)
        for n in os.listdir(self.sheets):
            if n.endswith((".tres", ".tscn")):
                text = godot._HASH_RE.sub(godot._HASH_LINE.format("") + "\n", read(os.path.join(self.sheets, n)))
                write(os.path.join(self.sheets, n), godot._stamp(text.replace("/woods/woods-", "/woods-")))

        def uid(rel):
            path = os.path.join(self.sheets, rel)
            return godot.import_uid(path) if rel.endswith(".png") else godot.resource_uid(read(path))

        flat = self.outputs()
        self.assertEqual(len(flat), 11)  # 3 sheets with .import, 3 SpriteFrames, 2 scenes
        mine = (True, "res://sprites/room.tqsprite", False)  # the export's, from this sprite, not edited
        self.assertTrue(all(godot.owner_info(os.path.join(self.sheets, n)) == mine
                            for n in flat if not n.endswith(".import")))
        uids = {n: uid(n) for n in flat if not n.endswith(".import")}
        edited = flat["woods-sky.tres"].replace(b'"speed": 4.0', b'"speed": 5.0')  # in Godot: moved, not rewritten
        write(os.path.join(self.sheets, "woods-sky.tres"), edited)

        result = godot.export(tq.load(src), src, self.root)
        self.assertEqual(result.warnings, ["moved 6 layer files from res://sprites/export/ into "
                                           "res://sprites/export/woods/, where a room's layer files go now; "
                                           "they keep their UIDs"])
        self.assertEqual((result.stale, result.edited), ([], [{"file": "res://sprites/export/woods/woods-sky.tres",
                                                               "also": ["res://sprites/export/woods/woods-sky.png"]}]))
        moved = self.outputs()
        self.assertEqual(sorted(moved), sorted(n if n.startswith("woods.") or n.startswith("woods-front.")
                                               else "woods/" + n for n in flat))
        for n, was in uids.items():
            self.assertEqual(uid(n if n in moved else "woods/" + n), was, n)
        self.assertEqual(moved["woods/woods-sky.tres"], edited)
        self.assertEqual(moved["woods/woods-sky.png"], flat["woods-sky.png"])
        # What is written again names the new places, with the UIDs the files had.
        self.assertIn(f'[ext_resource type="Texture2D" uid="{uids["woods-cloud-1.png"]}" '
                      'path="res://sprites/export/woods/woods-cloud-1.png"', moved["woods/woods-cloud-1.tres"].decode())
        self.assertIn(f'uid="{uids["woods-big-tree.tres"]}" path="res://sprites/export/woods/woods-big-tree.tres"',
                      moved["woods-front.tscn"].decode())
        result = godot.export(tq.load(src), src, self.root)
        self.assertEqual((result.warnings, self.outputs()), ([], moved))

        # A flat file of that name from another sprite that still exists is not this room's to move.
        other = self.save(hero_sprite(), "moss.tqsprite")
        moss = tq.load(other)
        moss.export.update(name="woods-moss", scene=False)
        godot.export(moss, other, self.root)
        theirs = {n: data for n, data in self.outputs().items() if n.startswith("woods-moss.")}
        sprite = tq.load(src)
        sprite.layers.append(tq.Layer("Moss", [0, 0, 0], [rect(0, 3, 8, 1, GREEN)]))
        result = godot.export(sprite, src, self.root)
        self.assertEqual(result.warnings, [])
        after = self.outputs()
        self.assertEqual([n for n in after if "moss" in n], ["woods-moss.png", "woods-moss.tres",
                                                             "woods/woods-moss.png", "woods/woods-moss.tres"])
        self.assertEqual({n: after[n] for n in theirs}, theirs)

    def test_proposals_go_into_the_game_only_when_asked(self):
        def sprite(game, mode):
            body = rect(1, 0, 2, 3, RED)
            body.proposal = rect(2, 1, 1, 1, YELLOW)
            return tq.Sprite(6, 5, frames=[100, 100], layers=[
                tq.Layer("Body", [0, 0], [body], proposal={"visible": False, "game": game}),
                tq.Layer("Hat", [None, 0], [rect(0, 0, 1, 1, BLUE)]),
            ], export={"mode": mode, "name": "hero", "dir": "sprites/export", "scene": False})

        for mode, sheet in (("sprite", "hero"), ("layers", "hero/hero-body")):
            with self.subTest(mode):
                shutil.rmtree(self.sheets, ignore_errors=True)
                src = self.save(sprite(False, mode), "hero.tqsprite")
                godot.export(tq.load(src), src, self.root)
                w, _, rgba = png.decode(read(os.path.join(self.sheets, sheet + ".png"), "rb"))
                self.assertEqual(pixel(rgba, w, 2, 1), RED)  # kept out: the hand-drawn pixels only
                src = self.save(sprite(True, mode), "hero.tqsprite")
                godot.export(tq.load(src), src, self.root)
                w, _, rgba = png.decode(read(os.path.join(self.sheets, sheet + ".png"), "rb"))
                self.assertEqual(pixel(rgba, w, 2, 1), YELLOW)  # in the game: flattened over it
                self.assertEqual(pixel(rgba, w, 1, 1), RED)
                # Both frames show the same drawing (and so the same proposal): one cell per unit.
                self.assertEqual(w, 12 if mode == "sprite" else 6)

    def test_color_variants(self):
        write(os.path.join(self.root, "tumeric-256.gpl"), PALETTE_GPL)
        src = self.save(hero_sprite(), "hero.tqsprite")
        godot.export(tq.load(src), src, self.root)
        base = self.outputs()
        sprite = tq.load(src)
        sprite.variants = [{"name": "gold", "map": {0: 1}}]  # RED -> YELLOW
        tq.save(sprite, src)
        result = godot.export(tq.load(src), src, self.root)
        variant = [f"res://sprites/export/hero@gold.{ext}" for ext in ("png", "tres", "tscn")]
        self.assertEqual(result.files[3:], variant)
        after = self.outputs()
        self.assertEqual({n: after[n] for n in base}, base, "the sprite's own files are unchanged")
        w, _, rgba = png.decode(after["hero@gold.png"])
        _, _, plain = png.decode(base["hero.png"])
        self.assertEqual((pixel(rgba, w, 1, 0), pixel(plain, w, 1, 0)), (YELLOW, RED))
        self.assertEqual(rgba.replace(bytes(YELLOW), bytes(RED)), plain, "only RED changed")
        self.assertIn('[node name="hero_gold" type="Node2D"', after["hero@gold.tscn"].decode())
        self.assertEqual(godot.export(tq.load(src), src, self.root).files, result.files)
        self.assertEqual(self.outputs(), after, "a re-export is byte-identical")
        # Without the variant its files are old files of this sprite: listed, never deleted here.
        sprite.variants = []
        tq.save(sprite, src)
        self.assertEqual(godot.export(tq.load(src), src, self.root).stale, variant)
        self.assertEqual(self.outputs(), after)
        # A room's red front scene and red-front's scene would be one file: refused, nothing written.
        sprite = room_sprite()
        sprite.layers[-1].front = True
        sprite.variants = [{"name": "red", "map": {}}, {"name": "red-front", "map": {}}]
        src = self.save(sprite, "room.tqsprite")
        with self.assertRaises(godot.ExportError) as cm:
            godot.export(tq.load(src), src, self.root)
        self.assertIn("would both write woods@red-front.tscn", str(cm.exception))
        self.assertEqual(self.outputs(), after)

    def test_light_layer(self):
        sprite = room_sprite()
        sprite.layers[1].light = True  # the Photo guide: a half-lit 8x4 (alpha 77)
        sprite.layers[1].drawings[0] = rect(0, 0, 2, 4, (1, 2, 3, 77))
        sprite.layers[1].drawings.append(rect(6, 0, 2, 4, DARK))  # frame 2: not the mask's
        sprite.layers[1].cels[2] = 1
        src = self.save(sprite, "room.tqsprite")
        self.assertIn('"reference": true,\n      "light": true,', read(src))
        self.assertTrue(tq.load(src).layers[1].light)
        result = godot.export(tq.load(src), src, self.root)
        self.assertEqual(result.files[-1], "res://sprites/export/woods/light.png")
        files = self.outputs()
        self.assertEqual(sorted(files), ["woods.tscn", "woods/light.png", "woods/woods-big-tree.png", "woods/woods-big-tree.tres",
                                         "woods/woods-cloud-1.png", "woods/woods-cloud-1.tres", "woods/woods-sky.png",
                                         "woods/woods-sky.tres"], "never in the sheets")
        w, h, rgba = png.decode(files["woods/light.png"])
        self.assertEqual((w, h, pixel(rgba, w, 1, 3), pixel(rgba, w, 2, 0), pixel(rgba, w, 7, 0)),
                         (8, 4, (255, 255, 255, 77), CLEAR, CLEAR), "the first frame's alpha, white")
        self.assertEqual(png.read_text(files["woods/light.png"])["Source"], "res://sprites/room.tqsprite")
        self.assertEqual(godot.export(tq.load(src), src, self.root).files, result.files)
        self.assertEqual(self.outputs(), files, "a re-export is byte-identical")
        sprite.layers[1].light = False
        tq.save(sprite, src)
        self.assertEqual(godot.export(tq.load(src), src, self.root).stale, ["res://sprites/export/woods/light.png"])

    def test_refuses_files_it_did_not_write(self):
        src = self.save(hero_sprite(), "hero.tqsprite")
        os.makedirs(self.sheets)
        cases = {
            "hero.png": (png.encode_rgba(1, 1, b"\0\0\0\0", {"Software": "Aseprite"}),
                         "res://sprites/export/hero.png"),
            "hero.tscn": (b'[gd_scene format=3]\n\n[node name="hero" type="Node2D"]\n', "hero.tscn"),
            # Godot on a case-insensitive file system would mix them up.
            "Hero.png": (b"Aseprite Wizard sheet", "res://sprites/export/Hero.png (the same name in other case)"),
        }
        for name, (data, message) in cases.items():
            with self.subTest(name):
                write(os.path.join(self.sheets, name), data)
                with self.assertRaises(godot.ExportError) as cm:
                    godot.export(tq.load(src), src, self.root)
                self.assertIn(message, str(cm.exception))
                self.assertEqual(self.outputs(), {name: data})  # nothing written
                os.unlink(os.path.join(self.sheets, name))

    def test_other_refusals(self):
        src = self.save(room_sprite(), "room.tqsprite")
        clash = tq.load(src)
        clash.layers[4].name = "cloud-1"
        nothing = tq.load(src)
        for layer in nothing.layers:
            layer.export = False
        outside = tq.load(src)
        outside.export["dir"] = "../elsewhere"
        cases = [
            (clash, src, "would both export as woods-cloud-1"),
            (nothing, src, "nothing to export"),
            (outside, src, "export folder ../elsewhere"),
            (room_sprite(), os.path.join(os.path.dirname(self.root), "x.tqsprite"), "not inside the Godot project"),
        ]
        for sprite, path, message in cases:
            with self.subTest(message), self.assertRaises(godot.ExportError) as cm:
                godot.export(sprite, path, self.root)
            self.assertIn(message, str(cm.exception))
        self.assertEqual(self.outputs(), {})

    def test_same_name_from_another_sprite(self):
        a = self.save(hero_sprite(), "a.tqsprite")
        b = self.save(hero_sprite(), "b.tqsprite")
        sprite_a, sprite_b = tq.load(a), tq.load(b)
        sprite_a.export["name"] = sprite_b.export["name"] = "shared"
        sprite_b.frames[0] = 300
        godot.export(sprite_a, a, self.root)
        first = self.outputs()
        # While a.tqsprite exists, its files are its own.
        with self.assertRaises(godot.ExportError) as cm:
            godot.export(sprite_b, b, self.root)
        self.assertIn("res://sprites/export/shared.tres", str(cm.exception))
        self.assertIn("another sprite, res://sprites/a.tqsprite", str(cm.exception))
        self.assertEqual(self.outputs(), first)
        # Renamed or moved away: b takes the files over, with a warning.
        os.rename(a, os.path.join(self.root, "sprites", "a-old.tqsprite"))
        result = godot.export(sprite_b, b, self.root)
        self.assertTrue(any("exported from res://sprites/a.tqsprite, which no longer exists" in w
                            for w in result.warnings), result.warnings)
        self.assertNotEqual(self.outputs()["shared.tres"], first["shared.tres"])

    def test_edited_outputs_are_not_overwritten(self):
        src = self.save(hero_sprite(), "hero.tqsprite")
        godot.export(tq.load(src), src, self.root)
        sprite = tq.load(src)
        sprite.frames[1] = 300  # changes the .tres
        tres_path, png_path, tscn_path = (os.path.join(self.sheets, "hero" + e)
                                          for e in (".tres", ".png", ".tscn"))
        original = read(tres_path)
        self.assertRegex(original, r'\nmetadata/generator_hash = "[0-9a-f]{16}"\n')

        # What Godot changes on an otherwise untouched resave (uids added once the PNG is imported,
        # or dropped without the editor's UID cache) is not an edit.
        resaved = re.sub(r' uid="uid://[a-y0-8]+"', "", original, count=1).replace(
            '[ext_resource type="Texture2D" path=',
            '[ext_resource type="Texture2D" uid="uid://dqxcg11j28och" path=')
        self.assertNotEqual(resaved, original)
        write(tres_path, resaved)
        self.assertEqual(godot.owner_info(tres_path), (True, "res://sprites/hero.tqsprite", False))
        godot.export(sprite, src, self.root)

        # A real change to the .tres: that file is left as it is, and so is its sheet (the
        # SpriteFrames only fits its own sheet); the scene still plays an animation the kept .tres
        # has, so it is written.
        write(tres_path, read(tres_path).replace('"speed": 10.0', '"speed": 12.0'))
        edited_tres = read(tres_path)
        before = self.outputs()
        sprite = hero_sprite()
        sprite.frames[0] = 120
        result = godot.export(sprite, src, self.root)
        self.assertEqual(result.edited, [{"file": "res://sprites/export/hero.tres",
                                          "also": ["res://sprites/export/hero.png"]}])
        self.assertEqual(result.files, ["res://sprites/export/hero.tscn"])
        self.assertEqual(result.warnings, [])
        self.assertEqual(read(tres_path), edited_tres)
        self.assertEqual(self.outputs()["hero.png"], before["hero.png"])
        self.assertEqual(result.to_json()["edited"], result.edited)

        # Regenerate overwrites it, keeping its uid; the sheet follows.
        uid = godot.resource_uid(edited_tres)
        result = godot.export(sprite, src, self.root, regenerate=["res://sprites/export/hero.tres"])
        self.assertEqual(result.edited, [])
        self.assertEqual(result.files, ["res://sprites/export/hero.png", "res://sprites/export/hero.tres",
                                        "res://sprites/export/hero.tscn"])
        self.assertNotIn('"speed": 12.0', read(tres_path))
        self.assertEqual(godot.resource_uid(read(tres_path)), uid)
        self.assertEqual(godot.owner_info(tres_path)[2], False)
        with self.assertRaises(godot.ExportError) as cm:
            godot.export(sprite, src, self.root, regenerate=["res://sprites/export/other.tres"])
        self.assertIn("not a file this sprite exports", str(cm.exception))

        # A repainted sheet: kept with its .tres.
        text = png.read_text(read(png_path, "rb"))
        write(png_path, png.encode_rgba(1, 1, bytes(RED), text))  # repainted, text chunks kept
        repainted = read(png_path, "rb")
        result = godot.export(hero_sprite(), src, self.root)
        self.assertEqual(result.edited, [{"file": "res://sprites/export/hero.png",
                                          "also": ["res://sprites/export/hero.tres"]}])
        self.assertEqual(read(png_path, "rb"), repainted)
        result = godot.export(hero_sprite(), src, self.root, regenerate=["res://sprites/export/hero.png"])
        self.assertEqual(result.edited, [])
        self.assertEqual(godot.owner_info(png_path)[2], False)

        # An edited scene is kept (with a note); the rest is exported.
        scene = read(tscn_path) + '\n[node name="Hitbox" type="Area2D" parent="." unique_id=7]\n'
        write(tscn_path, scene)
        result = godot.export(hero_sprite(), src, self.root)
        self.assertEqual(result.files, ["res://sprites/export/hero.png", "res://sprites/export/hero.tres"])
        self.assertEqual(result.edited, [{"file": "res://sprites/export/hero.tscn", "also": []}])
        self.assertEqual(result.warnings, [])
        self.assertEqual(read(tscn_path), scene)
        self.assertTrue(os.path.isfile(png_path) and os.path.isfile(tres_path))

    def test_edited_spriteframes_without_the_animation_keeps_the_scene(self):
        src = self.save(room_sprite(), "room.tqsprite")
        godot.export(tq.load(src), src, self.root)
        tres_path = os.path.join(self.sheets, "woods", "woods-sky.tres")
        scene_path = os.path.join(self.sheets, "woods.tscn")
        write(tres_path, read(tres_path).replace('"speed": 4.0', '"speed": 5.0'))
        scene = read(scene_path)
        # A tag now: the scene would autoplay "drift", which the kept woods-sky.tres does not have.
        sprite = tq.load(src)
        sprite.tags = [tq.Tag("drift", 0, 2)]
        result = godot.export(sprite, src, self.root)
        self.assertEqual(result.edited, [{"file": "res://sprites/export/woods/woods-sky.tres",
                                          "also": ["res://sprites/export/woods/woods-sky.png",
                                                   "res://sprites/export/woods.tscn"]}])
        self.assertEqual(read(scene_path), scene)
        self.assertIn('"name": &"drift"', read(os.path.join(self.sheets, "woods", "woods-cloud-1.tres")))
        # Without the tag change the scene is consistent with the kept file, so it is written.
        result = godot.export(tq.load(src), src, self.root)
        self.assertEqual(result.edited, [{"file": "res://sprites/export/woods/woods-sky.tres",
                                          "also": ["res://sprites/export/woods/woods-sky.png"]}])
        self.assertIn("res://sprites/export/woods.tscn", result.files)

    def test_sheet_rows(self):
        # Wide frames wrap to a new row before 4096 pixels.
        sprite = tq.Sprite(1500, 2, frames=[100] * 3, layers=[
            tq.Layer("L", [0, 1, 2], [rect(k, 0, 1, 1, RED) for k in range(3)])])
        src = self.save(sprite, "wide.tqsprite")
        godot.export(tq.load(src), src, self.root)
        w, h, rgba = png.decode(read(os.path.join(self.sheets, "wide.png"), "rb"))
        self.assertEqual((w, h), (3000, 4))
        self.assertEqual(pixel(rgba, w, 2, 2), RED)  # third frame starts the second row
        tres = read(os.path.join(self.sheets, "wide.tres"))
        self.assertIn("region = Rect2(0, 2, 1500, 2)", tres)
        # Tall frames get wider rows instead, up to the size Godot imports.
        sprite = tq.Sprite(3, 5, frames=[100] * 7, layers=[
            tq.Layer("L", list(range(7)), [rect(0, k % 5, 1 + k // 5, 1, RED) for k in range(7)])])
        src = self.save(sprite, "tall.tqsprite")
        with mock.patch.object(godot, "SHEET_MAX", 8), mock.patch.object(godot, "GODOT_TEXTURE_MAX", 16):
            result = godot.export(tq.load(src), src, self.root)  # 2 columns would be 4 rows, 20 px tall
            self.assertEqual(result.warnings, [])
            self.assertEqual(png.decode(read(os.path.join(self.sheets, "tall.png"), "rb"))[:2], (9, 15))
            sprite.height = 17  # taller than the limit by itself: widest rows, then a warning
            result = godot.export(sprite, src, self.root)
            self.assertEqual(png.decode(read(os.path.join(self.sheets, "tall.png"), "rb"))[:2], (15, 34))
            self.assertIn("Godot cannot import", result.warnings[0])


# ---------------------------------------------------------------- real Godot

CHECK_GD = r'''extends SceneTree
# Loads the exported files and compares them with res://expect.json. Prints CHECK OK or CHECK FAIL.

var failures := []


func fail(msg):
	failures.append(str(msg))


func check_frames(r):
	var sf = load(r.path)
	if not (sf is SpriteFrames):
		fail("%s did not load as SpriteFrames" % r.path)
		return
	var by_uid = load(r.uid)
	if by_uid == null or by_uid.resource_path != r.path:
		fail("%s does not resolve to %s" % [r.uid, r.path])
	var png_id = ResourceUID.text_to_id(r.texture_uid) if r.texture_uid != "" else -1
	if r.texture_uid != "" and (not ResourceUID.has_id(png_id) or ResourceUID.get_id_path(png_id) != r.texture):
		fail("%s is not the uid of %s" % [r.texture_uid, r.texture])
	if sf.get_meta("generator", "") != "tumeric-sprite-editor":
		fail("%s: metadata/generator missing" % r.path)
	var names = []
	for n in sf.get_animation_names():
		names.append(n)
	var want = []
	for a in r.animations:
		want.append(a.name)
	want.sort()
	if names != want:
		fail("%s: animations %s, expected %s" % [r.path, names, want])
	for a in r.animations:
		var n = StringName(a.name)
		if not sf.has_animation(n):
			continue
		if not is_equal_approx(sf.get_animation_speed(n), a.speed):
			fail("%s %s: speed %s, expected %s" % [r.path, a.name, sf.get_animation_speed(n), a.speed])
		if sf.get_animation_loop(n) != a.loop:
			fail("%s %s: loop %s" % [r.path, a.name, sf.get_animation_loop(n)])
		if sf.get_frame_count(n) != a.frames.size():
			fail("%s %s: %d frames, expected %d" % [r.path, a.name, sf.get_frame_count(n), a.frames.size()])
			continue
		for i in a.frames.size():
			var f = a.frames[i]
			var tex = sf.get_frame_texture(n, i)
			if not (tex is AtlasTexture):
				fail("%s %s frame %d: not an AtlasTexture" % [r.path, a.name, i])
				continue
			var reg = Rect2(f.region[0], f.region[1], f.region[2], f.region[3])
			if tex.region != reg:
				fail("%s %s frame %d: region %s, expected %s" % [r.path, a.name, i, tex.region, reg])
			if tex.atlas == null or tex.atlas.resource_path != r.texture:
				fail("%s %s frame %d: atlas is not %s" % [r.path, a.name, i, r.texture])
			if absf(sf.get_frame_duration(n, i) - f.duration) > 0.00001:
				fail("%s %s frame %d: duration %s, expected %s" % [r.path, a.name, i, sf.get_frame_duration(n, i), f.duration])
	var tex = load(r.texture)
	if not (tex is Texture2D) or tex.get_size() != Vector2(r.texture_size[0], r.texture_size[1]):
		fail("%s did not load as a %s texture" % [r.texture, r.texture_size])
	var img = Image.load_from_file(ProjectSettings.globalize_path(r.texture))
	if img == null:
		fail("%s: image did not decode" % r.texture)
		return
	for p in r.pixels:  # JSON numbers arrive as floats
		var c = img.get_pixel(int(p[0]), int(p[1]))
		var got = [c.r8, c.g8, c.b8, c.a8]
		var color = []
		for v in p[2]:
			color.append(int(v))
		if got != color:
			fail("%s pixel %d,%d is %s, expected %s" % [r.texture, p[0], p[1], got, color])


func check_scene(s):
	var packed = load(s.path)
	if not (packed is PackedScene):
		fail("%s did not load as a scene" % s.path)
		return
	var root = packed.instantiate()
	if root == null:
		fail("%s did not instantiate" % s.path)
		return
	if root.name != s.root or not (root is Node2D) or root.get_meta("generator", "") != "tumeric-sprite-editor":
		fail("%s: root is %s %s" % [s.path, root.get_class(), root.name])
	var kids = root.get_children()
	if kids.size() != s.children.size():
		fail("%s: %d children, expected %d" % [s.path, kids.size(), s.children.size()])
	else:
		for i in kids.size():
			var k = kids[i]
			var c = s.children[i]
			if not (k is AnimatedSprite2D):
				fail("%s child %d is a %s" % [s.path, i, k.get_class()])
				continue
			var got = [str(k.name), k.sprite_frames.resource_path if k.sprite_frames else "", str(k.animation), k.autoplay, k.centered]
			var want = [c.name, c.frames, c.animation, c.animation, false]
			if got != want:
				fail("%s child %d: %s, expected %s" % [s.path, i, got, want])
	root.free()


func run():
	var f = FileAccess.open("res://expect.json", FileAccess.READ)
	var expect = JSON.parse_string(f.get_as_text())
	f.close()
	for r in expect.resources:
		check_frames(r)
	for s in expect.scenes:
		check_scene(s)
	DirAccess.make_dir_recursive_absolute("res://resaved")
	for p in expect.resave:
		var res = load(p)
		var err = ResourceSaver.save(res, "res://resaved/" + p.get_file())
		if err != OK:
			fail("resave %s failed: %s" % [p, err])


func _initialize():
	run()
	if failures.is_empty():
		print("CHECK OK")
		quit(0)
	else:
		for m in failures:
			print("CHECK FAIL: ", m)
		quit(1)
'''


EDIT_GD = r'''extends SceneTree
# Resaves the files given after "--" in place; with --edit it also changes them as a person would.


func _initialize():
	var args = OS.get_cmdline_user_args()
	for p in args:
		if p.begins_with("--"):
			continue
		var r = load(p)
		if args.has("--edit") and r is SpriteFrames:
			r.set_animation_speed(&"idle", 12.0)
		elif args.has("--edit") and r is PackedScene:
			var root = r.instantiate()
			var hit = Area2D.new()
			hit.name = "Hitbox"
			root.add_child(hit)
			hit.owner = root
			r = PackedScene.new()
			r.pack(root)
			root.free()
		var err = ResourceSaver.save(r, p)
		if err != OK:
			print("CHECK FAIL: saving %s: %s" % [p, err])
	quit()
'''


def _canonical(text):
    """Godot text without the header, ext_resource lines and ext ids (a resave changes those)."""
    lines = [l for l in text.splitlines()[1:] if not l.startswith("[ext_resource ")]
    return re.sub(r'ExtResource\("[^"]+"\)', 'ExtResource(_)', "\n".join(lines))


@unittest.skipUnless(GODOT, "no Godot binary: set $GODOT")
class GodotLoadTest(unittest.TestCase):
    """Exports into a throwaway Godot project and lets Godot import and load the result."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tq-godot-")
        self.root = make_project(os.path.join(self.tmp, "project"))
        self.sheets = os.path.join(self.root, "sprites", "export")
        xdg = os.path.join(self.tmp, "xdg")  # keep the user's Godot settings out of it
        self.env = dict(os.environ, XDG_CONFIG_HOME=xdg + "/config", XDG_DATA_HOME=xdg + "/data",
                        XDG_CACHE_HOME=xdg + "/cache")
        with open(os.path.join(self.root, "check.gd"), "w", encoding="utf-8") as f:
            f.write(CHECK_GD)
        with open(os.path.join(self.root, "edit.gd"), "w", encoding="utf-8") as f:
            f.write(EDIT_GD)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def godot(self, *args):
        proc = subprocess.run([GODOT, "--headless", "--path", self.root, *args], env=self.env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              timeout=300)
        out = re.sub(r"\x1b\[[0-9;]*m", "", proc.stdout.decode("utf-8", "replace"))
        problems = [l for l in out.splitlines() if re.search(r"ERROR|WARNING|CHECK FAIL|Parse Error", l)]
        self.assertEqual(problems, [], f"godot {' '.join(args)} printed problems:\n{out}")
        self.assertEqual(proc.returncode, 0, out)
        return out

    def export_all(self):
        for name in ("hero.tqsprite", "room.tqsprite"):
            path = os.path.join(self.root, "sprites", name)
            result = godot.export(tq.load(path), path, self.root)
            self.assertEqual(result.warnings, [])

    def snapshot(self):
        return tree(self.sheets, (".png", ".tres", ".tscn"))

    def expectations(self):
        def res(name):
            return "res://sprites/export/" + name

        def tres_uid(name):
            return godot.resource_uid(read(os.path.join(self.sheets, name)))

        def frames(name, png_name, size, anims, pixels):
            return {"path": res(name), "uid": tres_uid(name), "texture": res(png_name), "texture_size": size,
                    "texture_uid": godot.import_uid(os.path.join(self.sheets, png_name)) or "",
                    "animations": anims, "pixels": pixels}

        cells = {0: [0, 0, 6, 5], 1: [6, 0, 6, 5], 2: [12, 0, 6, 5]}
        hero = [{"name": n, "speed": s, "loop": l, "frames": [{"duration": d, "region": cells[c]} for d, c in fr]}
                for n, s, l, fr in HERO_ANIMS]

        def default(regions):
            return [{"name": "default", "speed": 4.0, "loop": True,
                     "frames": [{"duration": 1.0, "region": r} for r in regions]}]

        resources = [
            frames("hero.tres", "hero.png", [18, 5], hero,
                   [[1, 0, list(RED)], [0, 0, list(CLEAR)], [0, 4, list(DARK)], [8, 0, list(GREEN)],
                    [15, 1, list(BLUE)], [15, 0, list(CLEAR)]]),
            frames("hero@gold.tres", "hero@gold.png", [18, 5], hero,  # the color variant: RED is YELLOW
                   [[1, 0, list(YELLOW)], [0, 4, list(DARK)], [8, 0, list(GREEN)], [15, 1, list(BLUE)]]),
            frames("woods/woods-sky.tres", "woods/woods-sky.png", [8, 4], default([[0, 0, 8, 4]] * 3),
                   [[0, 0, list(SKY)], [7, 3, list(SKY)]]),
            frames("woods/woods-cloud-1.tres", "woods/woods-cloud-1.png", [24, 4],
                   default([[0, 0, 8, 4], [8, 0, 8, 4], [16, 0, 8, 4]]),
                   [[0, 0, list(WHITE)], [3, 0, list(CLEAR)], [8, 0, list(CLEAR)], [9, 0, list(WHITE)],
                    [20, 0, list(WHITE)]]),
            frames("woods/woods-big-tree.tres", "woods/woods-big-tree.png", [16, 4],
                   default([[0, 0, 8, 4], [8, 0, 8, 4], [0, 0, 8, 4]]),
                   [[5, 1, list(TRUNK)], [13, 1, list(CLEAR)]]),
        ]
        scenes = [
            {"path": res("hero.tscn"), "root": "hero",
             "children": [{"name": "AnimatedSprite2D", "frames": res("hero.tres"), "animation": "idle"}]},
            {"path": res("hero@gold.tscn"), "root": "hero_gold",
             "children": [{"name": "AnimatedSprite2D", "frames": res("hero@gold.tres"), "animation": "idle"}]},
            {"path": res("woods.tscn"), "root": "woods", "children": [
                {"name": "Sky", "frames": res("woods/woods-sky.tres"), "animation": "default"},
                {"name": "Cloud 1", "frames": res("woods/woods-cloud-1.tres"), "animation": "default"},
                {"name": "Big Tree", "frames": res("woods/woods-big-tree.tres"), "animation": "default"}]},
        ]
        resave = [res(n) for n in ("hero.tres", "woods/woods-cloud-1.tres", "hero.tscn", "woods.tscn", "hero@gold.tscn")]
        return {"resources": resources, "scenes": scenes, "resave": resave}

    def test_export_loads_in_godot(self):
        hero = hero_sprite()
        hero.variants = [{"name": "gold", "map": {0: 1}}]  # <name>@<variant> files and a node name without @
        # Special values on two drawings: metadata of the SpriteFrames (step 4 compares it).
        hero.layers[1].drawings[0].specials = ((0, 0, "sparks", None), (1, 0, "door", 'the "old" \\ mill\nö'))
        hero.layers[1].drawings[2].specials = ((3, 1, "speed", 0.5), (4, 1, "speed", 1e30), (5, 4, "speed", -3))
        write(os.path.join(self.root, "tumeric-256.gpl"), PALETTE_GPL)
        tq.save(hero, os.path.join(self.root, "sprites", "hero.tqsprite"))
        tq.save(room_sprite(), os.path.join(self.root, "sprites", "room.tqsprite"))

        # 1. Fresh export (no .import files yet: ext_resources have paths only), Godot imports it.
        self.export_all()
        first = self.snapshot()
        self.assertIn(b'metadata/specials = {\n"back": {\n1: [{\n"key": "speed",\n"value": 0.5,\n"x": 3,\n"y": 1\n}, ',
                      first["hero.tres"])
        self.assertNotIn(b"specials", first["woods/woods-sky.tres"])
        self.assertNotIn(' uid="uid://', first["hero.tres"].decode().split("\n")[2])
        self.godot("--import")
        self.assertEqual(self.snapshot(), first, "Godot rewrote exported files on import")
        for n in ("hero.png", "hero@gold.png", "woods/woods-sky.png", "woods/woods-cloud-1.png", "woods/woods-big-tree.png"):
            self.assertIsNotNone(godot.import_uid(os.path.join(self.sheets, n)), n)

        # 2. Re-export: the PNG uids from the .import files go in, resource uids stay.
        self.export_all()
        second = self.snapshot()
        for n, data in second.items():
            if n.endswith((".tres", ".tscn")):
                self.assertEqual(godot.resource_uid(data.decode()), godot.resource_uid(first[n].decode()), n)
        self.assertIn(' uid="uid://', second["hero.tres"].decode().split("\n")[2])
        self.assertEqual({n for n in second if second[n] != first[n]},
                         {"hero.tres", "hero@gold.tres", "woods/woods-sky.tres", "woods/woods-cloud-1.tres",
                          "woods/woods-big-tree.tres"})
        self.godot("--import")

        # 3. Godot loads everything with the expected content, without errors or UID warnings.
        with open(os.path.join(self.root, "expect.json"), "w", encoding="utf-8") as f:
            json.dump(self.expectations(), f, indent=1)
        out = self.godot("--script", "res://check.gd")
        self.assertIn("CHECK OK", out)

        # 4. Godot's own resave of our files matches ours (same text style).
        for n in ("hero.tres", "woods/woods-cloud-1.tres", "hero.tscn", "woods.tscn", "hero@gold.tscn"):
            ours = read(os.path.join(self.sheets, n))
            theirs = read(os.path.join(self.root, "resaved", os.path.basename(n)))
            self.assertEqual(_canonical(theirs), _canonical(ours), n)

        # 5. Exporting the unchanged sprites again is byte-identical, and Godot is still happy.
        self.export_all()
        self.assertEqual(self.snapshot(), second)
        self.godot("--import")
        self.godot("--script", "res://check.gd")

        # 6. Godot resaving our files in place (here without the editor's UID cache, which drops
        # uids) does not count as an edit. (The editor's own save was checked by hand: byte-identical.)
        files = ["res://sprites/export/" + n
                 for n in ("hero.tres", "hero.tscn", "woods/woods-sky.tres", "woods.tscn")]
        self.godot("--script", "res://edit.gd", "--", *files)
        self.assertNotEqual(self.snapshot(), second)
        self.export_all()
        self.godot("--import")  # learns the uids the export gave the files whose uid Godot dropped

        # 7. Edited in Godot: the .tres (with its sheet) and the scene are left as they are, the
        # rest is exported; regenerating the .tres overwrites it with the same uid.
        self.godot("--script", "res://edit.gd", "--", "--edit", files[0], files[1])
        hero = os.path.join(self.root, "sprites", "hero.tqsprite")
        edited = read(os.path.join(self.sheets, "hero.tres"))
        result = godot.export(tq.load(hero), hero, self.root)
        self.assertEqual(result.edited, [{"file": "res://sprites/export/hero.tres",
                                          "also": ["res://sprites/export/hero.png"]},
                                         {"file": "res://sprites/export/hero.tscn", "also": []}])
        self.assertEqual(read(os.path.join(self.sheets, "hero.tres")), edited)
        self.assertIn('name="Hitbox"', read(os.path.join(self.sheets, "hero.tscn")))
        result = godot.export(tq.load(hero), hero, self.root, regenerate=["res://sprites/export/hero.tres"])
        self.assertEqual([e["file"] for e in result.edited], ["res://sprites/export/hero.tscn"])
        regenerated = read(os.path.join(self.sheets, "hero.tres"))
        self.assertNotEqual(regenerated, edited)
        # The uid stays; a resave without the editor's UID cache (as here) dropped it, and then
        # the file gets a new one.
        self.assertEqual(godot.resource_uid(regenerated), godot.resource_uid(edited) or godot.resource_uid(regenerated))
        self.assertIsNotNone(godot.resource_uid(regenerated))
        self.godot("--import")


# ---------------------------------------------------------------- rooms in a real project

RUN_ROOM_GD = r"""extends Node
# Runs the scene given as `-- room=res://...` for a few frames (with the project's autoloads) and
# prints its root's children (draw order), the texture in the root's property `light=...` and every
# AnimatedSprite2D as JSON lines "ROOM ...".


func _ready() -> void:
	var path := ""
	var light_property := ""
	for a in OS.get_cmdline_user_args():
		if a.begins_with("room="):
			path = a.substr(5)
		if a.begins_with("light="):
			light_property = a.substr(6)
	var ps = load(path)
	if not (ps is PackedScene):
		print("CHECK FAIL could not load ", path)
		get_tree().quit(2)
		return
	var room: Node = ps.instantiate()
	add_child(room)
	for i in 3:
		await get_tree().process_frame
	var names := []
	for c in room.get_children():
		names.append(str(c.name))
	print("ROOM ORDER ", JSON.stringify(names))
	var light: Variant = room.get(light_property) if light_property != "" else null
	if light is Texture2D:
		print("ROOM LIGHT ", JSON.stringify([light.resource_path, light.get_width(), light.get_height()]))
	for n in room.find_children("*", "AnimatedSprite2D", true, false):
		var s := n as AnimatedSprite2D
		var sf: SpriteFrames = s.sprite_frames
		# The rect the sprite draws, relative to its node (as AnimatedSprite2D computes it).
		var size := Vector2.ZERO
		if sf != null and sf.has_animation(s.animation):
			size = sf.get_frame_texture(s.animation, s.frame).get_size()
		var r := Rect2(s.offset - (size / 2.0 if s.centered else Vector2.ZERO), size)
		print("ROOM SPRITE ", JSON.stringify({
			"node": str(room.get_path_to(s)), "frames": sf.resource_path if sf else "",
			"animation": str(s.animation), "has": sf != null and sf.has_animation(s.animation),
			"playing": s.is_playing(), "rect": [r.position.x, r.position.y, r.size.x, r.size.y],
		}))
	get_tree().quit(0)
"""

RESAVE_GD = r"""extends Node
# Resaves the scene given as `-- room=res://...` the way the editor saves it (edit state, pack).


func _ready() -> void:
	var path := ""
	for a in OS.get_cmdline_user_args():
		if a.begins_with("room="):
			path = a.substr(5)
	var root := (load(path) as PackedScene).instantiate(PackedScene.GEN_EDIT_STATE_MAIN_INHERITED)
	var out := PackedScene.new()
	var err := out.pack(root)
	if err == OK:
		err = ResourceSaver.save(out, path)
	root.free()
	if err != OK:
		print("CHECK FAIL resave ", path, ": ", err)
	get_tree().quit(0 if err == OK else 1)
"""

CHECK_DIR = "tumeric_sprite_check"  # the folder the copy gets for the scripts above
RUN_TSCN = """[gd_scene format=3]

[ext_resource type="Script" path="res://%s/{name}.gd" id="1_run"]

[node name="Run" type="Node"]
script = ExtResource("1_run")
""" % CHECK_DIR
CHECK_NAME = "tumeric-sprite-check"  # the room sprite the test adds: a name no project has
BIG_FILE = 16 << 20


def project_copy(src, dest):
    """A throwaway copy of a real project as Godot sees it: without hidden folders, the folders
    Godot ignores (.gdignore) and the ones the project's settings keep the editor out of, without
    files over 16 MiB (builds, a Godot binary), the sprite sources and the editor plugins (one of
    them may be what imports the project's .aseprite files)."""
    settings = project.load(src)
    skip = set(settings.skip_dirs) | set(settings.tool)

    def ignore(folder, names):
        here = os.path.relpath(folder, settings.root).replace(os.sep, "/")
        out = []
        for n in names:
            path, rel = os.path.join(folder, n), (n if here == "." else f"{here}/{n}").casefold()
            if os.path.isdir(path):
                if n.startswith(".") or rel in skip or os.path.exists(os.path.join(path, ".gdignore")):
                    out.append(n)
            elif re.search(r"\.(tqsprite|aseprite|ase)(\.import)?$", n) or os.path.getsize(path) > BIG_FILE:
                out.append(n)
        return out

    shutil.copytree(settings.root, dest, ignore=ignore)
    text = read(os.path.join(dest, "project.godot"))
    write(os.path.join(dest, "project.godot"), re.sub(r"\[editor_plugins\]\n\nenabled=[^\n]*\n", "", text))
    # An image Godot imported that is not there (one a plugin makes from another file): a stand-in.
    for folder, _, names in os.walk(dest):
        for n in names:
            image = os.path.join(folder, n[:-len(".import")])
            if n.endswith(".png.import") and not os.path.exists(image):
                write(image, png.encode_rgba(160, 112, bytes(160 * 112 * 4)))
    os.makedirs(os.path.join(dest, CHECK_DIR))
    for name, script in (("run_room", RUN_ROOM_GD), ("resave", RESAVE_GD)):
        write(os.path.join(dest, CHECK_DIR, name + ".gd"), script)
        write(os.path.join(dest, CHECK_DIR, name + ".tscn"), RUN_TSCN.format(name=name))
    return dest


def meadow_sprite(folder):
    """A 48x27 room: two layers behind the characters, two in front, a Light layer, one animation."""
    return tq.Sprite(48, 27, frames=[200, 200], layers=[
        tq.Layer("Sky", [0, 0], [rect(0, 0, 48, 27, SKY)]),
        tq.Layer("Hills", [0, 1], [rect(0, 18, 48, 9, GREEN), rect(0, 17, 48, 10, GREEN)]),
        tq.Layer("Sketch", [0, 0], [rect(0, 0, 4, 4, YELLOW)], export=False, front=True),
        tq.Layer("Trunk", [0, 0], [rect(30, 5, 4, 22, TRUNK)], front=True),
        tq.Layer("Bush", [0, 0], [rect(2, 20, 8, 7, DARK)], front=True),
        tq.Layer("Light", [0, 0], [rect(20, 10, 6, 6, YELLOW)], reference=True, light=True),
    ], tags=[tq.Tag("sway", 0, 1)],
        export={"mode": "layers", "name": CHECK_NAME, "dir": folder, "scene": True})


def npc_sprite(folder):
    """A 6x10 character in sprite mode with a scene (origin at the feet)."""
    return tq.Sprite(6, 10, frames=[100, 100], layers=[
        tq.Layer("Body", [0, 1], [rect(1, 0, 4, 10, RED), rect(1, 1, 4, 9, RED)])],
        tags=[tq.Tag("idle", 0, 1)], export={"mode": "sprite", "name": CHECK_NAME + "-npc", "dir": folder, "scene": True})


@unittest.skipUnless(GODOT, "no Godot binary: set $GODOT")
@unittest.skipUnless(REAL_PROJECT and project.load(REAL_PROJECT).rooms,
                     "no real project with rooms to check: $TUMERIC_SPRITE_TEST_PROJECT")
class RealProjectRoomTest(unittest.TestCase):
    """A room sprite added to the plainest and the busiest room of a copy of a real project, and
    run there in Godot. Everything it needs to know about the project comes from its settings."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tq-godot-room-")
        self.root = project_copy(REAL_PROJECT, os.path.join(self.tmp, "project"))
        self.settings = project.load(self.root)
        xdg = os.path.join(self.tmp, "xdg")
        self.env = dict(os.environ, XDG_CONFIG_HOME=xdg + "/config", XDG_DATA_HOME=xdg + "/data",
                        XDG_CACHE_HOME=xdg + "/cache")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def godot(self, *args):
        proc = subprocess.run([GODOT, "--headless", "--path", self.root, *args], env=self.env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              timeout=300)
        out = re.sub(r"\x1b\[[0-9;]*m", "", proc.stdout.decode("utf-8", "replace"))
        problems = [l for l in out.splitlines() if re.search(r"ERROR|WARNING|CHECK FAIL|Parse Error", l)]
        self.assertEqual(problems, [], f"godot {' '.join(args)} printed problems:\n{out}")
        self.assertEqual(proc.returncode, 0, out)
        return out

    def run_room(self, res):
        out = self.godot("--quit-after", "600", "--scene", f"res://{CHECK_DIR}/run_room.tscn", "--", "room=" + res,
                         "light=" + (self.settings.rooms["light_property"] or ""))
        order = [json.loads(l[len("ROOM ORDER "):]) for l in out.splitlines() if l.startswith("ROOM ORDER ")]
        sprites = [json.loads(l[len("ROOM SPRITE "):]) for l in out.splitlines() if l.startswith("ROOM SPRITE ")]
        self.assertEqual(len(order), 1, out)
        self.light = [json.loads(l[len("ROOM LIGHT "):]) for l in out.splitlines() if l.startswith("ROOM LIGHT ")]
        return order[0], {s["node"]: s for s in sprites}

    def export(self, sprite, name):
        path = os.path.join(self.root, *self.settings.sprites_dir.split("/"), name)
        self.assertFalse(os.path.exists(path), path)
        tq.save(sprite, path)
        result = godot.export(tq.load(path), path, self.root)
        self.assertEqual((result.warnings, result.edited, result.stale), ([], [], []))
        return path

    def test_rooms_and_feet_in_godot(self):
        from spritelib import scenes
        folder = self.settings.export_dir
        meadow = self.export(meadow_sprite(folder), CHECK_NAME + ".tqsprite")
        npc = self.export(npc_sprite(folder), CHECK_NAME + "-npc.tqsprite")
        dir_res, front = f"res://{folder}", CHECK_NAME + "-front"
        self.assertTrue(os.path.isfile(os.path.join(self.root, *folder.split("/"), front + ".tscn")))
        light_property = self.settings.rooms["light_property"]
        light_res = f"{dir_res}/{CHECK_NAME}/light.png"
        player = scenes.base_info(self.root)[1]
        self.assertTrue(player, "the base scene has a player node")

        # The plainest and the busiest of the project's rooms, by the size of their scenes.
        rooms = sorted((r["path"] for r in scenes.rooms(self.root)),
                       key=lambda rel: (os.path.getsize(os.path.join(self.root, *rel.split("/"))), rel))
        self.assertTrue(rooms, "the project has room scenes")
        rooms = list(dict.fromkeys([rooms[0], rooms[-1]]))
        outputs = scenes.Outputs(tq.load(meadow), meadow, self.root)
        expected = {}  # room -> (the order of its root's children, whether it got the light mask)
        for rel in rooms:
            path = os.path.join(self.root, *rel.split("/"))
            before = read(path)
            lit = bool(light_property) and not scenes.room_status(self.root, rel, outputs)[light_res]
            result = scenes.add_to_room(self.root, path, outputs)
            order = result["order"]
            self.assertEqual((order[0], order[order.index(player) + 1]), (CHECK_NAME, front), rel)
            self.assertEqual([a["node"] for a in result["added"] if "index" in a], [CHECK_NAME, front])
            self.assertEqual([a["property"] for a in result["added"] if "property" in a], [light_property] * lit)
            expected[rel] = (order, lit)
            after = read(path)
            # Additive: only inserted lines (two scenes and the light mask: a resource line each, two
            # node sections, one property), and load_steps, where a scene has it, counts the resources.
            steps = re.search(r"load_steps=(\d+)", before)
            if steps:
                before = before.replace(steps.group(0), f"load_steps={int(steps.group(1)) + 2 + lit}", 1)
            ops = difflib.SequenceMatcher(None, before.splitlines(), after.splitlines()).get_opcodes()
            self.assertEqual({op for op, *_ in ops}, {"equal", "insert"}, after)
            added = [l for op, _, _, a, b in ops if op == "insert" for l in after.splitlines()[a:b] if l]
            self.assertEqual(len(added), 4 + 2 * lit, added)
            with self.assertRaises(scenes.SceneError):
                scenes.add_to_room(self.root, path, outputs)
            self.assertEqual(read(path), after)

        self.godot("--import")
        layers = {"Sky": "sky", "Hills": "hills", "Trunk": "trunk", "Bush": "bush"}  # node -> its file's layer
        for rel, (order, lit) in expected.items():
            got, sprites = self.run_room("res://" + rel)
            self.assertEqual(got, order, rel)
            for node, unit in layers.items():
                s = sprites[f"{front if node in ('Trunk', 'Bush') else CHECK_NAME}/{node}"]
                self.assertEqual((s["frames"], s["animation"], s["has"], s["playing"]),
                                 (f"{dir_res}/{CHECK_NAME}/{CHECK_NAME}-{unit}.tres", "sway", True, True), (rel, node))
                self.assertEqual(s["rect"], [0, 0, 48, 27])  # rooms keep the top-left origin
            if lit:
                self.assertEqual(self.light, [[light_res, 48, 27]], rel)
            # Saved again by Godot (as its editor saves it), the order stays.
            self.godot("--quit-after", "600", "--scene", f"res://{CHECK_DIR}/resave.tscn", "--", "room=res://" + rel)
            text = read(os.path.join(self.root, *rel.split("/")))
            self.assertRegex(text, r'\[node name="%s" parent="\." index="0" unique_id=\d+ instance=ExtResource' % CHECK_NAME)
            self.assertEqual(self.run_room("res://" + rel)[0], order, rel)

        # Sprite mode: the bottom centre of the picture is at the node's position (the feet).
        got, sprites = self.run_room(f"{dir_res}/{CHECK_NAME}-npc.tscn")
        self.assertEqual(got, ["AnimatedSprite2D"])
        s = sprites["AnimatedSprite2D"]
        self.assertEqual((s["frames"], s["animation"], s["has"]), (f"{dir_res}/{CHECK_NAME}-npc.tres", "idle", True))
        x, y, w, h = s["rect"]
        self.assertEqual((x + w / 2, y + h, w, h), (0, 0, 6, 10))
        self.assertTrue(os.path.isfile(npc))


if __name__ == "__main__":
    unittest.main()
