"""Tests for spritelib/project.py: which folder is the project, its settings (tumeric-sprite.json),
the folders the editor skips, the bundled palette and where unsaved work goes; and the command line
in projects with and without settings. The server's side of it is in test_server.py.
"""
import io
import json
import os
import tempfile
import unittest
from unittest import mock

import sprite_tool
from spritelib import gpl, project, tqsprite
from tests import fixtures

RED = bytes([192, 48, 38, 255])  # Scarlet, color 57 of the bundled palette


def touch(*parts, text=""):
    path = os.path.join(*parts)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return path


class TempCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="tq-project-")
        self.addCleanup(tmp.cleanup)
        self.tmp = os.path.realpath(tmp.name)
        env = mock.patch.dict(os.environ)  # the tests set and drop variables
        env.start()
        self.addCleanup(env.stop)
        for name in (project.ENV_PROJECT, project.ENV_RECOVERY, "XDG_STATE_HOME"):
            os.environ.pop(name, None)

    def path(self, *parts):
        return os.path.join(self.tmp, *parts)

    def settings(self, root, **settings):
        touch(root, project.CONFIG, text=json.dumps(settings))
        return project.load(root)


class RootTest(TempCase):
    def test_the_server_finds_its_project(self):
        game, deep = self.path("game"), self.path("game", "art", "sprites")
        tool, empty, other = self.path("tools", "editor"), self.path("empty"), self.path("other")
        for folder in (deep, tool, empty, other):
            os.makedirs(folder)
        with mock.patch.object(project, "TOOL_DIR", tool):
            # Nothing says where: the folder it was started in.
            self.assertEqual(project.server_root(cwd=empty), empty)
            # The editor lives in a project (a submodule, say): that one, wherever it was started.
            touch(self.path("tools"), "project.godot")
            self.assertEqual(project.server_root(cwd=empty), self.path("tools"))
            # Started in a project, or anywhere below its root: that one. Either file marks a root.
            touch(game, project.CONFIG, text="{}")
            self.assertEqual(project.server_root(cwd=deep), game)
            touch(deep, "project.godot")
            self.assertEqual(project.server_root(cwd=deep), deep)
            # $TUMERIC_SPRITE_PROJECT goes before all of that, and --project before the variable.
            os.environ[project.ENV_PROJECT] = other
            self.assertEqual(project.server_root(cwd=deep), other)
            self.assertEqual(project.server_root(empty, cwd=deep), empty)

    def test_the_command_line_finds_each_files_project(self):
        game = self.path("game")
        sprite = touch(game, "sprites", "rooms", "yard.tqsprite")
        self.assertIsNone(project.file_root(sprite))
        touch(game, project.CONFIG, text="{}")  # no project.godot: the settings file marks the root too
        self.assertEqual(project.file_root(sprite), game)
        touch(game, "sprites", "project.godot")
        self.assertEqual(project.file_root(sprite), self.path("game", "sprites"))
        os.environ[project.ENV_PROJECT] = self.path("other")
        self.assertEqual(project.file_root(sprite), self.path("other"))
        self.assertEqual(project.file_root(sprite, game), game)

    def test_a_plain_folder_is_the_project_of_the_files_in_it(self):
        """No marker anywhere above the file: the current folder when the file is in it, as the
        server takes the folder it is started in."""
        sprite = touch(self.tmp, "art", "dot.tqsprite")
        self.assertEqual(project.file_root(sprite, cwd=self.tmp), self.tmp)
        self.assertEqual(project.file_root(sprite, cwd=self.path("art")), self.path("art"))
        self.assertIsNone(project.file_root(sprite, cwd=touch(self.tmp, "other", "x")[:-2]))
        self.assertIsNone(project.file_root(sprite, cwd=os.sep))  # every file is under that one
        with mock.patch.object(project, "TOOL_DIR", self.tmp):  # never the editor's own folder
            self.assertIsNone(project.file_root(sprite, cwd=self.path("art")))

    def test_a_folder_that_cannot_be_the_project(self):
        tool = self.path("editor")
        os.makedirs(os.path.join(tool, "web"))
        project.check_root(self.tmp)
        for missing in (self.path("nope"), touch(self.tmp, "a-file")):
            with self.assertRaisesRegex(project.ProjectError, "there is no such folder"):
                project.check_root(missing)
        # The editor's own folder, started in it with no project around: sprites and game files
        # would land in the editor.
        with mock.patch.object(project, "TOOL_DIR", tool):
            for cwd in (tool, os.path.join(tool, "web")):
                root = project.server_root(cwd=cwd)
                self.assertEqual(root, cwd)
                with self.assertRaisesRegex(project.ProjectError, "editor's own folder.*--project DIR"):
                    project.check_root(root)
            project.check_root(self.tmp)  # a project that holds the editor is one


