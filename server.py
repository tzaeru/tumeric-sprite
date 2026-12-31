#!/usr/bin/env python3
"""Tumeric Sprite: the pixel editor's server.

Serves the editor in web/ and a small JSON API that opens, saves and exports sprites in one project,
a folder that is usually a Godot project. Standard library only; needs Python 3.8 or newer.

    python3 server.py                    # http://127.0.0.1:8766
    python3 server.py --project DIR      # the project to work in
    python3 server.py --port 9000
    python3 server.py --open             # also open a browser tab

The project is --project, else $TUMERIC_SPRITE_PROJECT, else the nearest folder at or above the
current one that holds tumeric-sprite.json or project.godot, else the nearest such folder at or above
the editor's own, else the current folder. Its settings are tumeric-sprite.json in its root, all
optional (spritelib/project.py lists them).

Unsaved work is copied every few seconds to a folder outside the project and the editor
($TUMERIC_SPRITE_RECOVERY, else tumeric-sprite/recovery in $XDG_STATE_HOME or ~/.local/state).
User documentation: /documentation/ (web/documentation/); the file format and the code: CLAUDE.md.
"""
import argparse
import errno
import hashlib
import json
import os
import re
import sys
import threading
import traceback
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from spritelib import aseprite, godot, gpl, images, moods, overlay, png, project, scenes, strips, tqsprite

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(HERE, "web")
SPRITE_EXTS = (".tqsprite",)
ASEPRITE_EXTS = aseprite.EXTENSIONS
PNG_EXTS = images.PNG_EXTENSIONS
MAX_BODY = 64 * 1024 * 1024
PNG_HEAD = 64 * 1024  # enough of a PNG for its header and the text chunks the export writes first
THUMB_CACHE = 512  # thumbnails kept in memory


class ApiError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.extra = extra  # more fields for the error response


class Blob:
    """A non-JSON API response."""

    def __init__(self, body, ctype):
        self.body = body
        self.ctype = ctype


def _mtime(path):
    return int(os.stat(path).st_mtime * 1000)  # milliseconds, ready for JS Date


