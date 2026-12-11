"""Tests for spritelib/scenes.py: reading Godot scenes, where a sprite's files are used, deleting
stale outputs safely and adding a room sprite to a room scene (text level; tests/test_godot.py
runs the result in Godot, in a real project).

    python3 -m unittest discover -s tests -t .
"""
import difflib
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
EDITOR_DIR = os.path.dirname(HERE)
if EDITOR_DIR not in sys.path:
    sys.path.insert(0, EDITOR_DIR)

from spritelib import godot, png, project, scenes, tqsprite as tq  # noqa: E402

RED = (200, 40, 40, 255)
SKY = (120, 170, 230, 255)
TRUNK = (90, 60, 30, 255)

BASE = """[gd_scene format=3 uid="uid://basescene1"]

[ext_resource type="Script" uid="uid://playerscript1" path="res://scripts/player.gd" id="2_060qd"]

[node name="Root" type="Node2D" unique_id=1391488503]

[node name="Player" type="CharacterBody2D" parent="." unique_id=1725944142]
position = Vector2(17, 234)

[node name="HUD" type="Control" parent="." unique_id=1137309439]

[node name="RichTextLabel" type="RichTextLabel" parent="HUD" unique_id=2097148559]
text = "Guide: hello
[b]not a section[/b]
x = y
"
fit_content = true
"""

ROOM = """[gd_scene format=3 uid="uid://gladescene1"]

[ext_resource type="PackedScene" uid="uid://basescene1" path="res://levels/base-room.tscn" id="1_lrb03"]

[node name="Root" unique_id=1391488503 instance=ExtResource("1_lrb03")]

[node name="Environment" type="StaticBody2D" parent="." index="0" unique_id=1131856763]

[node name="Tree" type="StaticBody2D" parent="Environment" index="0" unique_id=1602300440 groups=["navigation_polygon_source_geometry_group"]]

[node name="Exit" type="Area2D" parent="." index="3" unique_id=1987694844]

[connection signal="body_entered" from="Exit" to="." method="_on_exit"]

[editable path="Environment"]
"""


def rect(x, y, w, h, color):
    return tq.Drawing(x, y, w, h, bytes(color) * (w * h))


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(text.encode("utf-8") if isinstance(text, str) else text)


def read(path):
    with open(path, encoding="utf-8", newline="") as f:
        return f.read()


def hero():
    return tq.Sprite(4, 4, frames=[100, 100], layers=[
        tq.Layer("Body", [0, 1], [rect(0, 0, 2, 2, RED), rect(1, 1, 2, 2, RED)])],
        tags=[tq.Tag("idle", 0, 0), tq.Tag("walk", 0, 1)],
        export={"mode": "sprite", "name": "hero", "dir": "sprites/export", "scene": False})


def room(front=True):
    return tq.Sprite(8, 4, frames=[100], layers=[
        tq.Layer("Sky", [0], [rect(0, 0, 8, 4, SKY)]),
        tq.Layer("Trunk", [0], [rect(5, 0, 2, 4, TRUNK)], front=front)],
        export={"mode": "layers", "name": "woods", "dir": "sprites/export", "scene": True})


# What a room is in the test project (tumeric-sprite.json): names of its own, so nothing built in passes.
ROOMS = {"base_scene": "res://levels/base-room.tscn", "player_node": "Player", "light_property": "light_mask"}


