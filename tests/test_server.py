"""Tests for server.py: every API endpoint against a minimal project in a temp folder, one with
settings of its own (ServerTest) and one with none at all (PlainProjectTest).

    python3 -m unittest discover -s tests -t .
"""
import base64
import hashlib
import html.parser
import http.client
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
import zlib
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
EDITOR_DIR = os.path.dirname(HERE)
if EDITOR_DIR not in sys.path:
    sys.path.insert(0, EDITOR_DIR)

import server  # noqa: E402
from spritelib import godot, gpl, images, png, project, scenes, tqsprite as tq  # noqa: E402
from tests import fixtures  # noqa: E402

ASEPRITE = fixtures.aseprite_files()["main-character.aseprite"]  # 70x70, four frames
RED = bytes([200, 40, 40, 255])
PAL = gpl.load_gpl(project.BUNDLED_PALETTE)
# The test project's tumeric-sprite.json. Its names are its own, so that nothing built in passes.
ROOMS = {
    "base_scene": "res://levels/base-room.tscn", "player_node": "Player", "before_node": "HUD",
    "light_property": "light_mask", "storyboard": "storyboard/data/storyboard.json",
    "new_room_hint": "make one in Godot",
    "overlay": {"exit": {"property": "leads_to", "script": "door.gd"}, "npc": {"property": "npc"},
                "entrance": {"name_prefix": "Arrive from "}},
}
SETTINGS = {
    "skip_dirs": ["storyboard", "Build", "export"],
    "open_skip_png": ["sprites/export/", "sprites/sheets/", "gui/"],
    "rooms": ROOMS,
    "moods": {"dir": "art/moods"},
}
TOOL = "Pixel-Tool"  # where the editor itself is taken to be in the test project


def px(color, alpha=255):
    return bytes(color) + bytes([alpha])


def write_png(path, width, height, rgba, text=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png.encode_rgba(width, height, rgba, text))


def hero_doc(**export):
    sprite = tq.Sprite(4, 3, frames=[100, 200], layers=[
        tq.Layer("Body", [0, 1], [tq.Drawing(0, 0, 2, 1, RED * 2), tq.Drawing(1, 1, 2, 2, RED * 4)])],
        tags=[tq.Tag("idle", 0, 1)], export=export)
    return tq.to_json(tq.normalize(sprite))