def _read(path):
    """The file's bytes, or None if it does not exist."""
    try:
        with open(path, "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None


def _version(data):
    """What GET /api/open and PUT /api/sprite report as `version`: sha1 of the file, None if missing."""
    return None if data is None else hashlib.sha1(data).hexdigest()


def _export_dir(data):
    """export.dir of saved .tqsprite bytes, or None."""
    try:
        d = json.loads(data)["export"]["dir"]
    except (TypeError, KeyError, ValueError, RecursionError):
        return None
    return d if isinstance(d, str) else None


class Project:
    """File operations on one project; every path argument is project-relative. What differs from
    project to project is in its settings (tumeric-sprite.json, see spritelib/project.py).
    project.ProjectError for a folder that cannot be a project (no such folder, the editor's own)
    and for a settings file that cannot be read: there is no Project then, and no server."""

    def __init__(self, root, recovery_dir=None):
        project.check_root(root)
        self.root = os.path.realpath(root)
        self._recovery_dir = recovery_dir  # None: where the settings say
        self._warned = []  # the settings warnings printed last
        self.lock = threading.Lock()  # one writer at a time: saves, exports, recovery
        self.thumbs = tqsprite.FileCache(THUMB_CACHE)  # PNG bytes
        self.png_info = tqsprite.FileCache(4096)
        self.settings  # read once now: prints what the file gets wrong, or stops the start

    @property
    def settings(self):
        """The project's settings as tumeric-sprite.json has them now (within a request: as they
        were when it began, see Handler._api); what the file gets wrong is printed when it is first
        seen (at start-up), and again when that changes. ProjectError for a file that cannot be read."""
        settings = project.load(self.root)
        if settings.warnings != self._warned:
            self._warned = settings.warnings
            for warning in settings.warnings:
                print(f"Warning: {warning}", file=sys.stderr, flush=True)
        return settings

    @property
    def recovery_dir(self):
        """Where the unsaved work the editor posts every few seconds is kept (and in `replaced`,
        the pictures that strips took the place of)."""
        return self._recovery_dir or self.settings.recovery_path()

    def project_json(self):
        return self.settings.to_json()

    def rooms(self):
        """The project's `rooms` settings; 404 for a project without rooms."""
        rooms = self.settings.rooms
        if rooms is None:
            raise ApiError(404, f"rooms are not set up in {project.CONFIG}")
        return rooms

    # ------------------------------------------------------------ paths

    def resolve(self, rel, exts=None, what="path"):
        """Absolute path for a project-relative one; ApiError(400) for anything suspicious."""
        if not rel:
            raise ApiError(400, f"missing '{what}'")
        if "\\" in rel or "\0" in rel or rel.startswith("/") or re.match(r"^[A-Za-z]:", rel):
            raise ApiError(400, f"{what} must be relative to the project with forward slashes: {rel}")
        parts = rel.split("/")
        if any(p in ("", ".", "..") for p in parts):
            raise ApiError(400, f"{what} must not contain '..', '.' or empty parts: {rel}")
        skip = self.settings.skip
        problem = tqsprite.path_problem(rel, skip)
        if problem:
            raise ApiError(400, f"{what} {problem}: {rel}")
        if exts is not None and not rel.lower().endswith(exts):
            raise ApiError(400, f"{what} must end with {' or '.join(exts)}: {rel}")
        full = os.path.realpath(os.path.join(self.root, *parts))
        if not full.startswith(self.root + os.sep):
            raise ApiError(400, f"{what} is outside the project: {rel}")
        problem = tqsprite.path_problem(self.rel(full), skip)  # again, with symlinks resolved
        if problem:
            raise ApiError(400, f"{what} {problem}: {rel}")
        if exts is not None and not full.lower().endswith(exts):
            raise ApiError(400, f"{what} is a link to another kind of file: {rel}")
        return full

    def rel(self, full):
        return os.path.relpath(full, self.root).replace(os.sep, "/")

    def palette(self, rel=None):
        """The palette at rel (default: the project's). Without a file of the default palette's
        name in the project, the palette bundled with the editor stands in."""
        rel = rel or self.settings.palette
        full = project.palette_path(self.resolve(rel, (".gpl",)), rel)
        try:
            return gpl.load_gpl(full)
        except FileNotFoundError:
            raise ApiError(404, f"palette {rel} not found in {self.root}") from None
        except ValueError as e:  # also bad UTF-8
            raise ApiError(400, f"{rel}: {e}") from None

    # ------------------------------------------------------------ endpoints

    def files(self):
        out = []
        settings = self.settings
        for full in tqsprite.project_files(self.root, SPRITE_EXTS + ASEPRITE_EXTS + PNG_EXTS, settings.skip):
            low, rel = full.lower(), self.rel(full)
            try:
                st = os.stat(full)
            except OSError:
                continue
            kind = ("tqsprite" if low.endswith(SPRITE_EXTS) else
                    "aseprite" if low.endswith(ASEPRITE_EXTS) else "png")
            strip = self.strip_name(rel) if kind == "png" else None
            if strip and strip[2] and strips.color_file(full):
                continue  # a glow: it opens with its picture
            sibling = os.path.join(os.path.dirname(full), strip[0] + ".tqsprite") if strip else \
                os.path.splitext(full)[0] + ".tqsprite"
            entry = {"path": rel, "kind": kind, "size": st.st_size, "mtime": int(st.st_mtime * 1000),
                     "native": self.rel(sibling) if kind != "tqsprite" and os.path.isfile(sibling) else None}
            if kind == "png":
                real = os.path.realpath(full)  # it is read below: never outside the project
                if (rel.casefold().startswith(settings.open_skip_png) or not os.path.isfile(real)
                        or not real.startswith(self.root + os.sep)
                        or tqsprite.path_problem(self.rel(real), settings.skip)):
                    continue
                info = self.png_file_info(full, st)
                if info["ours"] and (not strip or self.strip_sprite(rel)):
                    continue  # a file the export wrote
                entry["width"], entry["height"] = info["width"], info["height"]
                if strip:  # the size of a frame, as for a sprite
                    entry["frames"], entry["width"] = strip[1], info["width"] // strip[1]
            out.append(entry)
        out.sort(key=lambda f: f["path"])
        return {"root": self.root, "files": out}

    def png_file_info(self, full, st=None):
        """{"ours": exported by this editor, "source", "width", "height"} from the start of a PNG
        (None sizes when it is not a PNG). Cached by path, mtime and size."""
        return self.png_info.get(full, lambda: _png_info(full), st)

    def palette_json(self, rel):
        """The palette at rel, or the project's; "ramps" (settings) only for the project's own."""
        settings = self.settings
        rel = rel or settings.palette
        pal = self.palette(rel)
        colors = [{"r": r, "g": g, "b": b, "name": n} for (r, g, b), n in zip(pal.colors, pal.names)]
        return {"path": rel, "name": pal.name, "colors": colors,
                "ramps": settings.ramps if rel == settings.palette else None}

    def strip_name(self, rel):
        """(name, frames, whether it is the glow) of a PNG that is a strip of the game (in a project
        with strips), or None."""
        return strips.parse_name(rel.rsplit("/", 1)[-1]) if self.settings.strips else None

    def strip_sprite(self, rel):
        """The .tqsprite that the strip at rel belongs to: the one of its name beside it, else the
        one it says it was exported from. None without one."""
        folder, _, base = rel.rpartition("/")
        beside = (folder + "/" if folder else "") + strips.parse_name(base)[0] + ".tqsprite"
        full = self.resolve(rel, PNG_EXTS)
        source = os.path.isfile(full) and self.png_file_info(full)["source"] or ""
        for name in (beside, source[6:] if source.startswith("res://") else None):
            try:
                if name and os.path.isfile(self.resolve(name, SPRITE_EXTS)):
                    return name
            except ApiError:  # a folder that is off limits by now
                pass
        return None

    def open(self, rel, picture=False, snap=False):
        """A file as a document. A strip of a project with strips opens its .tqsprite when it has one
        (`strip`: {"path": rel, "differs": whether the game's files show something else than that
        sprite makes}); picture: the strip itself. `unlike`: what a strip has that the palette has
        not (strips.read), left as it is, or with snap made palette colors."""
        strip = self.strip_name(rel) if rel else None
        if strip and not picture:
            sprite_rel = self.strip_sprite(rel)
            if sprite_rel:
                full = self.resolve(sprite_rel, SPRITE_EXTS)
                differs = not strips.shows_sprite(self.load(full, sprite_rel)[0], full, self.root)
                return dict(self.open(sprite_rel), strip={"path": rel, "differs": differs})
        full = self.resolve(rel, SPRITE_EXTS + ASEPRITE_EXTS + PNG_EXTS)
        native = rel.lower().endswith(SPRITE_EXTS)
        moved = None
        if strip:
            found = strips.color_file(full)
            if not found and strip[2] and os.path.isfile(full):
                raise ApiError(404, f"{rel} is the glow of a picture that is not there")
            if found and found != full:  # that of a glow, or one that has another number of frames by now
                if not strip[2]:
                    moved = f"{rel} is not there; {os.path.basename(found)} is the strip of that name"
                full, rel = self.resolve(self.rel(found), PNG_EXTS), self.rel(found)
        if not os.path.isfile(full):
            # A sprite that crashed before its first save still has its recovery copy.
            raise ApiError(404, f"{rel} not found", recovery=self.recovery_info(rel) if native else None)
        if native:
            sprite, warnings, version = self.load(full, rel)
            save_rel, imported_from, exists, unlike = rel, None, True, None
        else:
            settings, unlike = self.settings, None
            try:
                if strip:
                    sprite, warnings, unlike = strips.read(full, self.palette(), snap, settings.duration(strip[0]))
                    warnings += [moved] if moved else []
                elif rel.lower().endswith(PNG_EXTS):
                    sprite, warnings = self.import_png(full, rel)
                else:
                    sprite, warnings = aseprite.read(full, self.palette())
            except tqsprite.SpriteError as e:
                raise ApiError(400, f"could not import {rel}: {e}") from None
            settings.place_new(sprite, rel.rpartition("/")[0] if strip else None)
            save_rel = (rel[:-len(rel.rsplit("/", 1)[-1])] + strip[0] if strip else os.path.splitext(rel)[0]) + ".tqsprite"
            imported_from = rel
            version = _version(_read(self.resolve(save_rel, SPRITE_EXTS)))
            exists = version is not None
            if exists:
                warnings.append(f"{save_rel} already exists; saving replaces it with this import")
        tqsprite.normalize(sprite)
        return {"path": save_rel, "doc": tqsprite.to_json(sprite), "warnings": warnings,
                "importedFrom": imported_from, "recovery": self.recovery_info(save_rel), "exists": exists,
                "version": version, "strip": None, "unlike": unlike}

    def import_png(self, full, rel):
        """(Sprite, warnings) of a PNG opened as a new sprite. A sheet the export wrote is refused:
        its sprite is the one to open."""
        info = self.png_file_info(full)
        if info["ours"]:
            source = info["source"] or ""
            source = source[6:] if source.startswith("res://") else source
            raise ApiError(400, f"{rel} is a game file the sprite editor exported"
                           + (f" from {source}; open {source} instead" if source else "")
                           + " (saving that sprite writes this file again)")
        return images.read_png(full, self.palette())

    def thumb(self, rel):
        """PNG bytes of frame 0 (the exported layers; a PNG that is no strip as it is), scaled down to at most
        images.THUMB_MAX pixels on the longest side. Cached by path, mtime and size."""
        full = self.resolve(rel, SPRITE_EXTS + ASEPRITE_EXTS + PNG_EXTS)
        try:
            st = os.stat(full)
        except FileNotFoundError:
            raise ApiError(404, f"{rel} not found") from None
        if not os.path.isfile(full):
            raise ApiError(400, f"{rel} is not a file")
        return Blob(self.thumbs.get(full, lambda: self._thumb(full, rel), st), "image/png")

    def _thumb(self, full, rel):
        low = rel.lower()
        try:
            if self.strip_name(rel):
                width, height, rgba = strips.first_frame(full)
            elif low.endswith(PNG_EXTS):
                with open(full, "rb") as f:
                    width, height, rgba = images.decode_png(f.read(), rel)
            else:
                if low.endswith(SPRITE_EXTS):
                    sprite = self.load(full, rel)[0]
                else:
                    sprite = aseprite.read(full, self.palette())[0]
                width, height, rgba = sprite.width, sprite.height, tqsprite.frame_image(sprite, 0)
        except tqsprite.SpriteError as e:
            raise ApiError(400, f"no preview for {rel}: {e}") from None
        return png.encode_rgba(*images.thumbnail(width, height, rgba))

    def storyboard_rooms(self):
        """The rooms planned in the project's storyboard (the file `rooms.storyboard` in the settings
        names, which also check its path; read only) with the sprite name that lines up with each
        room's scene, and the sprites that already use it. Not found in a project without rooms or
        without a storyboard."""
        rooms = self.settings.rooms
        name = rooms["storyboard"] if rooms else None
        if not name:
            return {"found": False, "rooms": []}
        try:
            with open(os.path.join(self.root, *name.split("/")), encoding="utf-8") as f:
                board = json.load(f)
        except FileNotFoundError:
            return {"found": False, "rooms": []}
        except (OSError, ValueError, RecursionError) as e:
            return {"found": True, "rooms": [], "error": f"could not read {name}: {e}"}
        if not isinstance(board, dict):
            return {"found": True, "rooms": [], "error": f"{name} is not a storyboard"}

        def items(key):  # hand-edited files can hold anything: only objects in a list count
            return [x for x in board[key] if isinstance(x, dict)] if isinstance(board.get(key), list) else []

        def text(item, key):
            return item[key] if isinstance(item.get(key), str) else ""

        acts = {text(a, "id"): text(a, "title") for a in items("acts")}
        sprites = {}  # slugified stem -> source files
        for f in self.files()["files"]:
            if f["kind"] != "png":
                stem = os.path.splitext(f["path"].rsplit("/", 1)[-1])[0]
                sprites.setdefault(tqsprite.slugify(stem, ""), []).append(f["path"])
        rooms = []
        for s in items("scenes"):
            if s.get("kind") != "room":
                continue
            title, scene = text(s, "title"), text(s, "godotScene").strip()
            scene = scene[6:] if scene.startswith("res://") else scene
            stem = os.path.splitext(scene.rsplit("/", 1)[-1])[0] if scene else ""
            name = tqsprite.slugify(stem or title, "room")
            rooms.append({"id": s.get("id"), "title": title or name, "status": text(s, "status"),
                          "act": acts.get(text(s, "act")) or None, "godotScene": scene or None,
                          "name": name, "sprites": sprites.get(name, [])})
        return {"found": True, "rooms": rooms}

    def load(self, full, rel):
        """(Sprite, warnings, version) of a saved .tqsprite."""
        with open(full, "rb") as f:
            data = f.read()
        try:
            return (*tqsprite.parse(data.decode("utf-8")), _version(data))
        except ValueError as e:  # bad UTF-8, JSON or document
            raise ApiError(400, f"{rel}: {e}") from None

    def save(self, rel, obj, base=None, rename_from=None):
        """Write the sprite; with `base` (a version from open or an earlier save) only if the file on
        disk is still that version. With `rename_from` (Save as… that renames) `base` is the version
        of that file, which is deleted: see _rename()."""
        full = self.resolve(rel, SPRITE_EXTS)
        if os.path.isdir(full):
            raise ApiError(400, f"{rel} is a folder")
        old_full = self.resolve(rename_from, SPRITE_EXTS, what="rename_from") if rename_from else None
        sprite, warnings = tqsprite.from_json(obj)
        with self.lock:
            if old_full:
                return self._rename(rel, full, rename_from, old_full, sprite, warnings, base)
            old = _read(full)
            if base and _version(old) != base:
                raise ApiError(409, f"{rel} was changed on disk since it was opened or saved here",
                               version=_version(old))
            data = tqsprite.dumps(sprite).encode("utf-8")  # normalizes the sprite, as the export needs
            tqsprite.atomic_write(full, data)
            self._remove_recovery(rel)
            exported = self._export(sprite, full, _export_dir(old)) if sprite.export["auto"] else None
        return {"ok": True, "path": rel, "warnings": warnings, "export": exported, "version": _version(data)}

    def _rename(self, rel, full, old_rel, old_full, sprite, warnings, base):
        """save() under a new name that deletes old_rel (with self.lock held). rel is overwritten
        like any save. The export takes over the old sprite's files that it writes again (same
        export name: they keep their UIDs); of the others, those nothing uses are deleted (with
        the old room's folder, once it is empty), once the export has run without error. Adds
        `renamed`: {"from", "deleted": [res], "kept": [{file, reason, used_by}], "note"?}."""
        if old_full == full:
            raise ApiError(400, f"rename_from is the file being saved: {old_rel}")
        if os.path.isdir(old_full):
            raise ApiError(400, f"{old_rel} is a folder")
        old = _read(old_full)
        if old is None:
            raise ApiError(404, f"{old_rel} not found")
        if base and _version(old) != base:
            raise ApiError(409, f"{old_rel} was changed on disk since it was opened or saved here",
                           version=_version(old))
        old_sprite = self.load(old_full, old_rel)[0]
        data = tqsprite.dumps(sprite).encode("utf-8")
        tqsprite.atomic_write(full, data)
        os.unlink(os.path.join(self.root, *old_rel.split("/")))  # a symlink itself, not its target
        self._remove_recovery(rel)
        self._remove_recovery(old_rel)
        renamed = {"from": old_rel, "deleted": [], "kept": []}
        exported = None
        if sprite.export["auto"]:
            exported = self._export(sprite, full, old_sprite.export["dir"], renamed_from=old_full)
        if exported is None:
            renamed["note"] = "Export on save is off, so the old game files were left as they are."
        elif exported["error"]:
            renamed["note"] = "The export failed, so the old game files were left as they are."
        elif exported.get("foreign"):
            renamed["note"] = "The game files of the new name are not this sprite's yet, so the old ones were left as they are."
        else:
            keep = scenes.output_paths(sprite, full, self.root)[2]
            renamed.update(scenes.delete_stale(scenes.Outputs(old_sprite, old_full, self.root).retire(keep)))
        return {"ok": True, "path": rel, "warnings": warnings, "export": exported, "version": _version(data),
                "renamed": renamed}

    def export(self, rel, regenerate=None, replace=False):
        """Export the saved sprite; regenerate: a res path of an output edited in Godot to
        overwrite anyway (it keeps its UID); replace: strips may take the place of PNGs that this
        sprite did not make (the user has agreed)."""
        full = self.resolve(rel, SPRITE_EXTS)
        with self.lock:  # a save must not slip in between reading the file and writing its export
            sprite = self._saved(full, rel)
            return self._export(sprite, full, regenerate=[regenerate] if regenerate else (), replace=replace)

    def _saved(self, full, rel):
        if not os.path.isfile(full):
            raise ApiError(404, f"{rel} not found; save it first")
        return self.load(full, rel)[0]

    def _export(self, sprite, full, previous_dir=None, regenerate=(), renamed_from=None, replace=False):
        """The export result as JSON, with `usage_problems`: what the new files break in scenes."""
        try:
            if sprite.export["mode"] == strips.MODE:
                return dict(strips.export(sprite, full, self.root, previous_dir, replace, renamed_from,
                                          os.path.join(self.recovery_dir, "replaced")), usage_problems=[])
            result = godot.export(sprite, full, self.root, previous_dir, regenerate, renamed_from).to_json()
        except godot.ExportError as e:
            error = str(e)
        except OSError as e:
            error = f"could not write the export: {e}"
        except Exception as e:
            _log_exception("exporting " + self.rel(full))
            error = f"export failed: {e}"
        else:
            try:
                outputs = scenes.Outputs(sprite, full, self.root, [previous_dir] if previous_dir else ())
                result["usage_problems"] = scenes.problems(outputs, scenes.usage(outputs))
            except Exception:  # a scene that cannot be read must not fail the export
                _log_exception("looking for scenes that use " + self.rel(full))
                result["usage_problems"] = []
            return result
        return {"files": [], "warnings": [], "error": error, "stale": [], "edited": [], "usage_problems": []}

    # ------------------------------------------------------------ Godot scenes

    def _outputs(self, rel):
        full = self.resolve(rel, SPRITE_EXTS)
        return scenes.Outputs(self._saved(full, rel), full, self.root)

    def usage(self, rel):
        """Where the saved sprite's game files are used: {"usage": [...], "problems": [...],
        "files": [current res paths], "stale": [res paths], "animations": [...], "error": text or None}."""
        outputs = self._outputs(rel)
        uses = scenes.usage(outputs)
        return {"usage": uses, "problems": scenes.problems(outputs, uses), "files": list(outputs.current),
                "stale": list(outputs.stale), "animations": outputs.animations, "error": outputs.error}

    def delete_stale(self, rel, raw):
        """Delete the sprite's stale outputs that nothing uses (all, or body {"files": [res]})."""
        body = _json(raw) if raw else {}
        files = body.get("files") if isinstance(body, dict) else None
        if files is not None and not (isinstance(files, list) and all(isinstance(f, str) for f in files)):
            raise ApiError(400, "files must be a list of res:// paths")
        full = self.resolve(rel, SPRITE_EXTS)
        with self.lock:
            sprite = self._saved(full, rel)
            outputs = scenes.Outputs(sprite, full, self.root, _dirs_of(files))
            return scenes.delete_stale(outputs, files)

    def room_scenes(self, rel=None):
        """Scenes that inherit the project's base scene: {"rooms": [{path, res, name, title,
        has: {res: bool}}], "files": [the sprite's .tscn outputs], "light": the sprite's light mask
        when a room's root can take it, "base": the base scene}."""
        base = self.rooms()["base_scene"]
        outputs = self._outputs(rel) if rel else None
        titles = {r["godotScene"]: r["title"] for r in self.storyboard_rooms()["rooms"] if r["godotScene"]}
        rooms = scenes.rooms(self.root)
        for r in rooms:
            r["title"] = titles.get(r["path"])
            r["has"] = scenes.room_status(self.root, r["path"], outputs) if outputs else {}
        files = [f for f, _, _ in scenes.scene_files(outputs)] if outputs else []
        light = scenes.room_light(self.root, outputs) if outputs else None
        return {"rooms": rooms, "files": files, "light": light[0] if light else None, "base": base}

    def add_to_scene(self, rel, scene):
        """Insert the room sprite's scenes into a room scene (additive; see spritelib/scenes.py)."""
        self.rooms()
        full = self.resolve(rel, SPRITE_EXTS)
        room = self.resolve(scene, (".tscn",), what="scene")
        with self.lock:
            sprite = self._saved(full, rel)
            if sprite.export["mode"] != "layers":
                raise ApiError(400, "only a room sprite (export mode “each layer separately”) can be added to a "
                               "room scene")
            if not os.path.isfile(room):
                raise ApiError(404, f"{scene} not found")
            outputs = scenes.Outputs(sprite, full, self.root)
            try:
                result = scenes.add_to_room(self.root, room, outputs)
            except scenes.SceneError as e:
                raise ApiError(409 if "already has" in str(e) else 400, str(e)) from None
        return {"ok": True, "scene": scene, **result}

    def room_overlay(self, rel, scene=None):
        """What the room scene that uses the saved sprite holds, in the sprite's canvas coordinates
        (spritelib/overlay.py): walkable area, exits, entrances, NPCs, pickups, obstacles, the
        spawn and the player's first frame. scene: which room, when several use the sprite."""
        self.rooms()
        full = self.resolve(rel, SPRITE_EXTS)
        if scene is not None:
            self.resolve(scene, (".tscn",), what="scene")
        sprite = self._saved(full, rel)
        return overlay.room_overlay(self.root, sprite, scenes.Outputs(sprite, full, self.root), scene)

    def save_aseprite(self, rel, obj):
        """Write an .aseprite copy. Never replaces a file: .aseprite files are hand-made art."""
        full = self.resolve(rel, ASEPRITE_EXTS)
        sprite, warnings = tqsprite.from_json(obj)
        palette = self.palette()
        with self.lock:
            if os.path.lexists(full):
                stem, ext = os.path.splitext(rel)
                stem = re.sub(r"-copy(-\d+)?$", "", stem) + "-copy"
                suggested, n = stem + ext, 1
                while os.path.lexists(self.resolve(suggested)):
                    n += 1
                    suggested = f"{stem}-{n}{ext}"
                raise ApiError(409, f"{rel} already exists; Aseprite files are never overwritten — choose a "
                               "new name", suggested=suggested)
            warnings += aseprite.write(tqsprite.normalize(sprite), full, palette)
        return {"ok": True, "path": rel, "warnings": warnings}

    def new_path(self, name, folder, exact=False):
        """{"path"}: the .tqsprite path for a name in a folder, numbered until neither it nor an
        .aseprite of that name exists. exact (Save as…): the path itself, and {"exists"}."""
        folder = (folder or self.settings.sprites_dir).strip("/")
        self.resolve(folder, what="dir")
        slug = tqsprite.slugify(name or "", "sprite")
        if exact:
            rel = f"{folder}/{slug}.tqsprite"
            return {"path": rel, "exists": os.path.isfile(self.resolve(rel, SPRITE_EXTS))}
        n = 1
        while True:
            stem = f"{folder}/{slug}" + (f"-{n}" if n > 1 else "")
            if not any(os.path.exists(self.resolve(stem + ext)) for ext in SPRITE_EXTS + ASEPRITE_EXTS):
                return {"path": stem + ".tqsprite"}
            n += 1

    # ------------------------------------------------------------ recovery

    def recovery_path(self, rel):
        full = self.resolve(rel, SPRITE_EXTS)
        key = hashlib.sha1(full.encode("utf-8")).hexdigest()[:10]
        return os.path.join(self.recovery_dir, f"{tqsprite.slugify(rel, 'sprite')[:100]}-{key}.json")

    def recovery_info(self, rel):
        path = self.recovery_path(rel)
        return {"mtime": _mtime(path)} if os.path.isfile(path) else None

    def get_recovery(self, rel):
        try:
            with open(self.recovery_path(rel), "rb") as f:
                return Blob(f.read(), "application/json; charset=utf-8")
        except FileNotFoundError:
            raise ApiError(404, f"no recovery copy for {rel}") from None

    def put_recovery(self, rel, raw):
        path = self.recovery_path(rel)
        if not isinstance(_json(raw), dict):
            raise ApiError(400, "body must be a sprite document")
        with self.lock:
            tqsprite.atomic_write(path, raw)
        return {"ok": True, "path": rel, "mtime": _mtime(path)}

    # ------------------------------------------------------------ the project's moods

    def _moods_dir(self):
        """(the moods folder, its name in the project): the folder the settings name (`moods.dir`),
        checked like any project path (it need not exist yet). 404 for a project without moods."""
        moods_cfg = self.settings.moods
        if moods_cfg is None:
            raise ApiError(404, f"moods are not set up in {project.CONFIG}")
        label = moods_cfg["dir"]
        return os.path.dirname(self.resolve(label + "/x.json", (".json",), what="moods folder")), label

    def _mood_call(self, fn, where, *args):
        try:
            return fn(*where, *args)
        except moods.MoodError as e:
            raise ApiError(e.status, str(e)) from None

    def moods(self):
        return self._mood_call(moods.listing, self._moods_dir())

    def mood(self, name):
        return self._mood_call(moods.read, self._moods_dir(), name)

    def put_mood(self, name, raw, base=None, rename_from=None):
        where = self._moods_dir()
        body = _json(raw)
        if not isinstance(body, dict) or "map" not in body:
            raise ApiError(400, 'body must be {"map": {"#rrggbb": "#rrggbb", ...}}')
        with self.lock:
            return self._mood_call(moods.write, where, name, body["map"], base or None, rename_from or None)

    def delete_mood(self, name, base):
        where = self._moods_dir()
        if not base:
            raise ApiError(400, "missing 'base': the version of the mood being deleted")
        with self.lock:
            return self._mood_call(moods.delete, where, name, base)

    # ------------------------------------------------------------ the project's special values

    def put_special(self, key, raw):
        """Defines a kind of special value (project.special_kind) in the project's settings file, in the
        place of the one called key. {"specials": every kind now}."""
        with self.lock:
            try:
                project.put_special(self.root, _json(raw), key or None)
            except ValueError as e:
                raise ApiError(400, str(e)) from None
            return {"specials": self._specials_now()}

    def delete_special(self, key):
        with self.lock:
            project.delete_special(self.root, key)
            return {"specials": self._specials_now()}

    def _specials_now(self):
        """The kinds in the file that was just written (a request's settings are those from before)."""
        with project.pinned(None):
            return project.load(self.root).specials

    def delete_recovery(self, rel):
        with self.lock:
            return {"ok": True, "deleted": self._remove_recovery(rel)}

    def _remove_recovery(self, rel):
        try:
            os.unlink(self.recovery_path(rel))
            return True
        except FileNotFoundError:
            return False


def _png_info(full):
    info = {"ours": False, "source": None, "width": None, "height": None}
    try:
        with open(full, "rb") as f:
            head = f.read(PNG_HEAD)
        text = png.read_text(head)
        info["ours"] = text.get("Software") == godot.GENERATOR
        info["source"] = text.get("Source")
        info["width"], info["height"] = png.read_header(head)
    except (OSError, ValueError):
        pass
    return info


def _dirs_of(files):
    """Project-relative folders of res paths (to look for stale outputs there too)."""
    return list(dict.fromkeys(f[6:].rsplit("/", 1)[0] for f in files or ()
                              if f.startswith("res://") and "/" in f[6:]))


def _log_exception(what):
    print(f"error while {what}:", file=sys.stderr)
    traceback.print_exc()


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, root=None, web_dir=WEB_DIR, recovery_dir=None):
        """root: the project (default: project.server_root()); recovery_dir: instead of the
        settings' (tests)."""
        self.project = Project(root or project.server_root(), recovery_dir)
        self.web_dir = web_dir
        super().__init__(address, Handler)
        # Host headers the API answers: a page on any other name (DNS rebinding) gets nothing.
        host, port = address[0], self.server_address[1]
        names = {"127.0.0.1", "localhost", host}
        self.api_hosts = {f"{n}:{port}".lower() for n in names}