class ProjectCase(unittest.TestCase):
    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp(prefix="tq-scenes-"))
        write(self.path("project.godot"), 'config_version=5\n')
        write(self.path("levels/base-room.tscn"), BASE)
        self.settings(rooms=ROOMS)

    def settings(self, **settings):
        """Write the project's tumeric-sprite.json."""
        write(self.path(project.CONFIG), json.dumps(settings))
        self.assertEqual(project.load(self.root).warnings, [])

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def path(self, rel):
        return os.path.join(self.root, *rel.split("/"))

    def export(self, sprite, rel):
        path = self.path(rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tq.save(sprite, path)
        return path, godot.export(tq.load(path), path, self.root)

    def outputs(self, path):
        return scenes.Outputs(tq.load(path), path, self.root)

    def uid(self, rel):
        return godot.resource_uid(read(self.path(rel)))


class ParseTest(unittest.TestCase):
    def test_sections_props_and_attributes(self):
        res = scenes.Resource(BASE)
        self.assertEqual([s.kind for s in res.sections], ["gd_scene", "ext_resource", "node", "node", "node", "node"])
        self.assertEqual(res.uid(), "uid://basescene1")
        label = res.nodes[-1]
        self.assertEqual(scenes.Resource.node_path(label), "HUD/RichTextLabel")
        self.assertEqual(sorted(label.props), ["fit_content", "text"])  # "[b]" and "x = y" are inside the text
        self.assertTrue(label.props["text"].endswith('x = y\n"'))
        self.assertEqual(label.end, len(BASE))
        for s in res.sections:
            self.assertEqual(BASE[s.start], "[")

        res = scenes.Resource(ROOM)
        root, env, tree, exit_ = res.nodes
        self.assertEqual(res.instance_of(root)["path"], "res://levels/base-room.tscn")
        self.assertEqual(tree.attrs["groups"], '["navigation_polygon_source_geometry_group"]')
        self.assertEqual(tree.attrs["unique_id"], "1602300440")
        self.assertEqual(scenes.Resource.node_path(tree), "Environment/Tree")
        self.assertEqual([s.kind for s in res.sections][-2:], ["connection", "editable"])


class UsageTest(ProjectCase):
    def test_usage_and_problems(self):
        src, _ = self.export(hero(), "sprites/hero.tqsprite")
        tres_uid = self.uid("sprites/export/hero.tres")
        write(self.path("scenes/inn.tscn"), f"""[gd_scene format=3 uid="uid://binn"]

[ext_resource type="SpriteFrames" uid="{tres_uid}" path="res://sprites/old/moved.tres" id="1_a"]

[node name="Inn" type="Node2D"]

[node name="Keeper" type="AnimatedSprite2D" parent="."]
sprite_frames = ExtResource("1_a")
animation = &"idle"
autoplay = "idle"

[node name="Unrelated" type="Sprite2D" parent="."]
""")
        write(self.path("sprites/hand.tres"), """[gd_resource type="SpriteFrames" format=3]

[ext_resource type="Texture2D" path="res://sprites/export/hero.png" id="1_p"]

[sub_resource type="AtlasTexture" id="AtlasTexture_1"]
atlas = ExtResource("1_p")
region = Rect2(0, 0, 4, 4)

[resource]
animations = []
""")
        write(self.path("addons/x/skip.tscn"), '[gd_scene format=3]\n\n[ext_resource type="SpriteFrames" '
              'path="res://sprites/export/hero.tres" id="1"]\n\n[node name="X" type="Node2D"]\n')
        outputs = self.outputs(src)
        uses = scenes.usage(outputs)
        self.assertEqual(uses, [
            {"scene": "res://scenes/inn.tscn", "node": "Keeper", "file": "res://sprites/export/hero.tres",
             "animation": "idle", "autoplay": "idle", "how": "property", "property": "sprite_frames"},
            {"scene": "res://sprites/hand.tres", "node": None, "file": "res://sprites/export/hero.png",
             "animation": None, "autoplay": None, "how": "resource"},
        ])
        self.assertEqual(scenes.problems(outputs, uses), [])

        # The animation is renamed: the scene asks for one the new export does not have.
        sprite = tq.load(src)
        sprite.tags[0].name = "stand"
        tq.save(sprite, src)
        godot.export(sprite, src, self.root)
        outputs = self.outputs(src)
        probs = scenes.problems(outputs, scenes.usage(outputs))
        self.assertEqual([(p["kind"], p["node"], p["name"]) for p in probs], [("animation", "Keeper", "idle")])
        self.assertIn("scenes/inn.tscn › Keeper plays the animation “idle”, which hero.tres no longer has "
                      "(it has: stand, walk)", probs[0]["text"])

        # The export is renamed: the scene still uses the old file, which is stale now.
        sprite.export["name"] = "hero2"
        tq.save(sprite, src)
        result = godot.export(sprite, src, self.root)
        self.assertEqual(sorted(result.stale), ["res://sprites/export/hero.png", "res://sprites/export/hero.tres"])
        outputs = self.outputs(src)
        probs = scenes.problems(outputs, scenes.usage(outputs))
        self.assertEqual([(p["kind"], p["scene"], p["file"]) for p in probs], [
            ("stale", "res://scenes/inn.tscn", "res://sprites/export/hero.tres"),
            ("stale", "res://sprites/hand.tres", "res://sprites/export/hero.png")])
        self.assertIn("no longer exports", probs[0]["text"])

    def test_instances_and_overrides(self):
        src, _ = self.export(room(), "sprites/woods.tqsprite")
        write(self.path("scenes/glade.tscn"), """[gd_scene format=3]

[ext_resource type="PackedScene" path="res://sprites/export/woods.tscn" id="1_w"]

[node name="Glade" type="Node2D"]

[node name="woods" parent="." instance=ExtResource("1_w")]

[node name="Sky" parent="woods" index="0"]
autoplay = "drift"

[editable path="woods"]
""")
        outputs = self.outputs(src)
        uses = scenes.usage(outputs)
        self.assertEqual([(u["node"], u["how"], u["autoplay"]) for u in uses],
                         [("woods", "instance", None), ("woods/Sky", "override", "drift")])
        probs = scenes.problems(outputs, uses)
        self.assertEqual([(p["kind"], p["node"]) for p in probs], [("animation", "woods/Sky")])


class DeleteStaleTest(ProjectCase):
    def test_deletes_only_own_unused_stale_files(self):
        src, _ = self.export(room(), "sprites/woods.tqsprite")
        export = self.path("sprites/export")
        write(os.path.join(export, "woods", "woods-trunk.png.import"),
              '[remap]\n\nimporter="texture"\nuid="uid://bxyz"\n')
        sprite = tq.load(src)
        sprite.layers[1].name = "Oak"  # woods-trunk.* become stale, woods-oak.* are written
        sprite.export["scene"] = False  # and so do woods.tscn, woods-front.tscn
        tq.save(sprite, src)
        result = godot.export(sprite, src, self.root)
        self.assertEqual(sorted(result.stale), [
            "res://sprites/export/woods-front.tscn", "res://sprites/export/woods.tscn",
            "res://sprites/export/woods/woods-trunk.png", "res://sprites/export/woods/woods-trunk.tres"])
        # A room still instances woods.tscn (by uid; the path is out of date), and a script preloads
        # woods-trunk.tres, whose sheet is woods-trunk.png.
        uid = self.uid("sprites/export/woods.tscn")
        write(self.path("scenes/glade.tscn"), f'[gd_scene format=3]\n\n[ext_resource type="PackedScene" uid="{uid}" '
              'path="res://old/woods.tscn" id="1_w"]\n\n[node name="Glade" type="Node2D"]\n\n'
              '[node name="woods" parent="." instance=ExtResource("1_w")]\n')
        write(self.path("scripts/npc.gd"),
              'extends Node\nconst F = preload("res://sprites/export/woods/woods-trunk.tres")\n')
        out = scenes.delete_stale(self.outputs(src))
        self.assertEqual(out["deleted"], ["res://sprites/export/woods-front.tscn"])
        self.assertEqual(out["kept"], [
            {"file": "res://sprites/export/woods.tscn", "reason": "still used", "used_by": ["res://scenes/glade.tscn"]},
            {"file": "res://sprites/export/woods/woods-trunk.png", "reason": "still used",
             "used_by": ["res://sprites/export/woods/woods-trunk.tres"]},
            {"file": "res://sprites/export/woods/woods-trunk.tres", "reason": "still used",
             "used_by": ["res://scripts/npc.gd"]}])
        os.unlink(self.path("scripts/npc.gd"))
        out = scenes.delete_stale(self.outputs(src))
        self.assertEqual(sorted(out["deleted"]), ["res://sprites/export/woods/woods-trunk.png",
                                                 "res://sprites/export/woods/woods-trunk.tres"])
        self.assertTrue(os.path.isfile(os.path.join(export, "woods.tscn")))
        self.assertEqual(sorted(os.listdir(os.path.join(export, "woods"))),  # the sheet's .import went too
                         ["woods-oak.png", "woods-oak.tres", "woods-sky.png", "woods-sky.tres"])
        # Under another export name the room's folder holds only old files: emptied, it goes too.
        os.unlink(self.path("scenes/glade.tscn"))
        sprite.export["name"] = "glade"
        tq.save(sprite, src)
        godot.export(sprite, src, self.root)
        self.assertEqual(len(scenes.delete_stale(self.outputs(src))["deleted"]), 5)
        self.assertEqual(os.listdir(export), ["glade"])

    def test_refusals(self):
        src, _ = self.export(hero(), "sprites/hero.tqsprite")
        other, _ = self.export(room(), "sprites/woods.tqsprite")
        sprite = tq.load(src)
        sprite.export["name"] = "hero2"
        tq.save(sprite, src)
        godot.export(sprite, src, self.root)
        tres = self.path("sprites/export/hero.tres")
        write(tres, read(tres).replace('"speed": 10.0', '"speed": 12.0'))  # edited in Godot
        write(self.path("sprites/export/foreign.png"), png.encode_rgba(1, 1, bytes(4)))
        outputs = self.outputs(src)
        files = ["res://sprites/export/hero.tres", "res://sprites/export/hero.png", "res://sprites/export/hero2.png",
                 "res://sprites/export/foreign.png", "res://sprites/export/woods/woods-sky.png",
                 "res://sprites/../project.godot", "res://sprites/export/missing.png", "res://.godot/x.png"]
        out = scenes.delete_stale(outputs, files)
        self.assertEqual(out["deleted"], [])
        self.assertEqual([(k["file"], k["reason"]) for k in out["kept"]], [
            ("res://sprites/export/hero.tres", "edited in Godot after the export wrote it"),
            ("res://sprites/export/hero.png", "still used"),  # by the edited hero.tres, which stays
            ("res://sprites/export/hero2.png", "the export still writes it"),
            ("res://sprites/export/foreign.png", "not exported from this sprite"),
            ("res://sprites/export/woods/woods-sky.png", "not exported from this sprite"),
            ("res://sprites/../project.godot", "not found"),
            ("res://sprites/export/missing.png", "not found"),
            ("res://.godot/x.png", "not found")])
        self.assertEqual(out["kept"][1]["used_by"], ["res://sprites/export/hero.tres"])
        os.unlink(tres)  # without it, the sheet is unused
        self.assertEqual(scenes.delete_stale(self.outputs(src), files[:2])["deleted"], ["res://sprites/export/hero.png"])
        for rel in ("project.godot", "sprites/export/foreign.png", "sprites/export/woods/woods-sky.png"):
            self.assertTrue(os.path.isfile(self.path(rel)), rel)
        self.assertTrue(os.path.isfile(other))


class AddToRoomTest(ProjectCase):
    def setUp(self):
        super().setUp()
        self.src, _ = self.export(room(), "sprites/woods.tqsprite")
        write(self.path("scenes/glade.tscn"), ROOM)

    def test_adds_behind_and_after_the_player(self):
        out = scenes.add_to_room(self.root, self.path("scenes/glade.tscn"), self.outputs(self.src))
        self.assertEqual(out["order"], ["woods", "Environment", "Player", "woods-front", "HUD",
                                        "Exit"])
        text = read(self.path("scenes/glade.tscn"))
        self.assertTrue(text.startswith(ROOM.split("\n\n[node")[0].rstrip() + "\n"))
        uid, front_uid = self.uid("sprites/export/woods.tscn"), self.uid("sprites/export/woods-front.tscn")
        self.assertRegex(text, r'\[ext_resource type="PackedScene" uid="%s" path="res://sprites/export/woods.tscn" '
                               r'id="2_[a-z0-9]{5}"\]\n\[ext_resource type="PackedScene" uid="%s" '
                               r'path="res://sprites/export/woods-front.tscn" id="3_[a-z0-9]{5}"\]\n\n\[node name="Root"'
                         % (uid, front_uid))
        self.assertRegex(text, r'\[node name="Exit" type="Area2D" parent="." index="3" unique_id=1987694844\]\n\n'
                               r'\[node name="woods" parent="." index="0" unique_id=\d+ instance=ExtResource\("2_\w+"\)\]\n\n'
                               r'\[node name="woods-front" parent="." index="3" unique_id=\d+ '
                               r'instance=ExtResource\("3_\w+"\)\]\n\n\[connection signal')
        self.assertTrue(text.endswith('[editable path="Environment"]\n'))
        res = scenes.Resource(text)
        ids = [n.attrs["unique_id"] for n in res.nodes if "unique_id" in n.attrs]
        self.assertEqual(len(ids), len(set(ids)))
        with self.assertRaises(scenes.SceneError) as cm:
            scenes.add_to_room(self.root, self.path("scenes/glade.tscn"), self.outputs(self.src))
        self.assertIn("already has woods.tscn and woods-front.tscn", str(cm.exception))

    def test_only_what_is_missing_and_name_clashes(self):
        sprite = tq.load(self.src)
        sprite.layers[1].front = False
        tq.save(sprite, self.src)
        godot.export(sprite, self.src, self.root)  # no front scene yet
        crlf = ROOM.replace("Exit", "woods").replace("\n", "\r\n")
        write(self.path("scenes/glade.tscn"), crlf)
        out = scenes.add_to_room(self.root, self.path("scenes/glade.tscn"), self.outputs(self.src))
        self.assertEqual(out["added"], [{"file": "res://sprites/export/woods.tscn", "node": "woods2", "index": 0}])
        text = read(self.path("scenes/glade.tscn"))
        self.assertNotIn("\n", text.replace("\r\n", ""))  # line ends kept
        # Front layers later: only the front scene is added.
        sprite.layers[1].front = True
        tq.save(sprite, self.src)
        godot.export(sprite, self.src, self.root)
        out = scenes.add_to_room(self.root, self.path("scenes/glade.tscn"), self.outputs(self.src))
        self.assertEqual(out["already"], ["res://sprites/export/woods.tscn"])
        self.assertEqual([a["node"] for a in out["added"]], ["woods-front"])
        self.assertEqual(out["order"], ["woods2", "Environment", "Player", "woods-front", "HUD",
                                        "woods"])

    def test_light_mask_becomes_the_roots_light_property(self):
        sprite = tq.load(self.src)
        sprite.layers.append(tq.Layer("Light", [0], [rect(0, 0, 2, 2, SKY)], reference=True, light=True))
        tq.save(sprite, self.src)
        godot.export(sprite, self.src, self.root)
        write(self.path("scenes/glade.tscn"), ROOM.replace("\n\n[node name=\"Environment\"",
                                                           '\nscene_name = "glade"\n\n[node name="Environment"'))
        before = read(self.path("scenes/glade.tscn"))
        out = scenes.add_to_room(self.root, self.path("scenes/glade.tscn"), self.outputs(self.src))
        self.assertEqual(out["added"][-1], {"file": "res://sprites/export/woods/light.png", "node": "Root",
                                            "property": "light_mask"})
        text = read(self.path("scenes/glade.tscn"))
        self.assertRegex(text, r'\[ext_resource type="Texture2D" path="res://sprites/export/woods/light.png" '
                               r'id="(4_\w+)"\]\n\n\[node name="Root"[^\n]*\]\nscene_name = "glade"\n'
                               r'light_mask = ExtResource\("\1"\)\n\n\[node name="Environment"')
        ops = difflib.SequenceMatcher(None, before.splitlines(), text.splitlines()).get_opcodes()
        self.assertEqual({op for op, *_ in ops}, {"equal", "insert"})
        # A root that has the light property (this value, or any) keeps it.
        self.assertEqual(scenes.room_status(self.root, "scenes/glade.tscn", self.outputs(self.src))
                         ["res://sprites/export/woods/light.png"], True)
        with self.assertRaises(scenes.SceneError) as cm:
            scenes.add_to_room(self.root, self.path("scenes/glade.tscn"), self.outputs(self.src))
        self.assertIn("already has woods.tscn and woods-front.tscn and light.png", str(cm.exception))

    def test_rooms_and_refusals(self):
        outputs = self.outputs(self.src)
        write(self.path("scenes/plain.tscn"), '[gd_scene format=3]\n\n[node name="Plain" type="Node2D"]\n')
        write(self.path("levels/by-uid.tscn"), '[gd_scene format=3]\n\n[ext_resource type="PackedScene" '
              'uid="uid://basescene1" path="res://moved.tscn" id="1"]\n\n[node name="R" instance=ExtResource("1")]\n')
        self.assertEqual([r["path"] for r in scenes.rooms(self.root)], ["levels/by-uid.tscn", "scenes/glade.tscn"])
        self.assertEqual(scenes.room_status(self.root, "scenes/glade.tscn", outputs),
                         {"res://sprites/export/woods.tscn": False, "res://sprites/export/woods-front.tscn": False})
        with self.assertRaises(scenes.SceneError) as cm:
            scenes.add_to_room(self.root, self.path("scenes/plain.tscn"), outputs)
        self.assertIn("not a room scene", str(cm.exception))
        os.unlink(self.path("sprites/export/woods-front.tscn"))
        with self.assertRaises(scenes.SceneError) as cm:
            scenes.add_to_room(self.root, self.path("scenes/glade.tscn"), outputs)
        self.assertIn("does not exist yet", str(cm.exception))
        self.assertEqual(read(self.path("scenes/glade.tscn")), ROOM)
        sprite = tq.load(self.src)
        sprite.export["scene"] = False
        with self.assertRaises(scenes.SceneError) as cm:
            scenes.add_to_room(self.root, self.path("scenes/glade.tscn"), scenes.Outputs(sprite, self.src, self.root))
        self.assertIn("writes no scene", str(cm.exception))

    def test_the_settings_say_what_a_room_is(self):
        sprite = tq.load(self.src)
        sprite.layers.append(tq.Layer("Light", [0], [rect(0, 0, 2, 2, SKY)], reference=True, light=True))
        tq.save(sprite, self.src)
        godot.export(sprite, self.src, self.root)
        glade = self.path("scenes/glade.tscn")
        # No rooms in the settings (the default): the project has none, and nothing is added.
        self.settings()
        self.assertEqual(scenes.rooms(self.root), [])
        with self.assertRaises(scenes.SceneError) as cm:
            scenes.add_to_room(self.root, glade, self.outputs(self.src))
        self.assertEqual((str(cm.exception), read(glade)), ("rooms are not set up in tumeric-sprite.json", ROOM))
        # Only the base scene named: the player is its first CharacterBody2D, and without a light
        # property the light mask is not the room's business.
        self.settings(rooms={"base_scene": ROOMS["base_scene"]})
        self.assertEqual([r["path"] for r in scenes.rooms(self.root)], ["scenes/glade.tscn"])
        self.assertIsNone(scenes.room_light(self.root, self.outputs(self.src)))
        out = scenes.add_to_room(self.root, glade, self.outputs(self.src))
        self.assertEqual(out["order"], ["woods", "Environment", "Player", "woods-front", "HUD", "Exit"])
        self.assertEqual([a["file"].rsplit("/", 1)[-1] for a in out["added"]], ["woods.tscn", "woods-front.tscn"])
        self.assertNotIn("light", read(glade))
        # Another base scene: the same file is no room any more.
        self.settings(rooms={"base_scene": "res://levels/other.tscn"})
        self.assertEqual(scenes.rooms(self.root), [])


if __name__ == "__main__":
    unittest.main()