def make_project(root, settings=SETTINGS):
    os.makedirs(os.path.join(root, "sprites"))
    with open(os.path.join(root, "project.godot"), "w", encoding="utf-8") as f:
        f.write('config_version=5\n\n[application]\n\nconfig/name="server-test"\n')
    with open(os.path.join(root, project.CONFIG), "w", encoding="utf-8") as f:
        json.dump(settings, f)
    shutil.copy(project.BUNDLED_PALETTE, root)
    with open(os.path.join(root, "sprites", "main-character.aseprite"), "wb") as f:
        f.write(ASEPRITE)
    with open(os.path.join(root, "sprites", "hero.tqsprite"), "w", encoding="utf-8") as f:
        f.write(json.dumps(hero_doc()))  # not canonical on purpose
    # Files the listing must skip: in folders no project shows, in the settings' skip_dirs, in the
    # editor's own folder (TOOL), hidden ones and other kinds of file.
    for rel in (".godot/a.tqsprite", "addons/b.tqsprite", TOOL + "/c.tqsprite", "storyboard/d.aseprite",
                "build/e.tqsprite", "export/f.tqsprite", "sprites/.hidden/g.tqsprite", "sprites/notes.txt"):
        path = os.path.join(root, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write("{}")
    return root


class ApiCase(unittest.TestCase):
    """A server on a free port for each test (serve()), with a small web/ of its own."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="tq-server-")
        cls.web = os.path.join(cls.tmp, "web")
        os.makedirs(os.path.join(cls.web, "js"))
        with open(os.path.join(cls.web, "index.html"), "w") as f:
            f.write("<!doctype html><title>t</title>")
        with open(os.path.join(cls.web, "js", "main.js"), "w") as f:
            f.write("export const x = 1;\n")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def serve(self, root, recovery_dir=None):
        self.root = root
        self.httpd = server.Server(("127.0.0.1", 0), root=root, web_dir=self.web, recovery_dir=recovery_dir)
        self.httpd.RequestHandlerClass.log_message = lambda *a: None  # keep test output clean
        self.thread = threading.Thread(target=self.httpd.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()
        self.base = "http://127.0.0.1:%d" % self.httpd.server_address[1]

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        del self.httpd.RequestHandlerClass.log_message

    def request(self, method, path, body=None, raw=False, headers=None):
        data = None
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        headers = dict({} if method == "GET" else {"Content-Type": "application/json"}, **(headers or {}))
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                status, headers, payload = resp.status, resp.headers, resp.read()
        except urllib.error.HTTPError as e:
            with e:
                status, headers, payload = e.code, e.headers, e.read()
        if raw:
            return status, headers, payload
        return status, json.loads(payload.decode("utf-8"))

    def path(self, rel):
        return os.path.join(self.root, *rel.split("/"))

    def assertError(self, method, path, status, body=None, contains=None):
        got, payload = self.request(method, path, body)
        self.assertEqual(got, status, payload)
        self.assertIsInstance(payload.get("error"), str)
        if contains:
            self.assertIn(contains, payload["error"])

    def write(self, rel, text):
        path = self.path(rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)


class ServerTest(ApiCase):
    """A project with settings of its own (SETTINGS)."""

    def setUp(self):
        root = make_project(tempfile.mkdtemp(prefix="project-", dir=self.tmp))
        # The editor's own folder is skipped by where it is, not by a name: here it is Pixel-Tool.
        tool = mock.patch.object(project, "TOOL_DIR", os.path.join(root, TOOL))
        tool.start()
        self.addCleanup(tool.stop)
        self.recovery = os.path.join(root + "-recovery")
        self.serve(root, self.recovery)

    # ------------------------------------------------------------ files, palette, static

    def test_files(self):
        tree = PAL.colors[60]
        write_png(self.path("sprites/placeholders/placeholder-tree.png"), 3, 2, px(tree) * 6)
        write_png(self.path("scans/Sketch 1.png"), 5, 4, px((10, 200, 30)) * 20)
        write_png(self.path("sprites/ours.png"), 1, 1, px(tree), {"Software": "tumeric-sprite-editor"})
        for rel in ("sprites/export/a.png", "sprites/sheets/b.png", "Sprites/Sheets/c.png", "gui/theme.png",
                    "gui/icons/d.png", ".godot/imported/e.png", "storyboard/f.png", "sprites/.cache/g.png"):
            write_png(self.path(rel), 1, 1, px(tree))
        self.write("sprites/broken.png", "not a png")
        self.write("Addons/z.tqsprite", "{}")
        os.symlink(project.BUNDLED_PALETTE, self.path("sprites/outside.png"))
        status, data = self.request("GET", "/api/files")
        self.assertEqual(status, 200)
        self.assertEqual(data["root"], os.path.realpath(self.root))
        files = {f["path"]: f for f in data["files"]}
        self.assertEqual(sorted(files), sorted(["sprites/hero.tqsprite", "scans/Sketch 1.png", "sprites/broken.png",
                                                "sprites/placeholders/placeholder-tree.png",
                                                "sprites/main-character.aseprite"]))
        hero = files["sprites/hero.tqsprite"]
        self.assertEqual((hero["kind"], hero["native"], hero["size"]),
                         ("tqsprite", None, os.path.getsize(self.path("sprites/hero.tqsprite"))))
        self.assertAlmostEqual(hero["mtime"] / 1000, os.path.getmtime(self.path("sprites/hero.tqsprite")), delta=1)
        tree_png = files["sprites/placeholders/placeholder-tree.png"]
        self.assertEqual((tree_png["kind"], tree_png["width"], tree_png["height"], tree_png["native"]),
                         ("png", 3, 2, None))
        self.assertEqual((files["sprites/broken.png"]["width"], files["sprites/broken.png"]["height"]), (None, None))
        # Once saved as a sprite, an .aseprite or PNG file names its .tqsprite.
        for rel in ("sprites/main-character.tqsprite", "sprites/placeholders/placeholder-tree.tqsprite"):
            self.write(rel, "{}")
        native = {f["path"]: f["native"] for f in self.request("GET", "/api/files")[1]["files"]}
        self.assertEqual(native["sprites/placeholders/placeholder-tree.png"],
                         "sprites/placeholders/placeholder-tree.tqsprite")
        self.assertEqual(native["sprites/main-character.aseprite"], "sprites/main-character.tqsprite")

    def test_static_files_palette_and_unknown_routes(self):
        status, headers, body = self.request("GET", "/", raw=True)
        self.assertEqual((status, headers["Cache-Control"]), (200, "no-store"))
        self.assertIn(b"<title>t</title>", body)
        _, headers, _ = self.request("GET", "/js/main.js", raw=True)
        self.assertEqual((headers["Content-Type"], headers["Cache-Control"]), ("text/javascript", "no-store"))
        _, headers, _ = self.request("GET", "/api/files", raw=True)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertTrue(headers["Content-Type"].startswith("application/json"))
        for query in ("", "?path=tumeric-256.gpl"):
            status, data = self.request("GET", "/api/palette" + query)
            self.assertEqual((status, data["path"], len(data["colors"])), (200, "tumeric-256.gpl", 256))
            self.assertEqual(set(data["colors"][0]), {"r", "g", "b", "name"})
            self.assertEqual(data["ramps"], {"size": 5, "count": 50})  # the project's palette: its ramps
        self.write("other.gpl", "GIMP Palette\n1 2 3 A\n")
        self.assertEqual(self.request("GET", "/api/palette?path=other.gpl")[1]["ramps"], None)
        self.assertError("GET", "/api/palette?path=missing.gpl", 404)
        self.assertError("GET", "/api/palette?path=project.godot", 400)
        self.assertError("GET", "/api/palette?path=../tumeric-256.gpl", 400)
        self.assertError("GET", "/api/nope", 404)
        self.assertError("POST", "/api/nope", 404)
        self.assertError("DELETE", "/api/files", 405)
        self.assertError("POST", "/api/open?path=sprites/hero.tqsprite", 405)

    def test_project(self):
        """What the page learns about the project: its settings, checked and filled in."""
        status, data = self.request("GET", "/api/project")
        self.assertEqual(status, 200, data)
        self.assertEqual(len(data.pop("presets")), 4)  # the default ones (PlainProjectTest)
        self.assertEqual(data, {
            "name": os.path.basename(self.root), "root": os.path.realpath(self.root), "godot": True,
            "config": "tumeric-sprite.json", "palette": "tumeric-256.gpl", "ramps": {"size": 5, "count": 50},
            "sprites_dir": "sprites", "export_dir": "sprites/export",
            "skip_dirs": [".git", ".godot", "addons", "pixel-tool", "storyboard", "build", "export"],
            "untitled": {"w": 32, "h": 32}, "default_preset": "sprite",
            "rooms": dict(ROOMS, overlay=dict(ROOMS["overlay"], pickup=None)),
            "moods": {"dir": "art/moods", "fade_ms": 800, "hint": None}, "strips": None, "specials": [], "godot_files": True,
            "warnings": []})
        # The file is read as it is now: its own palette, folders and sizes, and what it gets wrong
        # left at the default.
        self.write("art/own.gpl", "GIMP Palette\n10 20 30 Ink\n200 210 220 Paper\n")
        self.write(project.CONFIG, json.dumps({
            "palette": "art/own.gpl", "sprites_dir": "art/src", "export_dir": "art/game", "untitled": {"w": 8, "h": 600000},
            "presets": [{"id": "tile", "title": "Tile", "w": 16, "h": 16, "text": "", "export": {"mode": "sprite"}}]}))
        with mock.patch("sys.stderr", new=io.StringIO()) as err:  # the server says what it ignored, once
            _, data = self.request("GET", "/api/project")
            self.request("GET", "/api/project")
        self.assertEqual(err.getvalue().count("Warning: tumeric-sprite.json: 'untitled' must be"), 1, err.getvalue())
        self.assertEqual(len(data["warnings"]), 1)  # and tells the page, which shows it
        self.assertIn("tumeric-sprite.json: 'untitled' must be", data["warnings"][0])
        self.assertEqual((data["palette"], data["ramps"], data["sprites_dir"], data["export_dir"], data["untitled"],
                          data["default_preset"], [p["id"] for p in data["presets"]], data["rooms"], data["moods"]),
                         ("art/own.gpl", None, "art/src", "art/game", {"w": 32, "h": 32}, "tile", ["tile"], None, None))
        _, palette = self.request("GET", "/api/palette")
        self.assertEqual((palette["path"], [c["name"] for c in palette["colors"]], palette["ramps"]),
                         ("art/own.gpl", ["Ink", "Paper"], None))
        self.assertEqual(self.request("GET", "/api/new-path?name=x")[1], {"path": "art/src/x.tqsprite"})
        _, opened = self.request("GET", "/api/open?path=sprites/main-character.aseprite")  # a new sprite: the defaults
        self.assertEqual((opened["doc"]["palette"], opened["doc"]["export"]["dir"]), ("art/own.gpl", "art/game"))
        self.assertEqual(self.request("GET", "/api/files")[1]["files"][0]["path"], "build/e.tqsprite")  # skipped no more

    # ------------------------------------------------------------ hardening

    def test_settings_that_cannot_be_read_stop_every_route(self):
        """A settings file that breaks while the server runs: no defaults instead (they would open
        the folders the project had put off limits), every route says what is wrong until it is fixed."""
        good = json.dumps(SETTINGS)
        save = "/api/sprite?path=storyboard/x.tqsprite"
        self.assertError("PUT", save, 400, hero_doc(), "a folder the editor does not touch")
        self.write(project.CONFIG, good[:-20])
        for method, path, body in [("GET", "/api/project", None), ("GET", "/api/files", None),
                                   ("PUT", save, hero_doc()), ("GET", "/api/moods", None),
                                   ("POST", "/api/recovery?path=sprites/hero.tqsprite", hero_doc())]:
            self.assertError(method, path, 503, body,
                             f"cannot read the project's settings, {os.path.realpath(self.path(project.CONFIG))}: ")
        self.assertFalse(os.path.exists(self.path("storyboard/x.tqsprite")))
        self.assertFalse(os.path.exists(self.recovery))
        self.assertEqual(self.request("GET", "/index.html", raw=True)[0], 200)  # the page still loads, and says so
        self.write(project.CONFIG, "\ufeff" + good)  # fixed, by an editor that writes a byte order mark
        self.assertEqual(self.request("GET", "/api/project")[1]["warnings"], [])
        self.assertError("PUT", save, 400, hero_doc(), "a folder the editor does not touch")

    def test_a_request_reads_the_settings_once(self):
        self.write("levels/base-room.tscn", '[gd_scene format=3]\n\n[node name="Root" type="Node2D"]\n')
        self.assertEqual(self.request("PUT", "/api/sprite?path=sprites/glade.tqsprite",
                                      hero_doc(name="glade", mode="layers", scene=True))[0], 200)
        with mock.patch.object(project, "Settings", wraps=project.Settings) as read:
            self.assertEqual(self.request("GET", "/api/room-scenes?path=sprites/glade.tqsprite")[0], 200)
        self.assertEqual(read.call_count, 1)

    def test_paths_and_export_folders(self):
        outside = tempfile.mkdtemp(prefix="outside-", dir=self.tmp)
        with open(os.path.join(outside, "x.tqsprite"), "w", encoding="utf-8") as f:
            json.dump(hero_doc(), f)
        os.symlink(outside, self.path("sprites/link"))
        os.makedirs(self.path(".hidden"))
        os.symlink(self.path(".hidden"), self.path("sprites/g"))
        bad = ["", "../x.tqsprite", "sprites/../../x.tqsprite", "sprites/%2e%2e/%2e%2e/x.tqsprite",
               "/etc/x.tqsprite", "C:/x.tqsprite", "sprites\\hero.tqsprite", "sprites//hero.tqsprite",
               "./sprites/hero.tqsprite", ".git/x.tqsprite", "sprites/.hidden/g.tqsprite",
               TOOL + "/c.tqsprite", TOOL.upper() + "/c.tqsprite", "addons/b.tqsprite", "Addons/b.tqsprite",
               "build/e.tqsprite", "storyboard/d.tqsprite",
               "sprites/link/x.tqsprite", "sprites/g/x.tqsprite", "project.godot", "sprites/hero.txt",
               "sprites/hero.tqsprite%00.png"]
        for p in bad:
            with self.subTest(path=p):
                self.assertError("GET", "/api/open?path=" + p, 400)
                self.assertError("GET", "/api/thumb?path=" + p, 400)
                self.assertError("PUT", "/api/sprite?path=" + p, 400, hero_doc())
                self.assertError("POST", "/api/export?path=" + p, 400)
                self.assertError("POST", "/api/recovery?path=" + p, 400, hero_doc())
        # A PNG can be opened (as a new sprite) but never written.
        self.assertError("GET", "/api/open?path=sprites/hero.png", 404)
        self.assertError("PUT", "/api/sprite?path=sprites/hero.png", 400, hero_doc())
        self.assertError("POST", "/api/export?path=sprites/hero.png", 400)
        self.assertError("GET", "/api/open", 400, contains="path")
        self.assertError("POST", "/api/save-aseprite?path=../x.aseprite", 400, hero_doc())
        self.assertError("POST", "/api/save-aseprite?path=sprites/x.tqsprite", 400, hero_doc())
        self.assertError("GET", "/api/new-path?name=x&dir=../up", 400)
        self.assertFalse(os.path.exists(os.path.join(os.path.dirname(self.root), "x.tqsprite")))
        # A .tqsprite name that links to another kind of file never gets the sprite written into it.
        with open(self.path("sprites/art.aseprite"), "wb") as f:
            f.write(b"hand-made")
        os.symlink(self.path("sprites/art.aseprite"), self.path("sprites/sly.tqsprite"))
        self.assertError("PUT", "/api/sprite?path=sprites/sly.tqsprite", 400, hero_doc())
        with open(self.path("sprites/art.aseprite"), "rb") as f:
            self.assertEqual(f.read(), b"hand-made")
        with open(os.path.join(outside, "x.tqsprite"), encoding="utf-8") as f:
            self.assertEqual(json.load(f), hero_doc())
        # Export folders follow the same rules; the sprite itself is still saved.
        for d in (".git/hooks", "Addons/x", "sprites/.cache", "Storyboard", TOOL + "/out", "sprites/g"):
            with self.subTest(dir=d):
                status, data = self.request("PUT", "/api/sprite?path=sprites/d.tqsprite", hero_doc(name="x", dir=d))
                self.assertEqual(status, 200, data)
                self.assertIn(f"export folder {d}", data["export"]["error"])
                if d != "sprites/g":
                    self.assertFalse(os.path.exists(self.path(d)), d)
        self.assertEqual(os.listdir(self.path(".hidden")), [])

    def test_other_sites_are_refused(self):
        port = self.httpd.server_address[1]
        doc = hero_doc(name="pwned", dir="scenes", scene=True)
        rebind = {"Host": f"evil.example:{port}", "Origin": f"http://evil.example:{port}"}
        for method, path, headers in [
            ("GET", "/api/files", {"Host": f"evil.example:{port}"}),  # DNS rebinding
            ("PUT", "/api/sprite?path=sprites/x.tqsprite", rebind),
            ("PUT", "/api/sprite?path=sprites/x.tqsprite", {"Origin": "https://evil.example"}),  # CSRF
            ("POST", "/api/save-aseprite?path=sprites/x.aseprite", {"Origin": "null"}),
            ("GET", "/api/files", {"Origin": f"http://localhost:{port}"}),  # Host is 127.0.0.1
        ]:
            with self.subTest(method=method, headers=headers):
                status, data = self.request(method, path, None if method == "GET" else doc, headers=headers)
                self.assertEqual(status, 403, data)
        # Writes must be JSON: a form post or a no-cors fetch cannot send that without a preflight.
        for ctype in ("text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data"):
            for method, path, body in [("PUT", "/api/sprite?path=sprites/x.tqsprite", doc),
                                       ("POST", "/api/save-aseprite?path=sprites/x.aseprite", doc),
                                       ("POST", "/api/export?path=sprites/hero.tqsprite", None),
                                       ("DELETE", "/api/recovery?path=sprites/hero.tqsprite", None)]:
                with self.subTest(ctype=ctype, path=path):
                    status, data = self.request(method, path, body, headers={"Content-Type": ctype})
                    self.assertEqual(status, 415, data)
        for rel in ("sprites/x.tqsprite", "sprites/x.aseprite", "scenes", "sprites/export"):
            self.assertFalse(os.path.exists(self.path(rel)), rel)
        # The editor's own page, under any local name.
        for host in (f"127.0.0.1:{port}", f"localhost:{port}", f"LocalHost:{port}"):
            status, data = self.request("PUT", "/api/sprite?path=sprites/ok.tqsprite", hero_doc(),
                                        headers={"Host": host, "Origin": "http://" + host.lower()})
            self.assertEqual(status, 200, data)

    def test_save_refuses_to_overwrite_changes_on_disk(self):
        q = "/api/sprite?path=sprites/hero.tqsprite"

        def version():
            with open(self.path("sprites/hero.tqsprite"), "rb") as f:
                return hashlib.sha1(f.read()).hexdigest()

        _, opened = self.request("GET", "/api/open?path=sprites/hero.tqsprite")
        self.assertEqual(opened["version"], version())
        status, saved = self.request("PUT", q + "&base=" + opened["version"], hero_doc(frames=[]))
        self.assertEqual(status, 200, saved)
        self.assertEqual(saved["version"], version())
        self.assertNotEqual(saved["version"], opened["version"])  # the canonical text differs
        # Changed by something else (another tab, git, a text editor) since: 409, file untouched.
        with open(self.path("sprites/hero.tqsprite"), "a", encoding="utf-8") as f:
            f.write("\n")
        on_disk = version()
        status, data = self.request("PUT", q + "&base=" + saved["version"], hero_doc())
        self.assertEqual(status, 409, data)
        self.assertIn("changed on disk", data["error"])
        self.assertEqual((data["version"], version()), (on_disk, on_disk))
        # Without base, as before (the CLI, other clients).
        self.assertEqual(self.request("PUT", q, hero_doc())[0], 200)
        os.unlink(self.path("sprites/hero.tqsprite"))
        status, data = self.request("PUT", q + "&base=" + on_disk, hero_doc())
        self.assertEqual((status, data["version"]), (409, None))
        self.assertIsNone(self.request("GET", "/api/open?path=sprites/main-character.aseprite")[1]["version"])

    def test_export_reads_the_file_inside_the_lock(self):
        project, rel = self.httpd.project, "sprites/hero.tqsprite"
        project.save(rel, hero_doc())
        changed = hero_doc()
        changed["frames"][0]["duration"] = 300
        parse, reading = tq.parse, threading.Event()

        def slow_parse(text):
            reading.set()
            time.sleep(0.3)
            return parse(text)

        with mock.patch.object(tq, "parse", slow_parse):
            export = threading.Thread(target=project.export, args=(rel,))
            export.start()
            self.assertTrue(reading.wait(5))
            project.save(rel, changed)  # waits for the export
            export.join()
        with open(self.path("sprites/export/hero.tres"), encoding="utf-8") as f:
            self.assertIn('"speed": 5.0', f.read())  # 1000 / 200 ms: the saved version

    # ------------------------------------------------------------ open

    def test_open_tqsprite(self):
        status, data = self.request("GET", "/api/open?path=sprites/hero.tqsprite")
        self.assertEqual(status, 200)
        self.assertEqual((data["path"], data["doc"], data["warnings"], data["importedFrom"], data["recovery"],
                          data["exists"]), ("sprites/hero.tqsprite", hero_doc(), [], None, None, True))
        self.assertError("GET", "/api/open?path=sprites/none.tqsprite", 404)
        self.write("sprites/broken.tqsprite", "{nope")
        self.assertError("GET", "/api/open?path=sprites/broken.tqsprite", 400, contains="JSON")
        doc = hero_doc()
        doc["version"] = 99
        self.write("sprites/future.tqsprite", json.dumps(doc))
        self.assertError("GET", "/api/open?path=sprites/future.tqsprite", 400, contains="newer")

    def test_open_aseprite(self):
        status, data = self.request("GET", "/api/open?path=sprites/main-character.aseprite")
        self.assertEqual(status, 200, data)
        self.assertEqual(data["path"], "sprites/main-character.tqsprite")
        self.assertEqual(data["importedFrom"], "sprites/main-character.aseprite")
        self.assertFalse(data["exists"])
        self.assertIsNone(data["recovery"])
        self.assertEqual([f["duration"] for f in data["doc"]["frames"]], [1500, 150, 150, 1200])
        self.assertEqual(data["doc"]["export"]["name"], "main-character")
        tq.from_json(data["doc"])  # valid

        status, saved = self.request("PUT", "/api/sprite?path=sprites/main-character.tqsprite", data["doc"])
        self.assertEqual(status, 200, saved)
        self.assertIsNone(saved["export"]["error"])
        _, again = self.request("GET", "/api/open?path=sprites/main-character.aseprite")
        self.assertTrue(again["exists"])
        self.assertTrue(any("already exists" in w for w in again["warnings"]))

        with open(self.path("sprites/junk.aseprite"), "wb") as f:
            f.write(b"not an aseprite file at all")
        self.assertError("GET", "/api/open?path=sprites/junk.aseprite", 400)

    def test_open_png_snaps_to_the_palette(self):
        c1, c2 = PAL.colors[7], PAL.colors[42]
        n1, n2 = PAL.colors[PAL.nearest(1, 2, 3)], PAL.colors[PAL.nearest(250, 1, 1)]
        self.assertNotIn((1, 2, 3), PAL.colors)
        self.assertNotIn((250, 1, 1), PAL.colors)
        rgba = (px(c1) + px(c2) + px((1, 2, 3)) + px((1, 2, 3)) + px((5, 5, 5), 0)
                + px(c1, 100) + px((250, 1, 1), 200) + px(c2, 250) + px(c1) + px((9, 9, 9), 0))
        write_png(self.path("sprites/placeholders/Placeholder Tree.png"), 5, 2, rgba)
        status, data = self.request("GET", "/api/open?path=sprites/placeholders/Placeholder%20Tree.png")
        self.assertEqual(status, 200, data)
        self.assertEqual(data["path"], "sprites/placeholders/Placeholder Tree.tqsprite")
        self.assertEqual(data["importedFrom"], "sprites/placeholders/Placeholder Tree.png")
        self.assertEqual((data["exists"], data["version"], data["recovery"]), (False, None, None))
        self.assertEqual(data["warnings"], [
            "3 pixel(s) in 2 color(s) not in the palette were changed to the nearest palette color "
            f"(#010203 -> {PAL.names[PAL.colors.index(n1)]}, #fa0101 -> {PAL.names[PAL.colors.index(n2)]})",
            "3 half-transparent pixel(s) were kept (Edit › Transparency… makes them solid or empty)"])
        doc = data["doc"]
        self.assertEqual((doc["width"], doc["height"], len(doc["frames"]), doc["tags"]), (5, 2, 1, []))
        self.assertEqual([l["name"] for l in doc["layers"]], ["Image"])
        self.assertEqual(doc["export"], {"mode": "sprite", "name": "placeholder-tree", "dir": "sprites/export",
                                         "scene": False, "auto": True})
        sprite, warnings = tq.from_json(doc)
        self.assertEqual(warnings, [])
        clear = bytes(4)
        self.assertEqual(tq.frame_image(sprite, 0), px(c1) + px(c2) + px(n1) + px(n1) + clear
                         + px(c1, 100) + px(n2, 200) + px(c2, 250) + px(c1) + clear)
        # Saving writes the .tqsprite next to the PNG and the game files; the PNG stays as it was.
        status, saved = self.request("PUT", "/api/sprite?path=sprites/placeholders/Placeholder%20Tree.tqsprite", doc)
        self.assertEqual(status, 200, saved)
        self.assertEqual(saved["export"]["files"], ["res://sprites/export/placeholder-tree.png",
                                                    "res://sprites/export/placeholder-tree.tres"])
        with open(self.path("sprites/placeholders/Placeholder Tree.png"), "rb") as f:
            self.assertEqual(png.decode(f.read())[2], rgba)
        _, again = self.request("GET", "/api/open?path=sprites/placeholders/Placeholder%20Tree.png")
        self.assertTrue(again["exists"])
        self.assertTrue(any("already exists" in w for w in again["warnings"]))
        # A PNG in palette colors opens without notes.
        write_png(self.path("sprites/clean.png"), 2, 1, px(c1) + px(c2))
        status, data = self.request("GET", "/api/open?path=sprites/clean.png")
        self.assertEqual((status, data["warnings"], data["doc"]["export"]["name"]), (200, [], "clean"))
        # Refused: too large, not a PNG, a sheet the editor exported.
        write_png(self.path("sprites/huge.png"), 4097, 1, bytes(4097 * 4))
        self.assertError("GET", "/api/open?path=sprites/huge.png", 400,
                         contains="the image is 4097x1 pixels; the editor opens images up to 4096x4096")
        with open(self.path("sprites/junk.png"), "wb") as f:
            f.write(b"\x89PNG but not really")
        self.assertError("GET", "/api/open?path=sprites/junk.png", 400, contains="not a PNG")
        self.assertError("GET", "/api/open?path=sprites/export/placeholder-tree.png", 400,
                         contains="exported from sprites/placeholders/Placeholder Tree.tqsprite; "
                                  "open sprites/placeholders/Placeholder Tree.tqsprite instead")

    # ------------------------------------------------------------ save and export

    def test_save_and_export(self):
        status, data = self.request("POST", "/api/export?path=sprites/hero.tqsprite")
        self.assertEqual(status, 200, data)
        self.assertEqual(data, {"files": ["res://sprites/export/hero.png", "res://sprites/export/hero.tres"],
                                "warnings": [], "error": None, "stale": [], "edited": [], "usage_problems": []})
        self.assertError("POST", "/api/export?path=sprites/none.tqsprite", 404)
        self.write("sprites/broken.tqsprite", "[]")
        self.assertError("POST", "/api/export?path=sprites/broken.tqsprite", 400)

        # A save writes the canonical text and, with auto export on, the game files.
        doc = hero_doc(name="knight")
        q = "/api/sprite?path=sprites/new/knight.tqsprite"
        status, data = self.request("PUT", q, doc)
        self.assertEqual(status, 200, data)
        self.assertEqual((data["ok"], data["path"], data["warnings"]), (True, "sprites/new/knight.tqsprite", []))
        with open(self.path("sprites/new/knight.tqsprite"), encoding="utf-8") as f:
            self.assertEqual(f.read(), tq.dumps(tq.from_json(doc)[0]))
        self.assertEqual(data["export"], {"files": ["res://sprites/export/knight.png",
                                                    "res://sprites/export/knight.tres"],
                                          "warnings": [], "error": None, "stale": [], "edited": [],
                                          "usage_problems": []})
        with open(self.path("sprites/export/knight.png"), "rb") as f:
            self.assertEqual(png.read_text(f.read())["Source"], "res://sprites/new/knight.tqsprite")
        # Moving the export folder reports the files left in the old one.
        _, data = self.request("PUT", q, hero_doc(name="knight", dir="sprites/other"))
        self.assertEqual(sorted(data["export"]["stale"]),
                         ["res://sprites/export/knight.png", "res://sprites/export/knight.tres"])
        self.assertTrue(os.path.isfile(self.path("sprites/other/knight.png")))
        # Without auto export only the sprite is written.
        status, data = self.request("PUT", "/api/sprite?path=sprites/manual.tqsprite", hero_doc(auto=False))
        self.assertEqual((status, data["export"]), (200, None))
        self.assertFalse(os.path.exists(self.path("sprites/export/manual.png")))

    def test_proposals_round_trip_and_reach_the_game_only_when_asked(self):
        green = px(PAL.colors[40])
        sprite = tq.from_json(hero_doc(name="moon"))[0]
        sprite.layers[0].proposal = {"visible": False, "game": False}
        sprite.layers[0].drawings[0].proposal = tq.Drawing(3, 0, 1, 1, green)
        q = "/api/sprite?path=sprites/moon.tqsprite"
        status, data = self.request("PUT", q, tq.to_json(sprite))
        self.assertEqual(status, 200, data)
        status, data = self.request("GET", "/api/open?path=sprites/moon.tqsprite")
        self.assertEqual(status, 200, data)
        layer = data["doc"]["layers"][0]
        self.assertEqual(layer["proposal"], {"visible": False, "game": False})
        self.assertEqual({k: layer["drawings"][0]["proposal"][k] for k in "xywh"}, {"x": 3, "y": 0, "w": 1, "h": 1})
        self.assertNotIn("proposal", layer["drawings"][1])

        def sheet():
            with open(self.path("sprites/export/moon.png"), "rb") as f:
                w, _, rgba = png.decode(f.read())
            return rgba[3 * 4:4 * 4]  # pixel (3, 0) of the first frame
        self.assertEqual(sheet(), bytes(4))  # kept out of the game
        sprite.layers[0].proposal["game"] = True
        self.assertEqual(self.request("PUT", q, tq.to_json(sprite))[0], 200)
        self.assertEqual(sheet(), green)
        self.assertEqual(self.thumb("sprites/moon.tqsprite")[2][3 * 4:4 * 4], green)  # thumbnails as the game

    def test_save_rejects_bad_and_hostile_bodies(self):
        q = "/api/sprite?path=sprites/x.tqsprite"
        self.assertError("PUT", q, 400, b"{not json")
        self.assertError("PUT", q, 400, b"[" * 100000 + b"]" * 100000, contains="JSON")
        self.assertError("PUT", q, 400, {"format": "png"}, contains="not a tqsprite")
        doc = hero_doc()
        doc["layers"][0]["cels"] = [0]
        self.assertError("PUT", q, 400, doc, contains="cels")
        self.assertError("PUT", "/api/sprite?path=sprites/x.aseprite", 400, hero_doc())
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1], timeout=30)
        try:
            conn.putrequest("PUT", q)
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Content-Length", str(server.MAX_BODY + 1))
            conn.endheaders()  # no body: the server answers before reading one
            self.assertEqual(conn.getresponse().status, 413)
        finally:
            conn.close()
        self.assertFalse(os.path.exists(self.path("sprites/x.tqsprite")))
        # JSON can carry control characters and lone surrogates: removed, with a warning.
        doc = hero_doc()
        doc["tags"] = [{"name": "ok\ud800\n", "from": 0, "to": 0}]
        status, data = self.request("PUT", q, doc)
        self.assertEqual((status, data["warnings"]),
                         (200, ["animation 'ok ': control characters in the name were removed"]))

    def test_export_problems_do_not_fail_the_save(self):
        # A file the editor did not write is never overwritten.
        os.makedirs(self.path("sprites/export"))
        foreign = png.encode_rgba(1, 1, b"\0\0\0\0")
        with open(self.path("sprites/export/hero.png"), "wb") as f:
            f.write(foreign)
        q = "/api/sprite?path=sprites/hero.tqsprite"
        status, data = self.request("PUT", q, hero_doc())
        self.assertEqual((status, data["ok"], data["export"]["files"]), (200, True, []))
        self.assertIn("res://sprites/export/hero.png", data["export"]["error"])
        with open(self.path("sprites/hero.tqsprite"), encoding="utf-8") as f:
            self.assertEqual(f.read(), tq.dumps(tq.from_json(hero_doc())[0]))
        with open(self.path("sprites/export/hero.png"), "rb") as f:
            self.assertEqual(f.read(), foreign)
        status, data = self.request("POST", "/api/export?path=sprites/hero.tqsprite")
        self.assertEqual(status, 200)
        self.assertIn("not overwriting", data["error"])

        # A file edited in Godot is kept, and reported, until it is regenerated.
        os.unlink(self.path("sprites/export/hero.png"))
        self.request("PUT", q, hero_doc(name="hero"))
        tres = self.path("sprites/export/hero.tres")
        with open(tres, encoding="utf-8") as f:
            text = f.read().replace('"speed": 10.0', '"speed": 12.0')
        self.write("sprites/export/hero.tres", text)
        doc = hero_doc(name="hero")
        doc["frames"][0]["duration"] = 50
        _, data = self.request("PUT", q, doc)
        self.assertEqual(data["export"]["error"], None)
        self.assertEqual(data["export"]["edited"], [{"file": "res://sprites/export/hero.tres",
                                                     "also": ["res://sprites/export/hero.png"]}])
        status, data = self.request("POST", "/api/export?path=sprites/hero.tqsprite&regenerate="
                                    "res://sprites/export/hero.tres")
        self.assertEqual(status, 200, data)
        self.assertEqual((data["error"], data["edited"]), (None, []))
        with open(tres, encoding="utf-8") as f:
            self.assertNotIn('"speed": 12.0', f.read())
        _, data = self.request("POST", "/api/export?path=sprites/hero.tqsprite&regenerate=res://x.tres")
        self.assertIn("not a file this sprite exports", data["error"])

    # ------------------------------------------------------------ recovery

    def test_recovery(self):
        q = "/api/recovery?path=sprites/hero.tqsprite"
        self.assertError("GET", q, 404)
        doc = hero_doc()
        doc["width"] = 5
        status, data = self.request("POST", q, doc)
        self.assertEqual(status, 200, data)
        self.assertTrue(data["ok"])
        files = os.listdir(self.recovery)
        self.assertEqual(len(files), 1)
        self.assertTrue(files[0].startswith("sprites-hero-tqsprite-"))
        status, got = self.request("GET", q)
        self.assertEqual((status, got), (200, doc))
        _, opened = self.request("GET", "/api/open?path=sprites/hero.tqsprite")
        self.assertIsInstance(opened["recovery"]["mtime"], int)
        self.assertEqual(self.request("DELETE", q), (200, {"ok": True, "deleted": True}))
        self.assertEqual(self.request("DELETE", q), (200, {"ok": True, "deleted": False}))
        self.assertError("GET", q, 404)
        self.assertError("POST", q, 400, b"nope")
        self.assertError("POST", q, 400, [1, 2])

        # Recovery for a file that does not exist yet, then a save removes it.
        q2 = "/api/recovery?path=sprites/brand-new.tqsprite"
        self.assertEqual(self.request("POST", q2, hero_doc())[0], 200)
        self.assertEqual(self.request("GET", q2)[0], 200)
        status, data = self.request("GET", "/api/open?path=sprites/brand-new.tqsprite")
        self.assertEqual(status, 404)
        self.assertIsInstance(data["recovery"]["mtime"], int)
        self.assertEqual(self.request("PUT", "/api/sprite?path=sprites/brand-new.tqsprite", hero_doc())[0], 200)
        self.assertError("GET", q2, 404)

        # Long paths get short file names, still one per path.
        q3 = "/api/recovery?path=sprites/" + "a" * 240 + ".tqsprite"
        self.assertEqual(self.request("POST", q3, hero_doc())[0], 200)
        self.assertEqual(self.request("POST", q3.replace(".tqsprite", "b.tqsprite"), hero_doc())[0], 200)
        names = os.listdir(self.recovery)
        self.assertEqual(len(names), 2)
        self.assertLess(max(map(len, names)), 130)
        self.assertEqual(self.request("GET", q3), (200, hero_doc()))

    # ------------------------------------------------------------ aseprite copy, new path

    def test_save_aseprite(self):
        q = "/api/save-aseprite?path=sprites/copy.aseprite"
        status, data = self.request("POST", q, hero_doc())
        self.assertEqual(status, 200, data)
        self.assertEqual(data["path"], "sprites/copy.aseprite")
        with open(self.path("sprites/copy.aseprite"), "rb") as f:
            first = f.read()
        self.assertGreater(len(first), 128)
        # Never replaced (.aseprite files are hand-made art), not even when asked to; a free name
        # is suggested instead.
        doc = hero_doc()
        doc["frames"][0]["duration"] = 300
        for query in (q, q + "&overwrite=1"):
            status, data = self.request("POST", query, doc)
            self.assertEqual(status, 409, data)
            self.assertEqual(data["error"], "sprites/copy.aseprite already exists; Aseprite files are never "
                                            "overwritten — choose a new name")
            self.assertEqual(data["suggested"], "sprites/copy-copy.aseprite")
        with open(self.path("sprites/copy.aseprite"), "rb") as f:
            self.assertEqual(f.read(), first)
        self.assertEqual(self.request("POST", "/api/save-aseprite?path=sprites/copy-copy.aseprite", doc)[0], 200)
        _, data = self.request("POST", "/api/save-aseprite?path=sprites/copy-copy.aseprite", doc)
        self.assertEqual(data["suggested"], "sprites/copy-copy-2.aseprite")
        q = "/api/save-aseprite?path=sprites/main-character.aseprite&overwrite=1"
        self.assertEqual(self.request("POST", q, hero_doc())[1]["suggested"], "sprites/main-character-copy.aseprite")
        with open(self.path("sprites/main-character.aseprite"), "rb") as f:
            self.assertEqual(f.read(), ASEPRITE)
        self.assertError("POST", "/api/save-aseprite?path=sprites/bad.aseprite", 400, {"format": "x"})
        self.assertEqual([n for n in os.listdir(self.path("sprites")) if n.startswith(".tq-")], [])

    def test_new_path(self):
        def new(query):
            status, data = self.request("GET", "/api/new-path?" + query)
            self.assertEqual(status, 200, data)
            return data["path"]

        self.assertEqual(new("name=Brand%20New&dir=sprites"), "sprites/brand-new.tqsprite")
        self.assertEqual(new("name=hero&dir=sprites"), "sprites/hero-2.tqsprite")
        self.assertEqual(new("name=Mets%C3%A4&dir=sprites/rooms"), "sprites/rooms/metsa.tqsprite")
        self.assertEqual(new("name="), "sprites/sprite.tqsprite")
        self.assertEqual(new("name=main-character&dir=sprites"), "sprites/main-character-2.tqsprite")
        self.assertError("GET", "/api/new-path?name=x&dir=.godot", 400)
        # Save as… asks for the path itself, existing or not.
        self.assertEqual(self.request("GET", "/api/new-path?name=Hero&dir=sprites&exact=1")[1],
                         {"path": "sprites/hero.tqsprite", "exists": True})
        self.assertEqual(self.request("GET", "/api/new-path?name=Beach&dir=sprites&exact=1")[1],
                         {"path": "sprites/beach.tqsprite", "exists": False})

    # ------------------------------------------------------------ thumbnails

    def thumb(self, rel):
        status, headers, body = self.request("GET", "/api/thumb?path=" + rel, raw=True)
        self.assertEqual(status, 200, body[:200])
        self.assertEqual(headers["Content-Type"], "image/png")
        return png.decode(body)

    def test_thumbnails(self):
        w, h = 480, 270
        rgba = b"".join(px(PAL.colors[(x // 5 + y // 5 * 7) % 256]) for y in range(h) for x in range(w))
        write_png(self.path("sprites/room.png"), w, h, rgba)
        self.assertEqual(self.thumb("sprites/room.png"), images.thumbnail(w, h, rgba))
        # A small sprite keeps its size: frame 0, exported layers only.
        sprite = tq.from_json(hero_doc())[0]
        self.assertEqual(self.thumb("sprites/hero.tqsprite"), (4, 3, tq.frame_image(sprite, 0)))
        self.assertEqual(self.thumb("sprites/main-character.aseprite")[:2], (70, 70))
        # Thumbnails are cached per file version: a changed file gets a new one.
        rel = "sprites/cached.png"
        for size, color in (((2, 2), 3), ((3, 2), 9), ((3, 2), 12)):
            write_png(self.path(rel), *size, px(PAL.colors[color]) * (size[0] * size[1]))
            stamp = os.stat(self.path(rel)).st_mtime_ns + color * 1_000_000_000  # same size: newer
            os.utime(self.path(rel), ns=(stamp, stamp))
            self.assertEqual(self.thumb(rel), size + (px(PAL.colors[color]) * (size[0] * size[1]),))
        self.assertError("GET", "/api/thumb?path=sprites/none.png", 404)
        self.assertError("GET", "/api/thumb", 400)
        self.write("sprites/junk.png", "junk")
        self.assertError("GET", "/api/thumb?path=sprites/junk.png", 400, contains="sprites/junk.png")
        self.write("sprites/broken.tqsprite", "{")
        self.assertError("GET", "/api/thumb?path=sprites/broken.tqsprite", 400)

    # ------------------------------------------------------------ storyboard rooms

    def test_storyboard_rooms(self):
        q = "/api/storyboard-rooms"
        self.assertEqual(self.request("GET", q), (200, {"found": False, "rooms": []}))
        board = {
            "version": 1, "title": "t",
            "acts": [{"id": "act_1", "title": "Act 1", "color": "#e0a458", "notes": ""}],
            "scenes": [
                {"id": "s1", "title": "Light woods", "kind": "room", "act": "act_1", "status": "blocked-out",
                 "godotScene": "res://scenes/light-woods1.tscn"},
                {"id": "s2", "title": "Old Mill (night)", "kind": "room", "act": None, "status": "idea",
                 "godotScene": ""},
                {"id": "s3", "title": "Dice game", "kind": "minigame", "act": "act_1", "status": "idea",
                 "godotScene": "res://scenes/dice.tscn"},
                {"id": "s4", "title": "Cellar", "kind": "room", "act": "act_9", "status": "planned",
                 "godotScene": "scenes/Cellar Room.tscn"},
                "junk",
            ],
            "links": [],
        }
        os.makedirs(self.path("storyboard/data"))
        with open(self.path("storyboard/data/storyboard.json"), "w", encoding="utf-8") as f:
            json.dump(board, f)
        os.makedirs(self.path("sprites/rooms"))
        for rel in ("sprites/rooms/old-mill-night.tqsprite", "sprites/Light Woods1.aseprite"):
            with open(self.path(rel), "w") as f:
                f.write("{}")
        status, data = self.request("GET", q)
        self.assertEqual(status, 200, data)
        self.assertEqual(data, {"found": True, "rooms": [
            {"id": "s1", "title": "Light woods", "status": "blocked-out", "act": "Act 1",
             "godotScene": "scenes/light-woods1.tscn", "name": "light-woods1",
             "sprites": ["sprites/Light Woods1.aseprite"]},
            {"id": "s2", "title": "Old Mill (night)", "status": "idea", "act": None, "godotScene": None,
             "name": "old-mill-night", "sprites": ["sprites/rooms/old-mill-night.tqsprite"]},
            {"id": "s4", "title": "Cellar", "status": "planned", "act": None,
             "godotScene": "scenes/Cellar Room.tscn", "name": "cellar-room", "sprites": []},
        ]})
        # Values of the wrong kind are passed over, not a server error.
        for junk, rooms in (({"acts": 5, "scenes": 5}, []),
                            ({"acts": [{"id": [1]}], "scenes": [{"kind": "room", "title": "Den", "act": [1]}]}, ["den"])):
            self.write("storyboard/data/storyboard.json", json.dumps(junk))
            status, data = self.request("GET", q)
            self.assertEqual((status, [r["name"] for r in data.get("rooms", [])]), (200, rooms))
        with open(self.path("storyboard/data/storyboard.json"), "w", encoding="utf-8") as f:
            f.write("{ nope")
        status, data = self.request("GET", q)
        self.assertEqual((status, data["found"], data["rooms"]), (200, True, []))
        self.assertIn("storyboard/data/storyboard.json", data["error"])

    # ------------------------------------------------------------ Godot scenes (usage, stale, rooms)

    def test_usage_and_stale_files(self):
        q = "/api/sprite?path=sprites/hero.tqsprite"
        self.assertEqual(self.request("PUT", q, hero_doc(name="hero"))[0], 200)
        self.write("scenes/inn.tscn", '[gd_scene format=3]\n\n[ext_resource type="SpriteFrames" '
                   'path="res://sprites/export/hero.tres" id="1_h"]\n\n[node name="Inn" type="Node2D"]\n\n'
                   '[node name="Keeper" type="AnimatedSprite2D" parent="."]\nsprite_frames = ExtResource("1_h")\n'
                   'animation = &"idle"\nautoplay = "idle"\n')
        status, data = self.request("GET", "/api/usage?path=sprites/hero.tqsprite")
        self.assertEqual(status, 200, data)
        self.assertEqual(data["usage"], [{"scene": "res://scenes/inn.tscn", "node": "Keeper",
                                          "file": "res://sprites/export/hero.tres", "animation": "idle",
                                          "autoplay": "idle", "how": "property", "property": "sprite_frames"}])
        self.assertEqual((data["problems"], data["stale"], data["animations"]), ([], [], ["idle"]))
        self.assertEqual(data["files"], ["res://sprites/export/hero.png", "res://sprites/export/hero.tres"])
        self.assertError("GET", "/api/usage?path=sprites/none.tqsprite", 404)
        self.assertError("GET", "/api/usage?path=../x.tqsprite", 400)

        # The animation renamed: the save and the export name the scene that still plays the old one.
        doc = hero_doc(name="hero")
        doc["tags"][0]["name"] = "stand"
        _, data = self.request("PUT", q, doc)
        problems = data["export"]["usage_problems"]
        self.assertEqual([(p["kind"], p["scene"], p["node"], p["name"]) for p in problems],
                         [("animation", "res://scenes/inn.tscn", "Keeper", "idle")])
        self.assertIn("“idle”, which hero.tres no longer has", problems[0]["text"])
        _, data = self.request("POST", "/api/export?path=sprites/hero.tqsprite")
        self.assertEqual(len(data["usage_problems"]), 1)

        # The export renamed: the old files are stale, and only unused ones are deleted.
        _, data = self.request("PUT", q, hero_doc(name="hero2"))
        self.assertEqual(sorted(data["export"]["stale"]), ["res://sprites/export/hero.png",
                                                          "res://sprites/export/hero.tres"])
        status, data = self.request("POST", "/api/delete-stale?path=sprites/hero.tqsprite")
        self.assertEqual(status, 200, data)
        self.assertEqual((data["deleted"], data["kept"]), ([], [
            {"file": "res://sprites/export/hero.png", "reason": "still used",
             "used_by": ["res://sprites/export/hero.tres"]},
            {"file": "res://sprites/export/hero.tres", "reason": "still used", "used_by": ["res://scenes/inn.tscn"]}]))
        os.unlink(self.path("scenes/inn.tscn"))
        _, data = self.request("POST", "/api/delete-stale?path=sprites/hero.tqsprite")
        self.assertEqual(sorted(data["deleted"]), ["res://sprites/export/hero.png", "res://sprites/export/hero.tres"])
        self.assertTrue(os.path.isfile(self.path("sprites/export/hero2.tres")))
        self.assertError("POST", "/api/delete-stale?path=sprites/hero.tqsprite", 400, {"files": "all"})
        self.assertError("POST", "/api/delete-stale?path=sprites/none.tqsprite", 404)

    # ------------------------------------------------------------ Save as… that renames

    def test_rename_keeps_the_game_files(self):
        _, saved = self.request("PUT", "/api/sprite?path=sprites/hero.tqsprite", hero_doc(name="hero", scene=True))
        export = self.path("sprites/export")
        with open(os.path.join(export, "hero.png.import"), "w", encoding="utf-8") as f:
            f.write('[remap]\n\nimporter="texture"\nuid="uid://b3x7hero"\n')
        # Saved again, the .tres has the sheet's UID too (the file bytes and version stay the same).
        self.request("PUT", "/api/sprite?path=sprites/hero.tqsprite", hero_doc(name="hero", scene=True))
        uids = {n: scenes.file_uid(os.path.join(export, n)) for n in ("hero.png", "hero.tres", "hero.tscn")}
        self.assertEqual(uids["hero.png"], "uid://b3x7hero")
        self.request("POST", "/api/recovery?path=sprites/hero.tqsprite", hero_doc())
        q = "/api/sprite?path=sprites/knight.tqsprite&rename_from=sprites/hero.tqsprite&base="
        self.assertError("PUT", "/api/sprite?path=sprites/hero.tqsprite&rename_from=sprites/hero.tqsprite",
                         400, hero_doc(), contains="the file being saved")
        self.assertError("PUT", "/api/sprite?path=sprites/knight.tqsprite&rename_from=sprites/none.tqsprite",
                         404, hero_doc())

        # Changed on disk since: 409 with the version there, and nothing is written or deleted.
        with open(self.path("sprites/hero.tqsprite"), "a", encoding="utf-8") as f:
            f.write("\n")
        status, data = self.request("PUT", q + saved["version"], hero_doc(name="hero", scene=True))
        self.assertEqual(status, 409, data)
        self.assertTrue(os.path.isfile(self.path("sprites/hero.tqsprite")))
        self.assertFalse(os.path.exists(self.path("sprites/knight.tqsprite")))

        # Renamed with the same export name: the files are taken over, quietly, with their UIDs.
        status, data = self.request("PUT", q + data["version"], hero_doc(name="hero", scene=True))
        self.assertEqual(status, 200, data)
        self.assertEqual((data["path"], data["renamed"]), ("sprites/knight.tqsprite",
                                                           {"from": "sprites/hero.tqsprite", "deleted": [], "kept": []}))
        self.assertEqual((data["export"]["error"], data["export"]["warnings"]), (None, []))
        self.assertFalse(os.path.exists(self.path("sprites/hero.tqsprite")))
        self.assertEqual(self.request("GET", "/api/recovery?path=sprites/hero.tqsprite")[0], 404)
        for name, uid in uids.items():
            path = os.path.join(export, name)
            self.assertEqual(scenes.file_uid(path), uid, name)
            self.assertEqual(godot.owner_info(path), (True, "res://sprites/knight.tqsprite", False), name)
        self.assertEqual(self.request("GET", "/api/usage?path=sprites/knight.tqsprite")[1]["files"],
                         ["res://sprites/export/hero.png", "res://sprites/export/hero.tres",
                          "res://sprites/export/hero.tscn"])

    def test_rename_with_renamed_game_files(self):
        doc = hero_doc(name="glade", mode="layers")
        doc["layers"].append(dict(doc["layers"][0], name="Trunk"))
        self.assertEqual(self.request("PUT", "/api/sprite?path=sprites/glade.tqsprite", doc)[0], 200)
        self.write("scenes/woods.tscn", '[gd_scene format=3]\n\n[ext_resource type="SpriteFrames" '
                   'path="res://sprites/export/glade/glade-trunk.tres" id="1_t"]\n\n'
                   '[node name="Woods" type="Node2D"]\n\n'
                   '[node name="Trunk" type="AnimatedSprite2D" parent="."]\nsprite_frames = ExtResource("1_t")\n')
        doc["export"]["name"] = "meadow"
        status, data = self.request("PUT", "/api/sprite?path=sprites/rooms/meadow.tqsprite"
                                    "&rename_from=sprites/glade.tqsprite", doc)
        self.assertEqual(status, 200, data)
        self.assertEqual(sorted(data["export"]["files"]), [
            "res://sprites/export/meadow/meadow-body.png", "res://sprites/export/meadow/meadow-body.tres",
            "res://sprites/export/meadow/meadow-trunk.png", "res://sprites/export/meadow/meadow-trunk.tres"])
        # The old files nothing uses are gone; what the scene uses stays, and says why.
        self.assertEqual(sorted(data["renamed"]["deleted"]), ["res://sprites/export/glade/glade-body.png",
                                                             "res://sprites/export/glade/glade-body.tres"])
        self.assertEqual(data["renamed"]["kept"], [
            {"file": "res://sprites/export/glade/glade-trunk.png", "reason": "still used",
             "used_by": ["res://sprites/export/glade/glade-trunk.tres"]},
            {"file": "res://sprites/export/glade/glade-trunk.tres", "reason": "still used",
             "used_by": ["res://scenes/woods.tscn"]}])
        names = sorted(os.path.relpath(os.path.join(d, n), self.path("sprites/export"))
                       for d, _, files in os.walk(self.path("sprites/export")) for n in files)
        self.assertEqual(names, ["glade/glade-trunk.png", "glade/glade-trunk.tres", "meadow/meadow-body.png",
                                 "meadow/meadow-body.tres", "meadow/meadow-trunk.png", "meadow/meadow-trunk.tres"])
        self.assertFalse(os.path.exists(self.path("sprites/glade.tqsprite")))

        # With the export off, a rename deletes no game files.
        doc["export"]["auto"] = False
        _, data = self.request("PUT", "/api/sprite?path=sprites/heath.tqsprite"
                               "&rename_from=sprites/rooms/meadow.tqsprite", doc)
        self.assertEqual((data["export"], data["renamed"]["deleted"]), (None, []))
        self.assertIn("left as they are", data["renamed"]["note"])
        self.assertEqual(sorted(os.listdir(self.path("sprites/export/meadow"))), [n[7:] for n in names[2:]])

    def test_room_scenes_and_add_to_scene(self):
        self.write("levels/base-room.tscn",
                   '[gd_scene format=3 uid="uid://basescene1"]\n\n[node name="Root" type="Node2D"]\n\n'
                   '[node name="Player" type="CharacterBody2D" parent="."]\n\n'
                   '[node name="HUD" type="Control" parent="."]\n')
        room = ('[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://levels/base-room.tscn" '
                'id="1_b"]\n\n[node name="Root" instance=ExtResource("1_b")]\n')
        self.write("scenes/glade.tscn", room)
        doc = hero_doc(name="glade", mode="layers", scene=True)
        doc["layers"].append(dict(doc["layers"][0], name="Trunk", front=True))
        q = "/api/sprite?path=sprites/glade.tqsprite"
        self.assertEqual(self.request("PUT", q, doc)[0], 200)
        status, data = self.request("GET", "/api/room-scenes?path=sprites/glade.tqsprite")
        self.assertEqual(status, 200, data)
        self.assertEqual((data["base"], data["light"]), ("res://levels/base-room.tscn", None))
        self.assertEqual(data["files"], ["res://sprites/export/glade.tscn", "res://sprites/export/glade-front.tscn"])
        self.assertEqual(data["rooms"], [{"path": "scenes/glade.tscn", "res": "res://scenes/glade.tscn",
                                          "name": "glade", "title": None,
                                          "has": {"res://sprites/export/glade.tscn": False,
                                                  "res://sprites/export/glade-front.tscn": False}}])
        add = "/api/add-to-scene?path=sprites/glade.tqsprite&scene=scenes/glade.tscn"
        status, data = self.request("POST", add)
        self.assertEqual(status, 200, data)
        self.assertEqual(data["order"], ["glade", "Player", "glade-front", "HUD"])
        with open(self.path("scenes/glade.tscn"), encoding="utf-8") as f:
            text = f.read()
        self.assertTrue(text.startswith(room.split("\n\n[node")[0]))
        self.assertError("POST", add, 409, contains="already has")
        _, data = self.request("GET", "/api/room-scenes?path=sprites/glade.tqsprite")
        self.assertEqual(set(data["rooms"][0]["has"].values()), {True})
        self.assertEqual(self.request("GET", "/api/room-scenes")[1]["rooms"][0]["has"], {})

        self.assertError("POST", "/api/add-to-scene?path=sprites/hero.tqsprite&scene=scenes/glade.tscn", 400,
                         contains="room sprite")
        self.assertError("POST", "/api/add-to-scene?path=sprites/none.tqsprite&scene=scenes/glade.tscn", 404)
        self.assertError("POST", "/api/add-to-scene?path=sprites/glade.tqsprite&scene=scenes/none.tscn", 404)
        self.assertError("POST", "/api/add-to-scene?path=sprites/glade.tqsprite&scene=../x.tscn", 400)
        self.assertError("POST", "/api/add-to-scene?path=sprites/glade.tqsprite&scene=scenes/glade.png", 400)
        self.assertError("POST", "/api/add-to-scene?path=sprites/glade.tqsprite&scene=levels/base-room.tscn", 400,
                         contains="not a room scene (it does not inherit res://levels/base-room.tscn)")

    def test_moods(self):
        """The moods folder the settings name: list, read, save keeping the other keys, rename, delete;
        refusals."""
        self.write("art/moods/dusk.json", '{\n "_note": "mine",\n "map": {"#FF0000": "#800000", "#00ff00": "x"},\n'
                   ' "extra": [1]\n}')
        self.write("art/moods/Bad Name.json", "{}")
        self.write("art/moods/broken.json", "[")
        status, data = self.request("GET", "/api/moods")
        self.assertEqual(status, 200, data)
        self.assertEqual((data["dir"], [m["name"] for m in data["moods"]], data["skipped"]),
                         ("art/moods", ["dusk"], ["Bad Name.json", "broken.json"]))
        _, dusk = self.request("GET", "/api/mood?name=dusk")
        self.assertEqual((dusk["map"], dusk["keys"], dusk["unreadable"]), ({"#ff0000": "#800000"}, ["_note", "extra"], ["#00ff00"]))
        status, data = self.request("PUT", f"/api/mood?name=dusk&base={dusk['version']}",
                                    {"map": {"#ff0000": "#400000", "#0000FF": "#000080", "#123456": "#123456"}})
        self.assertEqual(status, 200, data)
        with open(self.path("art/moods/dusk.json"), encoding="utf-8") as f:
            saved = json.load(f)
        self.assertEqual(list(saved.items()), [("_note", "mine"), ("map", {"#ff0000": "#400000", "#0000ff": "#000080"}),
                                               ("extra", [1])], "only the map changes, in its place")
        self.assertError("PUT", f"/api/mood?name=dusk&base={dusk['version']}", 409, {"map": {}}, "changed")
        # New, renamed, deleted: one file each time, and only on the version the user saw.
        self.assertError("PUT", "/api/mood?name=dusk", 409, {"map": {}}, "already a mood")
        self.assertEqual(self.request("PUT", "/api/mood?name=night", {"map": {}})[0], 200)
        status, renamed = self.request("PUT", f"/api/mood?name=late-dusk&rename_from=dusk&base={data['version']}",
                                       {"map": {"#ff0000": "#200000"}})
        self.assertEqual(status, 200, renamed)
        self.assertEqual(sorted(os.listdir(self.path("art/moods"))),
                         ["Bad Name.json", "broken.json", "late-dusk.json", "night.json"])
        self.assertError("DELETE", "/api/mood?name=late-dusk&base=0", 409, {}, "was not deleted")
        self.assertEqual(self.request("DELETE", f"/api/mood?name=late-dusk&base={renamed['version']}", {})[0], 200)
        self.assertEqual(sorted(os.listdir(self.path("art/moods"))), ["Bad Name.json", "broken.json", "night.json"])
        for q, body in [("name=../x", {"map": {}}), ("name=Night", {"map": {}}), ("name=n2", {"map": {"#fff": "#000000"}}),
                        ("name=n2", {"map": {"#ff0000": "red"}}), ("name=n2", {"map": []}), ("name=n2", {}),
                        ("name=n2", {"map": {"#ff0000": "#000000", "#FF0000": "#111111"}})]:
            self.assertError("PUT", "/api/mood?" + q, 400, body)
        self.assertError("GET", "/api/mood?name=broken", 409, contains="art/moods/broken.json is not a mood")
        self.assertError("DELETE", "/api/mood?name=night", 400)
        self.assertFalse(os.path.exists(self.path("art/moods/n2.json")))
        # Other JSON the project keeps in the folder (no "map" object) is not a mood: not listed,
        # read, written over, renamed or deleted.
        other = '{"items": [], "map": "world-1"}'
        self.write("art/moods/items.json", other)
        version = hashlib.sha1(other.encode()).hexdigest()
        _, night = self.request("GET", "/api/mood?name=night")
        _, data = self.request("GET", "/api/moods")
        self.assertEqual(([m["name"] for m in data["moods"]], data["skipped"]),
                         (["night"], ["Bad Name.json", "broken.json", "items.json"]))
        for method, q in [("GET", "name=items"), ("PUT", f"name=items&base={version}"),
                          ("DELETE", f"name=items&base={version}"),
                          ("PUT", f"name=items2&rename_from=items&base={version}")]:
            self.assertError(method, "/api/mood?" + q, 409, None if method == "GET" else {"map": {}}, "is not a mood")
        for q in ("name=items", f"name=items&rename_from=night&base={night['version']}"):  # nor is one made over it
            self.assertError("PUT", "/api/mood?" + q, 409, {"map": {}}, "already a mood called items")
        with open(self.path("art/moods/items.json"), encoding="utf-8") as f:
            self.assertEqual(f.read(), other)
        self.assertEqual(sorted(os.listdir(self.path("art/moods"))),
                         ["Bad Name.json", "broken.json", "items.json", "night.json"])

    def test_room_overlay(self):
        """A synthetic room: the sprite's scene under a parent at (10, 20), so everything shifts by it."""
        stripes = b"".join(px((200, 40, 40) if x % 2 else (40, 40, 200)) for _ in range(4) for x in range(8))
        write_png(self.path("sprites/export/player.png"), 8, 4, stripes)
        self.write("sprites/export/player.tres", '[gd_resource type="SpriteFrames" format=3]\n\n'
                   '[ext_resource type="Texture2D" path="res://sprites/export/player.png" id="1_p"]\n\n'
                   '[sub_resource type="AtlasTexture" id="A0"]\natlas = ExtResource("1_p")\nregion = Rect2(4, 0, 4, 4)\n\n'
                   '[resource]\nanimations = [{\n"frames": [{\n"duration": 1.0,\n"texture": SubResource("A0")\n}],\n'
                   '"loop": true,\n"name": &"walk",\n"speed": 5.0\n}]\n')
        self.write("levels/base-room.tscn",
                   '[gd_scene format=3 uid="uid://basescene1"]\n\n'
                   '[ext_resource type="SpriteFrames" path="res://sprites/export/player.tres" id="1_f"]\n\n'
                   '[node name="Root" type="Node2D"]\n\n'
                   '[node name="Player" type="CharacterBody2D" parent="."]\nposition = Vector2(17, 234)\n\n'
                   '[node name="AnimatedSprite2D" type="AnimatedSprite2D" parent="Player"]\n'
                   'sprite_frames = ExtResource("1_f")\nanimation = &"walk"\n\n'
                   '[node name="Marker2D" type="Marker2D" parent="Player"]\nposition = Vector2(0, 6)\n')
        self.write("scenes/glade.tscn", "\n".join([
            '[gd_scene format=3]', '',
            '[ext_resource type="PackedScene" path="res://levels/base-room.tscn" id="1_b"]',
            '[ext_resource type="PackedScene" path="res://sprites/export/glade.tscn" id="2_g"]',
            '[ext_resource type="Script" path="res://scripts/door.gd" id="3_e"]', '',
            '[sub_resource type="NavigationPolygon" id="N"]',
            'vertices = PackedVector2Array(0, 0, 100, 0, 100, 100)',
            'polygons = Array[PackedInt32Array]([PackedInt32Array(0, 1, 2)])',
            'outlines = Array[PackedVector2Array]([PackedVector2Array(0, 0, 100, 0, 100, 100)])', '',
            '[sub_resource type="RectangleShape2D" id="R"]', 'size = Vector2(20, 10)', '',
            '[sub_resource type="CircleShape2D" id="C"]', 'radius = 5.0', '',
            '[node name="Root" instance=ExtResource("1_b")]', '',
            '[node name="Art" type="Node2D" parent="."]', 'position = Vector2(10, 20)', '',
            '[node name="glade" parent="Art" instance=ExtResource("2_g")]', '',
            '[node name="NavigationRegion2D" type="NavigationRegion2D" parent="."]', 'navigation_polygon = SubResource("N")', '',
            '[node name="Exit to Yard" type="Area2D" parent="."]', 'leads_to = "res://scenes/yard.tscn"', '',
            '[node name="CollisionShape2D" type="CollisionShape2D" parent="Exit to Yard"]',
            'position = Vector2(40, 50)', 'shape = SubResource("R")', '',
            '[node name="Tilted" type="CollisionShape2D" parent="Exit to Yard"]', 'rotation = 0.5', 'shape = SubResource("R")', '',
            '[node name="Arrive from Yard" type="Node2D" parent="."]', 'position = Vector2(30, 40)', '',
            '[node name="From Yard" type="Node2D" parent="."]', 'position = Vector2(1, 2)', '',
            '[node name="Back door" type="Area2D" parent="."]', 'script = ExtResource("3_e")', '',
            '[node name="Rope" type="Area2D" parent="."]', 'item = "rope"', '',
            '[node name="Fox" type="Area2D" parent="."]', 'position = Vector2(100, 100)', 'npc = "fox"', '',
            '[node name="CollisionShape2D" type="CollisionShape2D" parent="Fox"]', 'position = Vector2(0, -5)',
            'shape = SubResource("C")', '']))
        self.assertEqual(self.request("PUT", "/api/sprite?path=sprites/glade.tqsprite",
                                      hero_doc(name="glade", mode="layers", scene=True))[0], 200)
        status, data = self.request("GET", "/api/room-overlay?path=sprites/glade.tqsprite")
        self.assertEqual(status, 200, data)
        self.assertEqual((data["rooms"], data["scene"], data["origin"]),
                         ([{"path": "scenes/glade.tscn", "name": "glade"}], "scenes/glade.tscn", [10, 20]))
        self.assertEqual(data["walkable"], [[[-10, -20], [90, -20], [90, 80]]])
        # What an exit, an entrance and an NPC are comes from the settings: a node with the exit
        # property or the exit script, a name that starts as entrances do, a node with the NPC property.
        exit_ = data["exits"][0]
        self.assertEqual((exit_["label"], exit_["shapes"]), ("yard", [{"kind": "rect", "x": 20, "y": 25, "w": 20, "h": 10}]))
        self.assertEqual([(e["node"], e["label"]) for e in data["exits"]], [("Exit to Yard", "yard"), ("Back door", "?")])
        self.assertEqual(data["skipped"], [{"node": "Exit to Yard/Tilted", "reason": "rotated or scaled"}])
        self.assertEqual(data["entrances"], [{"x": 20, "y": 20, "node": "Arrive from Yard", "label": "Arrive from Yard"}])
        self.assertEqual(data["npcs"], [{"node": "Fox", "label": "fox", "shapes": [{"kind": "circle", "x": 90, "y": 75, "r": 5}]}])
        self.assertEqual(data["pickups"], [], "the settings name no pickups, so none are looked for")
        self.assertEqual(data["spawn"], {"x": 7, "y": 214})
        player = data["player"]
        self.assertEqual((player["w"], player["h"], player["anchor"], player["feet"]), (4, 4, [-2, -2], [0, 6]))
        self.assertEqual(zlib.decompress(base64.b64decode(player["rgba"])),
                         b"".join(stripes[(y * 8 + 4) * 4:(y * 8 + 8) * 4] for y in range(4)), "the frame's region")
        # No room uses hero: nothing to show. The scenes are never written.
        self.assertEqual(self.request("GET", "/api/room-overlay?path=sprites/hero.tqsprite")[1]["rooms"], [])
        self.assertError("GET", "/api/room-overlay?path=sprites/glade.tqsprite&scene=../x.tscn", 400)


class _Links(html.parser.HTMLParser):
    """Every src and href in a page: [(tag, link, the tag's attributes)]."""

    def __init__(self):
        super().__init__()
        self.links = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        self.links += [(tag, attrs[name], attrs) for name in ("src", "href") if attrs.get(name)]


class DocumentationTest(unittest.TestCase):
    """The user documentation in web/documentation/, served as static files at /documentation/."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tq-docs-")
        self.httpd = server.Server(("127.0.0.1", 0), root=make_project(os.path.join(self.tmp, "game")),
                                   recovery_dir=os.path.join(self.tmp, "recovery"))  # the real web/
        self.httpd.RequestHandlerClass.log_message = lambda *a: None
        self.thread = threading.Thread(target=self.httpd.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()
        self.port = self.httpd.server_address[1]

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        del self.httpd.RequestHandlerClass.log_message
        shutil.rmtree(self.tmp, ignore_errors=True)

    def get(self, path):
        """(status, headers, body) without following redirects."""
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            conn.request("GET", path)
            resp = conn.getresponse()
            return resp.status, resp.headers, resp.read()
        finally:
            conn.close()

    def test_documentation(self):
        status, headers, _ = self.get("/documentation")
        self.assertEqual(status, 301)
        self.assertEqual(urllib.parse.urlsplit(headers["Location"]).path, "/documentation/")
        status, headers, body = self.get("/documentation/")
        self.assertEqual((status, headers["Content-Type"]), (200, "text/html"))
        # Every local link resolves.
        parser = _Links()
        parser.feed(body.decode("utf-8"))
        links = [link for link in parser.links if not link[1].startswith("#") and not urllib.parse.urlsplit(link[1]).scheme]
        self.assertIn("docs.js", [value for _, value, _ in links])
        self.assertTrue(any(tag == "img" for tag, _, _ in links), "the page shows screenshots")
        # docs.js builds the keys table from the editor's own key map.
        _, _, script = self.get("/documentation/docs.js")
        imports = re.findall(r"^import .* from '([^']+)';$", script.decode("utf-8"), re.M)
        self.assertIn("../js/shortcuts.js", imports)
        links += [("import", value, {}) for value in imports]
        for tag, value, attrs in links:
            path = urllib.parse.urlsplit(urllib.parse.urljoin("/documentation/", value)).path
            with self.subTest(link=value):
                status, headers, data = self.get(path)
                self.assertEqual(status, 200, path)
                self.assertTrue(data, path)
                if tag == "img":  # a real PNG, with its size written into the page (no layout shift)
                    self.assertEqual(headers["Content-Type"], "image/png")
                    self.assertEqual(png.read_header(data[:64]), (int(attrs.get("width", 0)), int(attrs.get("height", 0))))


class PlainProjectTest(ApiCase):
    """A folder with no settings, no palette and no project.godot: every default, and nothing that
    needs to know the project's scenes."""

    def setUp(self):
        root = tempfile.mkdtemp(prefix="plain-", dir=self.tmp)
        self.state = os.path.join(root + "-state")
        env = mock.patch.dict(os.environ, {"XDG_STATE_HOME": self.state})
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop(project.ENV_RECOVERY, None)
        self.serve(root)

    def test_defaults(self):
        status, data = self.request("GET", "/api/project")
        self.assertEqual(status, 200, data)
        presets = data.pop("presets")
        self.assertEqual(data, {
            "name": os.path.basename(self.root), "root": os.path.realpath(self.root), "godot": False, "config": None,
            "palette": "tumeric-256.gpl", "ramps": {"size": 5, "count": 50}, "sprites_dir": "sprites",
            "export_dir": "sprites/export", "skip_dirs": [".git", ".godot", "addons"], "untitled": {"w": 32, "h": 32},
            "default_preset": "sprite", "rooms": None, "moods": None, "strips": None, "specials": [], "godot_files": True,
            "warnings": []})
        self.assertEqual([(p["id"], p["w"], p["h"], p["export"], p.get("layer")) for p in presets], [
            ("sprite", 32, 32, {"mode": "sprite"}, None), ("character", 64, 64, {"mode": "sprite", "scene": True}, None),
            ("icon", 16, 16, {"mode": "sprite"}, None),
            ("background", 320, 180, {"mode": "layers", "scene": True}, "Background")])
        self.assertTrue(all(p["title"] and p["text"] and p["hint"] for p in presets))
        # The palette bundled with the editor stands in for the project's, wherever one is read:
        # served to the page, snapping an imported image, recoloring a color variant.
        status, data = self.request("GET", "/api/palette")
        self.assertEqual((status, data["path"], len(data["colors"]), data["ramps"]),
                         (200, "tumeric-256.gpl", 256, {"size": 5, "count": 50}))
        self.assertEqual([data["colors"][57][k] for k in "rgb"], list(PAL.colors[57]))
        self.assertError("GET", "/api/palette?path=mine.gpl", 404)
        write_png(self.path("scans/dot.png"), 1, 1, px((1, 2, 3)))
        _, data = self.request("GET", "/api/open?path=scans/dot.png")
        self.assertEqual(tq.frame_image(tq.from_json(data["doc"])[0], 0), px(PAL.colors[PAL.nearest(1, 2, 3)]))
        doc = hero_doc(name="hero")
        doc["layers"][0]["drawings"][0] = tq.to_json(tq.Sprite(4, 3, layers=[tq.Layer("A", [0], [tq.Drawing(
            0, 0, 2, 1, px(PAL.colors[57]) * 2)])]))["layers"][0]["drawings"][0]
        doc["variants"] = [{"name": "blue", "map": {"57": 167}}]
        self.assertEqual(self.request("GET", "/api/new-path?name=Hero")[1], {"path": "sprites/hero.tqsprite"})
        status, data = self.request("PUT", "/api/sprite?path=sprites/hero.tqsprite", doc)
        self.assertEqual((status, data["export"]["error"], data["export"]["warnings"]), (200, None, []))
        with open(self.path("sprites/export/hero@blue.png"), "rb") as f:
            self.assertEqual(png.decode(f.read())[2][:4], px(PAL.colors[167]))
        # Rooms and moods are off: their routes say so, and no storyboard is looked for.
        for method, path in [("GET", "/api/room-scenes"), ("GET", "/api/room-scenes?path=sprites/hero.tqsprite"),
                             ("POST", "/api/add-to-scene?path=sprites/hero.tqsprite&scene=scenes/a.tscn"),
                             ("GET", "/api/room-overlay?path=sprites/hero.tqsprite")]:
            self.assertError(method, path, 404, contains="rooms are not set up in tumeric-sprite.json")
        for method, path, body in [("GET", "/api/moods", None), ("GET", "/api/mood?name=dusk", None),
                                   ("PUT", "/api/mood?name=dusk", {"map": {}}), ("DELETE", "/api/mood?name=dusk", {})]:
            self.assertError(method, path, 404, body, contains="moods are not set up in tumeric-sprite.json")
        self.assertEqual(self.request("GET", "/api/storyboard-rooms"), (200, {"found": False, "rooms": []}))
        # Unsaved work goes to the user's state folder: never into the project or the editor's own.
        self.assertEqual(self.request("POST", "/api/recovery?path=sprites/hero.tqsprite", hero_doc())[0], 200)
        self.assertEqual(len(os.listdir(os.path.join(self.state, "tumeric-sprite", "recovery"))), 1)
        self.assertEqual(sorted(os.listdir(self.root)), ["scans", "sprites"])


class StartupTest(unittest.TestCase):
    """server.py as a program: which project it opens, start-up text, quiet /api/ logging."""

    def test_main(self):
        tmp = tempfile.mkdtemp(prefix="tq-server-main-")
        own = sorted(os.listdir(EDITOR_DIR))
        try:
            root = make_project(os.path.join(tmp, "game"), dict(SETTINGS, speling="x"))
            os.makedirs(os.path.join(tmp, "other"))
            with socket.socket() as s:
                s.bind(("127.0.0.1", 0))
                port = s.getsockname()[1]
            # --project goes before $TUMERIC_SPRITE_PROJECT, and both before the folder it starts in.
            env = dict(os.environ, TUMERIC_SPRITE_PROJECT=os.path.join(tmp, "other"),
                       TUMERIC_SPRITE_RECOVERY=os.path.join(tmp, "rec"),
                       PYTHONUNBUFFERED="1", PYTHONDONTWRITEBYTECODE="1")
            proc = subprocess.Popen([sys.executable, os.path.join(EDITOR_DIR, "server.py"), "--port", str(port),
                                     "--project", root], cwd=tmp, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                url = "http://127.0.0.1:%d" % port
                deadline = time.monotonic() + 15
                while True:
                    try:
                        with urllib.request.urlopen(url + "/api/files", timeout=2) as r:
                            files = json.load(r)
                        break
                    except (urllib.error.URLError, ConnectionError):
                        self.assertLess(time.monotonic(), deadline, "server did not start")
                        time.sleep(0.05)
                self.assertEqual(files["root"], os.path.realpath(root))
                with self.assertRaises(urllib.error.HTTPError) as cm:
                    urllib.request.urlopen(url + "/api/open?path=../x.tqsprite", timeout=5)
                cm.exception.close()
                req = urllib.request.Request(url + "/api/recovery?path=sprites/hero.tqsprite", method="POST",
                                             data=json.dumps(hero_doc()).encode(),
                                             headers={"Content-Type": "application/json"})
                urllib.request.urlopen(req, timeout=5).close()
            finally:
                proc.terminate()
                out, err = proc.communicate(timeout=10)
            out, err = out.decode(), err.decode()
            self.assertIn(f"Tumeric Sprite: http://127.0.0.1:{port}/", out)
            self.assertIn(f"Documentation:  http://127.0.0.1:{port}/documentation/", out)
            self.assertIn(f"Project:        {os.path.realpath(root)} (tumeric-sprite.json)", out)
            self.assertIn("Ctrl+C", out)
            self.assertIn("Warning: tumeric-sprite.json: unknown key 'speling' ignored", err)
            self.assertNotIn("GET /api/files", err)  # quiet for successful API calls
            self.assertIn("/api/open?path=../x.tqsprite", err)  # failures are logged with the reason
            self.assertIn("must not contain '..'", err)
            self.assertEqual(len(os.listdir(os.path.join(tmp, "rec"))), 1)  # $TUMERIC_SPRITE_RECOVERY
            self.assertEqual(sorted(os.listdir(EDITOR_DIR)), own, "nothing is written into the editor's folder")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


    def test_main_refuses_a_project_it_cannot_work_in(self):
        """Settings that cannot be read, the editor's own folder, a folder that is not there: a
        message that says which, and no server."""
        tmp = tempfile.mkdtemp(prefix="tq-server-main-")
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        root = make_project(os.path.join(tmp, "game"))
        with open(os.path.join(root, project.CONFIG), "w", encoding="utf-8") as f:
            f.write('{"skip_dirs": ["storyboard"')

        def refusal(*args, tool=EDITOR_DIR):
            with mock.patch("sys.argv", ["server.py", "--port", "0", *args]), \
                    mock.patch.object(project, "TOOL_DIR", tool), self.assertRaises(SystemExit) as cm:
                server.main()
            return str(cm.exception.code)

        said = refusal("--project", root)
        config = os.path.join(os.path.realpath(root), project.CONFIG)
        self.assertTrue(said.startswith(f"Cannot read the project's settings, {config}: "), said)
        said = refusal("--project", os.path.join(root, "sprites"), tool=root)
        self.assertIn("is the editor's own folder, or a folder in it, which is never a project", said)
        self.assertIn("pass --project DIR", said)
        missing = os.path.join(tmp, "nope")
        self.assertEqual(refusal("--project", missing), f"Cannot open the project {missing}: there is no such folder")


if __name__ == "__main__":
    unittest.main()