class Handler(SimpleHTTPRequestHandler):
    # Firefox refuses ES modules served with the wrong type; do not rely on /etc/mime.types.
    extensions_map = dict(SimpleHTTPRequestHandler.extensions_map, **{
        ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".html": "text/html",
        ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".gpl": "text/plain",
    })

    def __init__(self, request, client_address, server):
        super().__init__(request, client_address, server, directory=server.web_dir)

    # (method, path) -> handler; the handler gets (project, query, body)
    ROUTES = {
        ("GET", "/api/project"): lambda p, q, b: p.project_json(),
        ("GET", "/api/files"): lambda p, q, b: p.files(),
        ("GET", "/api/palette"): lambda p, q, b: p.palette_json(q.get("path")),
        ("GET", "/api/open"): lambda p, q, b: p.open(q.get("path"), q.get("picture") == "1", q.get("snap") == "1"),
        ("PUT", "/api/sprite"): lambda p, q, b: p.save(q.get("path"), _json(b), q.get("base"), q.get("rename_from")),
        ("POST", "/api/export"): lambda p, q, b: p.export(q.get("path"), q.get("regenerate"), q.get("replace") == "1"),
        ("GET", "/api/usage"): lambda p, q, b: p.usage(q.get("path")),
        ("POST", "/api/delete-stale"): lambda p, q, b: p.delete_stale(q.get("path"), b),
        ("GET", "/api/room-scenes"): lambda p, q, b: p.room_scenes(q.get("path")),
        ("POST", "/api/add-to-scene"): lambda p, q, b: p.add_to_scene(q.get("path"), q.get("scene")),
        ("GET", "/api/room-overlay"): lambda p, q, b: p.room_overlay(q.get("path"), q.get("scene")),
        ("GET", "/api/recovery"): lambda p, q, b: p.get_recovery(q.get("path")),
        ("POST", "/api/recovery"): lambda p, q, b: p.put_recovery(q.get("path"), b),
        ("DELETE", "/api/recovery"): lambda p, q, b: p.delete_recovery(q.get("path")),
        ("POST", "/api/save-aseprite"): lambda p, q, b: p.save_aseprite(q.get("path"), _json(b)),
        ("GET", "/api/new-path"): lambda p, q, b: p.new_path(q.get("name"), q.get("dir"), q.get("exact") == "1"),
        ("GET", "/api/thumb"): lambda p, q, b: p.thumb(q.get("path")),
        ("GET", "/api/storyboard-rooms"): lambda p, q, b: p.storyboard_rooms(),
        ("GET", "/api/moods"): lambda p, q, b: p.moods(),
        ("GET", "/api/mood"): lambda p, q, b: p.mood(q.get("name")),
        ("PUT", "/api/mood"): lambda p, q, b: p.put_mood(q.get("name"), b, q.get("base"), q.get("rename_from")),
        ("DELETE", "/api/mood"): lambda p, q, b: p.delete_mood(q.get("name"), q.get("base")),
        ("PUT", "/api/special"): lambda p, q, b: p.put_special(q.get("key"), b),
        ("DELETE", "/api/special"): lambda p, q, b: p.delete_special(q.get("key")),
    }

    def do_GET(self):
        if self._is_api():
            return self._api("GET")
        return super().do_GET()

    def do_HEAD(self):
        if self._is_api():
            return self._send_json({"error": "method not allowed"}, 405)
        return super().do_HEAD()

    def do_POST(self):
        self._api("POST")

    def do_PUT(self):
        self._api("PUT")

    def do_DELETE(self):
        self._api("DELETE")

    def _is_api(self):
        return urlparse(self.path).path.startswith("/api/")

    def _api(self, method):
        # Only the editor's own pages may use the API: other sites (CSRF) and other host names (DNS
        # rebinding) are refused, and writes must be JSON, which a cross-site form or no-cors fetch
        # cannot send without a CORS preflight (which this server never answers).
        host = (self.headers.get("Host") or "").lower()
        if host not in self.server.api_hosts:
            return self._send_json({"error": f"unexpected Host {host!r}; open the editor through "
                                    + " or ".join(sorted(self.server.api_hosts))}, 403)
        origin = self.headers.get("Origin")
        if origin is not None and origin.lower() != "http://" + host:
            return self._send_json({"error": "cross-origin requests are refused"}, 403)
        url = urlparse(self.path)
        route = self.ROUTES.get((method, url.path))
        if route is None:
            if any(path == url.path for _, path in self.ROUTES):
                return self._send_json({"error": f"{method} is not supported on {url.path}"}, 405)
            return self._send_json({"error": "not found"}, 404)
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if method != "GET" and ctype != "application/json":
            return self._send_json({"error": "requests that change files must be Content-Type: "
                                    "application/json"}, 415)
        query = {k: v[-1] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        try:
            body = self._body()
            # One set of settings for the whole request, read once.
            with project.pinned(self.server.project.settings):
                result = route(self.server.project, query, body)
        except project.ProjectError as e:  # the settings file broke while the server runs
            return self._send_json({"error": f"{e}. The editor reads and writes nothing until the file is fixed"},
                                   503)
        except ApiError as e:
            return self._send_json({"error": str(e), **e.extra}, e.status)
        except tqsprite.SpriteError as e:  # a document that does not validate
            return self._send_json({"error": str(e)}, 400)
        except OSError as e:
            _log_exception(f"{method} {self.path}")
            return self._send_json({"error": f"{e.strerror or e}: {e.filename or ''}".rstrip(": ")}, 500)
        except Exception as e:
            _log_exception(f"{method} {self.path}")
            return self._send_json({"error": f"internal error: {e}"}, 500)
        if isinstance(result, Blob):
            return self._send_bytes(result.body, result.ctype)
        self._send_json(result)

    def _body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ApiError(400, "bad Content-Length") from None
        if length > MAX_BODY:
            raise ApiError(413, "request body is too large")
        return self.rfile.read(length) if length > 0 else b""

    def _send_json(self, obj, status=200):
        if status >= 400:
            self._error = obj.get("error")
        self._send_bytes(json.dumps(obj, ensure_ascii=False).encode("utf-8", "replace"),
                         "application/json; charset=utf-8", status)

    def _send_bytes(self, body, ctype, status=200):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        # The editor is hand-edited; never let the browser cache a stale copy.
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_request(self, code="-", size="-"):
        # Autosave and recovery traffic would otherwise flood the terminal; failures still show.
        if self.path.startswith("/api/") and isinstance(code, int):
            if code >= 400:
                self.log_message('"%s" %s %s', self.requestline, code, getattr(self, "_error", ""))
            return
        super().log_request(code, size)


def _json(raw):
    try:
        return json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):  # also bad UTF-8 and very deep nesting
        raise ApiError(400, "body must be JSON") from None