class SettingsTest(TempCase):
    def test_defaults(self):
        settings = project.load(self.tmp)
        self.assertEqual((settings.config, settings.warnings), (None, []))
        self.assertEqual((settings.palette, settings.ramps, settings.sprites_dir, settings.export_dir),
                         ("tumeric-256.gpl", {"size": 5, "count": 50}, "sprites", "sprites/export"))
        self.assertEqual((settings.skip_dirs, settings.open_skip_png, settings.recovery_dir, settings.untitled),
                         ([], (), None, {"w": 32, "h": 32}))
        self.assertEqual((settings.default_preset, [p["id"] for p in settings.presets], settings.rooms, settings.moods),
                         ("sprite", ["sprite", "character", "icon", "background"], None, None))
        self.assertEqual(settings.skip, {".git", ".godot", "addons"})
        # A file that sets nothing is the same.
        self.assertEqual(self.settings(self.tmp).to_json(), dict(settings.to_json(), config="tumeric-sprite.json"))

    def test_a_settings_file_that_cannot_be_read_is_an_error(self):
        """Never the defaults instead: they would drop the project's skip_dirs, rooms and moods."""
        path = self.path(project.CONFIG)
        for text, why in (('{"skip_dirs": ["old"], "sprites_', "line 1 column"), ("[]", "must be a JSON object"),
                          ("", "the file is empty"), ("{}".encode("utf-16"), "codec can't decode")):
            with open(path, "wb") as f:
                f.write(text if isinstance(text, bytes) else text.encode("utf-8"))
            with self.assertRaises(project.ProjectError) as cm:
                project.load(self.tmp)
            self.assertIn(f"cannot read the project's settings, {path}: ", str(cm.exception))
            self.assertIn(why, str(cm.exception))
        # A UTF-8 byte order mark, which some editors write, is fine.
        with open(path, "w", encoding="utf-8-sig") as f:
            json.dump({"skip_dirs": ["old"]}, f)
        settings = project.load(self.tmp)
        self.assertEqual((settings.skip_dirs, settings.warnings), (["old"], []))

    def test_one_set_of_settings_while_pinned(self):
        first = self.settings(self.tmp, sprites_dir="a")
        with project.pinned(first):
            self.assertIs(self.settings(self.tmp, sprites_dir="b"), first)  # the file changed meanwhile
            self.assertEqual(project.load(self.path("other")).sprites_dir, "sprites")  # another project is read
        self.assertEqual(project.load(self.tmp).sprites_dir, "b")

    def test_a_project_with_everything_set(self):
        """The fixture project's settings (a game with rooms and moods) are taken as they are."""
        given = fixtures.SETTINGS
        settings = self.settings(self.tmp, **given)
        self.assertEqual(settings.warnings, [])
        out = settings.to_json()
        for key in ("palette", "ramps", "sprites_dir", "export_dir", "untitled", "default_preset", "presets", "rooms",
                    "moods"):
            self.assertEqual(out[key], given[key], key)
        self.assertEqual(list(out["presets"][0]), ["id", "title", "w", "h", "text", "export", "layer", "hint"])
        self.assertEqual(out["skip_dirs"], [".git", ".godot", "addons"] + given["skip_dirs"])
        self.assertEqual(settings.open_skip_png, tuple(given["open_skip_png"]))
        self.assertEqual(sorted(out), sorted([
            "name", "root", "godot", "config", "palette", "ramps", "sprites_dir", "export_dir", "skip_dirs", "untitled",
            "default_preset", "presets", "rooms", "moods", "strips", "specials", "godot_files", "warnings"]))
        self.assertEqual(out["warnings"], [])
        # A palette of the project's own has no ramps unless the file gives them.
        self.assertIsNone(self.settings(self.tmp, palette="art/mine.gpl").ramps)
        self.assertEqual(self.settings(self.tmp, palette="art/mine.gpl", ramps={"size": 4, "count": 8}).ramps,
                         {"size": 4, "count": 8})
        self.assertIsNone(self.settings(self.tmp, ramps=None).ramps)

    def test_what_does_not_fit_is_a_warning_and_the_default(self):
        settings = self.settings(
            self.tmp, pallete="x.gpl", palette="mine.png", ramps=[5, 50], sprites_dir="../art", export_dir=7,
            skip_dirs=["Build", "", 3], open_skip_png="gui/", recovery_dir=False, untitled={"w": 0, "h": 16},
            default_preset="nope",
            presets=[{"id": "tile", "title": "Tile", "w": 16, "h": 16, "export": {"mode": "sprite"}, "colour": "red"},
                     {"id": "Bad Id", "title": "x", "w": 16, "h": 16}, {"id": "huge", "title": "Huge", "w": 99999, "h": 1},
                     {"id": "tile", "title": "Again", "w": 8, "h": 8}, "sprite"],
            rooms={"base_scene": "res://levels/base.tscn", "player_node": 5, "light_property": "light mask",
                   "storyboard": "../plans/board.json", "doors": True,
                   "overlay": {"exit": {}, "npc": {"property": "npc id"}, "pickup": {"property": "item", "x": 1},
                               "entrance": "From ", "enemy": {}}},
            moods={"fade_ms": 100})
        self.assertEqual((settings.palette, settings.ramps, settings.sprites_dir, settings.export_dir),
                         ("tumeric-256.gpl", {"size": 5, "count": 50}, "sprites", "sprites/export"))
        self.assertEqual((settings.skip_dirs, settings.open_skip_png, settings.recovery_dir, settings.untitled),
                         (["build"], (), None, {"w": 32, "h": 32}))
        self.assertEqual((settings.default_preset, settings.presets), ("tile", [
            {"id": "tile", "title": "Tile", "w": 16, "h": 16, "text": "", "export": {"mode": "sprite"}}]))
        self.assertEqual(settings.rooms, {
            "base_scene": "res://levels/base.tscn", "player_node": None, "before_node": None, "light_property": None,
            "storyboard": None, "new_room_hint": None,
            "overlay": {"exit": None, "npc": None, "pickup": {"property": "item"}, "entrance": None}})
        self.assertIsNone(settings.moods)
        said = "\n".join(settings.warnings)
        self.assertTrue(all(w.startswith("tumeric-sprite.json: ") for w in settings.warnings), said)
        for part in ("unknown key 'pallete' ignored", "'palette' must be a .gpl file in the project, got \"mine.png\"",
                     "'ramps' must be", "'sprites_dir' must be a folder in the project, got \"../art\"", "'export_dir'",
                     "'skip_dirs' must be a list of folder names; \"\" is left out", "; 3 is left out",
                     "'open_skip_png' must be a list", "'recovery_dir'", "'untitled'", "'default_preset' must be the id "
                     "of a preset (tile)", "unknown key 'presets[0].colour' ignored", "presets[1]: 'id'",
                     "presets[2]: 'w' and 'h'", "two presets with the id 'tile'", "presets[4] must be an object",
                     "'rooms.player_node'", "'rooms.light_property'", "'rooms.storyboard'", "unknown key 'rooms.doors'",
                     "'rooms.overlay.exit' needs 'property' or 'script'", "'rooms.overlay.npc.property'",
                     "unknown key 'rooms.overlay.pickup.x'", "'rooms.overlay.entrance' must be an object",
                     "unknown key 'rooms.overlay.enemy'", "'moods.dir' must be"):
            self.assertIn(part, said)
        self.assertEqual(len(settings.warnings), 26, said)
        self.assertEqual(settings.to_json()["warnings"], settings.warnings)  # the page shows them
        # Rooms need their base scene; without one they stay off.
        self.assertIsNone(self.settings(self.tmp, rooms={"player_node": "Hero"}).rooms)
        self.assertIsNone(self.settings(self.tmp, rooms={"base_scene": "levels/base.tscn"}).rooms)

    def test_paths_in_the_settings_follow_the_rules_of_every_path(self):
        """Project-relative, and nowhere the editor does not go: an absolute path is not quietly
        reread as a relative one, and a hidden or skipped folder or a link out of the project is
        not read or written because the settings name it."""
        outside = self.path("outside")
        game = self.path("game")
        for folder in (outside, game):
            os.makedirs(folder)
        os.symlink(outside, os.path.join(game, "link"))
        base = "res://levels/base.tscn"
        settings = self.settings(game, palette="/art/own.gpl", sprites_dir="/art", export_dir="/art/game",
                                 moods={"dir": "/art/moods"},
                                 rooms={"base_scene": base, "storyboard": "/plans/board.json"})
        self.assertEqual((settings.palette, settings.sprites_dir, settings.export_dir, settings.moods),
                         ("tumeric-256.gpl", "sprites", "sprites/export", None))
        self.assertEqual((settings.rooms["base_scene"], settings.rooms["storyboard"], len(settings.warnings)),
                         (base, None, 5))
        self.assertIn("'sprites_dir' must be a folder in the project, got \"/art\"", "\n".join(settings.warnings))
        # Unsaved work: a folder in the project that the editor may write.
        for bad in ("../x", ".git/hooks", outside, "~/x", "old/unsaved", "link/unsaved", ".recovery"):
            settings = self.settings(game, skip_dirs=["old"], recovery_dir=bad)
            self.assertEqual((settings.recovery_dir, len(settings.warnings)), (None, 1), bad)
            self.assertIn("'recovery_dir'", settings.warnings[0])
            self.assertFalse(settings.recovery_path().startswith(game + os.sep), bad)
        self.assertEqual(self.settings(game, recovery_dir="tmp/unsaved/").recovery_path(),
                         os.path.join(game, "tmp", "unsaved"))
        # The base scene and the storyboard. A project's own skip_dirs do not hide its storyboard.
        for bad in ("res://.hidden/base.tscn", "res://old/base.tscn", "res://addons/base.tscn", "res://link/base.tscn"):
            settings = self.settings(game, skip_dirs=["old"], rooms={"base_scene": bad})
            self.assertEqual((settings.rooms, len(settings.warnings)), (None, 1), bad)
            self.assertIn("'rooms.base_scene'", settings.warnings[0])
        for name, kept in ((".plans/board.json", False), ("addons/board.json", False), ("link/board.json", False),
                           ("old/board.json", True), ("plans/board.json", True)):
            settings = self.settings(game, skip_dirs=["old"], rooms={"base_scene": base, "storyboard": name})
            self.assertEqual((settings.rooms["storyboard"], len(settings.warnings)),
                             (name if kept else None, 0 if kept else 1), name)

    def test_the_editors_own_folder_is_skipped_whatever_it_is_called(self):
        game = self.path("game")
        for rel in ("sprites/a.tqsprite", "Tools/Pixel Editor/tests/b.tqsprite", "tools/c.tqsprite", "addons/d.tqsprite",
                    "old/e.tqsprite", "web/f.tqsprite", "sprites/.cache/g.tqsprite"):
            touch(game, *rel.split("/"))

        def listed(settings):
            return [os.path.relpath(p, game).replace(os.sep, "/")
                    for p in tqsprite.project_files(game, (".tqsprite",), settings.skip)]

        with mock.patch.object(project, "TOOL_DIR", self.path("game", "Tools", "Pixel Editor")):
            settings = self.settings(game, skip_dirs=["Old"])
            self.assertEqual(settings.to_json()["skip_dirs"], [".git", ".godot", "addons", "tools/pixel editor", "old"])
            self.assertEqual(listed(settings), ["sprites/a.tqsprite", "tools/c.tqsprite", "web/f.tqsprite"])
            for rel, problem in (("Tools/Pixel Editor/x.png", True), ("TOOLS/pixel editor", True), ("OLD/x", True),
                                 ("Tools/x.png", False), ("Tools/Pixel Editor 2/x.png", False), ("sprites/old/x", False)):
                self.assertEqual(bool(tqsprite.path_problem(rel, settings.skip)), problem, rel)
        # Elsewhere (as here, in the tests): nothing of it is in the project.
        self.assertEqual(project.load(game).to_json()["skip_dirs"], [".git", ".godot", "addons", "old"])

    def test_unsaved_work_is_kept_outside_the_editor(self):
        home = self.path("home")
        with mock.patch.object(os.path, "expanduser", lambda p: p.replace("~", home, 1)):
            settings = project.load(self.tmp)
            self.assertEqual(settings.recovery_path(), os.path.join(home, ".local", "state", "tumeric-sprite", "recovery"))
            os.environ["XDG_STATE_HOME"] = self.path("state")
            self.assertEqual(settings.recovery_path(), self.path("state", "tumeric-sprite", "recovery"))
            os.environ[project.ENV_RECOVERY] = self.path("rec")
            self.assertEqual(settings.recovery_path(), self.path("rec"))
            # The project's own choice goes first: a folder in it.
            self.assertEqual(self.settings(self.tmp, recovery_dir="tmp/unsaved").recovery_path(),
                             self.path("tmp", "unsaved"))

    def test_the_bundled_palette_stands_in_for_the_default_one(self):
        own = touch(self.tmp, "tumeric-256.gpl", text="GIMP Palette\n1 2 3 Ink\n")
        self.assertEqual(project.palette_path(own, "tumeric-256.gpl"), own)
        missing = self.path("art", "tumeric-256.gpl")
        self.assertEqual(project.palette_path(missing, "tumeric-256.gpl"), project.BUNDLED_PALETTE)
        self.assertEqual(project.palette_path(None), project.BUNDLED_PALETTE)
        # Another palette is the project's to keep: a missing one stays missing, for the caller's error.
        self.assertEqual(project.palette_path(self.path("mine.gpl"), "mine.gpl"), self.path("mine.gpl"))
        self.assertIsNone(project.palette_path(None, "mine.gpl"))
        bundled = gpl.load_gpl(project.BUNDLED_PALETTE)
        self.assertEqual((len(bundled.colors), bundled.colors[57], bundled.names[57], bundled.names[250]),
                         (256, (192, 48, 38), "Scarlet", "True White"))