def main():
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("--project", metavar="DIR",
                    help=f"the project to work in (default: ${project.ENV_PROJECT}, else the nearest folder at or "
                         f"above the current one with {' or '.join(project.MARKERS)})")
    ap.add_argument("--port", type=int, default=8766, help="port to listen on (default 8766)")
    ap.add_argument("--host", default="127.0.0.1",
                    help="address to listen on (default 127.0.0.1); the API answers only requests to it or localhost")
    ap.add_argument("--open", action="store_true", help="open the editor in a browser")
    args = ap.parse_args()

    root = project.server_root(args.project)
    try:
        server = Server((args.host, args.port), root)  # prints what tumeric-sprite.json gets wrong
        settings = server.project.settings
    except project.ProjectError as e:  # a folder that is no project, or settings that cannot be read
        sys.exit(str(e)[:1].upper() + str(e)[1:])
    except OSError as e:
        hint = (f" — is the editor already running? Open http://{args.host}:{args.port}/ or pass --port"
                if e.errno == errno.EADDRINUSE else "")
        sys.exit(f"Cannot listen on {args.host}:{args.port}: {e.strerror or e}{hint}")
    url = f"http://{args.host}:{args.port}/"
    root = server.project.root
    print(f"Tumeric Sprite: {url}")
    print(f"Documentation:  {url}documentation/")
    print(f"Project:        {root}" + (f" ({settings.config})" if settings.config else ""))
    if settings.godot and not os.path.isfile(os.path.join(root, "project.godot")):
        print("Note: no project.godot there, so this is not a Godot project. --project DIR picks another folder.")
    if not os.path.isfile(os.path.join(root, *settings.palette.split("/"))):
        if settings.palette == tqsprite.DEFAULT_PALETTE:
            print(f"Note: no {settings.palette} in the project; the editor uses its own copy of that palette.")
        else:
            print(f"Warning: the palette {settings.palette} was not found in the project; the editor starts with "
                  "a two-color palette.")
    print("Ctrl+C to stop.", flush=True)
    if args.open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