class CommandLineTest(TempCase):
    def run_tool(self, *args):
        """(exit status, stdout, stderr) of sprite_tool.main(args)."""
        sprite_tool._warned.clear()
        with mock.patch("sys.stdout", new=io.StringIO()) as out, mock.patch("sys.stderr", new=io.StringIO()) as err:
            status = sprite_tool.main(list(args))
        return status, out.getvalue(), err.getvalue()

    def test_a_project_with_only_a_settings_file(self):
        """No project.godot and no palette: tumeric-sprite.json marks the root and the bundled palette
        is the project's. What the settings get wrong goes to stderr, once."""
        game = self.path("game")
        touch(game, project.CONFIG, text=json.dumps({"export_dir": "art/game", "skip_dirs": ["old"], "colour": "red"}))
        sprite = tqsprite.Sprite(2, 1, layers=[tqsprite.Layer("A", [0], [tqsprite.Drawing(0, 0, 2, 1, RED * 2)])],
                                 variants=[{"name": "blue", "map": {57: 167}}], export={"dir": "art/game", "name": "dot"})
        first, second = self.path("game", "sprites", "dot.tqsprite"), self.path("game", "sprites", "dot2.tqsprite")
        os.makedirs(os.path.dirname(first))
        tqsprite.save(sprite, first)
        sprite.export.update(dir="old/out", name="dot2")
        tqsprite.save(sprite, second)
        status, out, err = self.run_tool("check", first, second)
        self.assertEqual((status, err), (1, "warning: tumeric-sprite.json: unknown key 'colour' ignored\n"))
        self.assertIn("dot.tqsprite: ok", out)
        self.assertIn("export folder old/out points into a folder the editor does not touch", out)
        status, out, err = self.run_tool("export", first)
        self.assertEqual(status, 0, err)
        self.assertEqual(sorted(os.listdir(self.path("game", "art", "game"))),
                         ["dot.png", "dot.tres", "dot@blue.png", "dot@blue.tres"])
        # An .aseprite file gets the project's folder for new sprites.
        ase = self.path("game", "sprites", "hero.aseprite")
        with open(ase, "wb") as f:
            f.write(fixtures.aseprite_files()["main-character.aseprite"])
        self.assertEqual(self.run_tool("import", ase)[0], 0)
        self.assertEqual(tqsprite.load(ase[:-len("aseprite")] + "tqsprite").export["dir"], "art/game")

    def test_files_outside_any_project(self):
        loose = self.path("loose", "hero.aseprite")
        os.makedirs(os.path.dirname(loose))
        with open(loose, "wb") as f:
            f.write(fixtures.aseprite_files()["main-character.aseprite"])
        status, out, err = self.run_tool("info", loose)  # the bundled palette will do to read it
        self.assertEqual((status, err), (0, ""))
        self.assertIn("canvas      70 x 70, palette tumeric-256.gpl", out)
        self.assertEqual(self.run_tool("import", loose)[0], 0)
        sprite = loose[:-len("aseprite")] + "tqsprite"
        status, _, err = self.run_tool("export", sprite)
        self.assertEqual((status, err), (1, f"error: {sprite}: no project.godot or tumeric-sprite.json above it "
                                            "(pass --project)\n"))
        # --project, before the command or after it, and $TUMERIC_SPRITE_PROJECT name the project.
        folder = self.path("loose")
        for args in (["--project", folder, "export", sprite], ["export", "--project", folder, sprite]):
            self.assertEqual(self.run_tool(*args)[0], 0, args)
        os.makedirs(self.path("elsewhere"))
        os.environ[project.ENV_PROJECT] = self.path("elsewhere")
        status, _, err = self.run_tool("export", sprite)
        self.assertEqual(status, 1)
        self.assertIn("is not inside the Godot project", err)
        self.assertEqual(sorted(os.listdir(self.path("loose", "sprites", "export"))), ["hero.png", "hero.tres"])
        # In the folder itself no --project is needed: the current folder is the project, as for the server.
        del os.environ[project.ENV_PROJECT]
        with mock.patch("os.getcwd", return_value=folder):
            self.assertEqual(self.run_tool("check", sprite), (0, f"{sprite}: ok\n", ""))

    def test_a_project_that_cannot_be_used_is_an_error(self):
        """A project folder that is not there, the editor's own folder, settings that cannot be read:
        the message and exit status 1, whatever the command, and nothing written."""
        game = self.path("game")
        sprite = self.path("game", "sprites", "dot.tqsprite")
        os.makedirs(os.path.dirname(sprite))
        dot = tqsprite.Layer("A", [0], [tqsprite.Drawing(0, 0, 1, 1, RED)])
        tqsprite.save(tqsprite.Sprite(1, 1, layers=[dot]), sprite)
        touch(game, "project.godot")
        for named in (self.path("nope"), sprite):
            for args in (["--project", named, "check", sprite], ["--project", named, "info", sprite]):
                self.assertEqual(self.run_tool(*args), (1, "", f"error: cannot open the project {named}: there is no "
                                                               "such folder\n"), args)
        os.environ[project.ENV_PROJECT] = self.path("nope")
        self.assertEqual(self.run_tool("check", sprite)[0], 1)
        del os.environ[project.ENV_PROJECT]
        with mock.patch.object(project, "TOOL_DIR", game):
            status, out, err = self.run_tool("export", sprite)
            self.assertEqual((status, out), (1, ""))
            self.assertIn("editor's own folder", err)
        touch(game, project.CONFIG, text='{"skip_dirs": ["sprites"], ')
        for command in ("check", "export"):
            status, out, err = self.run_tool(command, sprite)
            self.assertEqual((status, out), (1, ""), command)
            self.assertIn(f"error: cannot read the project's settings, {self.path('game', project.CONFIG)}: ", err)
        self.assertEqual(os.listdir(os.path.dirname(sprite)), ["dot.tqsprite"])


if __name__ == "__main__":
    unittest.main()
