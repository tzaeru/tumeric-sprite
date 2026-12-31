#!/usr/bin/env python3
"""Make the screenshots of the user documentation and of the README (standard library only).

    python3 tests/make_doc_screenshots.py                  # -> web/documentation/img/
    python3 tests/make_doc_screenshots.py --out /tmp/shots # somewhere else
    python3 tests/make_doc_screenshots.py --only editor,timeline [--headed]

Needs nothing but this repository and `firefox` on PATH. It builds three throwaway projects, draws
every sprite in them itself (plain scenes of bands and shapes in the bundled palette's colors; see
"the sprites" below), starts server.py against each and drives headless Firefox at 1440x900 (the
README's two shots: 1440x1000) with device pixel ratio 1:

    plain   a Godot project without a tumeric-sprite.json, so every default and the bundled palette
    rooms   the same with a settings file that turns on rooms and moods (ROOM_SETTINGS), a base
            scene, a room scene that uses the meadow, and two moods
    strips  no Godot project: a settings file that says so (STRIP_SETTINGS) and the PNG strips of a lantern

Rerun it after UI changes: every shot waits for the state it shows and stops with a message naming
the selector or state it could not reach (and leaves a screenshot of the page then).

    editor.png            the whole window with the meadow open and numbered badges on its regions (BADGES)
    start.png             the start panel without a file, with Continue and Recent filled in
    new-dialog.png        the New sprite dialog from the start panel's Sprite, named lantern (as in the tutorial)
    save-as-dialog.png    Save as… for cabin-01, renaming it to cabin with its game files (not saved)
    palette.png           the palette panel
    timeline.png          the exposure sheet of the meadow: drawing letters, linked drawings, empty
                          frames, two animation bars
    proposals.png         the same sheet with a proposal row under Tree (added from its menu), In game
                          on and a mark in the frames whose drawing got proposal pixels (a checkerboard)
    propose.png           Propose fill… with a proposal shown: dithered bands over stripes with a hole
    export-dialog.png     Game export… for the meadow: each layer separately, a scene, Tree and Grass in
                          front, so its files are meadow.tscn, meadow-front.tscn and the folder meadow/
    save-status.png       the save status details after Ctrl+S on the walker
    compare.png           Compare with… the walker over the meadow, cropped to the canvas area
    variants.png          Sprite › Color variants… on a door with two variants, Scarlet's row picked
    rotate.png            Edit › Rotate by angle… on the door: what both methods make of it at 30°
    transparency.png      the canvas with a glass flask and its soft shadow, the transparency view on
    room-overlay.png      (rooms) the room overlay on the meadow: what scenes/meadow.tscn holds, and the
                          stand-in player half behind the tree
    strips.png            (strips) the lantern opened from lantern@4.png, its glow in the timeline and the preview
    specials.png          (strips) the lantern's special values: the pixel at the tip of its flame open
    moods.png             (rooms) Sprite › Moods… on a den with a Light layer, the mood night picked
    readme-editor.png     for the README: the whole window with the meadow open, every layer in the timeline
    readme-everything.png (rooms) for the README: the meadow with its room overlay on, a color variant
                          and a mood shown, a proposal row that is in the game, and the menu of a frame
                          open (the drawings it can show, with their pictures)

Crops go through a transparent box laid over the page (screenshot of that element), so the PNGs
come straight from Firefox. The badges, the box and nothing else are added to the page, and they
are removed after each shot.
"""
import argparse
import contextlib
import json
import math
import os
import re
import shutil
import signal
import sys
import tempfile

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, TESTS_DIR)

from browser import Firefox, MarionetteError, WaitTimeout  # noqa: E402
from fixtures import EDITOR_DIR, PROJECT_GODOT, Server  # noqa: E402

sys.path.insert(0, EDITOR_DIR)
from spritelib import godot, gpl, strips, tqsprite  # noqa: E402
from spritelib.project import BUNDLED_PALETTE, CONFIG  # noqa: E402

OUT_DIR = os.path.join(EDITOR_DIR, 'web', 'documentation', 'img')
MEADOW = 'sprites/meadow.tqsprite'  # a background in layers, animated: most shots
WALKER = 'sprites/walker.tqsprite'  # a character with two animations: save-status, compare, the room's player
CABIN = 'sprites/cabin-01.tqsprite'  # one picture: save-as-dialog, the start panel's list
BANDS = 'sprites/bands.tqsprite'  # the fill in propose.png runs on this
BANDS_HOLE = (34, 15, 28, 24)  # x, y, w, h
DOOR = 'sprites/door.tqsprite'  # two color variants: variants.png, rotate.png
FLASK = 'sprites/flask.tqsprite'  # half-transparent glass: transparency.png
DEN = 'sprites/den.tqsprite'  # a small room with a Light layer: moods.png
ROOM_SCENE = 'scenes/meadow.tscn'  # the room scene that uses the meadow, in the rooms project
WIDTH, HEIGHT = 1440, 900
README_HEIGHT = 1000  # the README's two shots: a window tall enough for every layer in the timeline
MAX_BYTES = 400 * 1024

# The rooms project's tumeric-sprite.json: rooms and moods on, everything else at its default. The
# names are the ones the documentation's example settings use.
ROOM_SETTINGS = {
    'rooms': {
        'base_scene': 'res://scenes/room.tscn',
        'player_node': 'Player',
        'before_node': 'HUD',
        'light_property': 'light_mask',
        'new_room_hint': 'make one in Godot with Scene → New Inherited Scene',
        'overlay': {
            'exit': {'property': 'leads_to', 'script': 'exit.gd'},
            'npc': {'property': 'npc'},
            'pickup': {'property': 'item'},
            'entrance': {'name_prefix': 'From '},
        },
    },
    'moods': {'dir': 'moods', 'fade_ms': 800, 'hint': 'The game shows it in a room whose mood is “{name}”.'},
}

# The strips project's: as in the documentation's example, with a speed for the lantern and the special
# values that specials.png shows.
STRIP_SETTINGS = {
    'sprites_dir': 'assets/sprites', 'export_dir': 'assets/sprites', 'godot': False,
    'strips': {'fps': 8, 'speeds': {'lantern': 7}},
    'specials': [
        {'key': 'light', 'name': 'Light', 'value': 'number', 'color': '#ffd866', 'note': 'A light shines here, this many pixels far'},
        {'key': 'sparks', 'name': 'Sparks', 'color': '#ff7eb6', 'note': 'Sparks fly from here'},
        {'key': 'hand', 'name': 'Hand', 'color': '#7ad7f0', 'note': 'Where it is held'},
        {'key': 'sound', 'name': 'Sound', 'value': ['creak', 'hiss'], 'note': 'What is heard in this frame'},
    ],
}
LANTERN = 'assets/sprites/lantern@4.png'

TOP = '#dialog-root > .dlg-backdrop:last-child .dlg'
READY = ('!!(window.__editor && window.__editor.doc && window.__editor.palette'
         ' && window.__editor.palette.size > 200 && document.querySelector("#palette-panel .sw")'
         ' && window.__editor.view.comp)')
CLIP_ID = 'doc-shot-clip'
BADGES_ID = 'doc-shot-badges'

# editor.png: (number, region, anchor element, (fx, fy) point of its rect, (dx, dy) offset in px).
# The badge (24 px) is centred on rect.x + fx * width + dx, rect.y + fy * height + dy, in a gap
# beside the region's first controls: right of the file name; where the tool column meets the
# options bar; inside the canvas area's top-left corner; on the left edge of the palette, preview
# and timeline beside their headers.
BADGES = [
    (1, 'top bar: file name, Save, save status, help', '#topbar .file-name', (1, 0.5), (20, 0)),
    (2, 'tool buttons (left) and the tool options bar (top)', '#toolbar', (1, 0), (5, 1)),
    (3, 'canvas', '#canvas-area', (0, 0), (30, 30)),
    (4, 'palette panel', '#palette-panel .pp-head', (0, 0.5), (-14, 0)),
    (5, 'preview panel', '#preview-panel .pv-head', (0, 0.5), (-15, 0)),
    (6, 'timeline', '#timeline .tl-bar', (0, 0.5), (-6, 0)),
]

BADGE_JS = r"""
document.getElementById(arguments[1])?.remove();
const root = document.createElement('div');
root.id = arguments[1];
root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
for (const [n, x, y] of arguments[0]) {
  const b = document.createElement('div');
  b.textContent = String(n);
  b.style.cssText = 'position:absolute;box-sizing:border-box;width:24px;height:24px;border-radius:50%;'
    + 'display:flex;align-items:center;justify-content:center;background:#e8175d;color:#fff;'
    + 'border:2px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.7);'
    + 'font:700 13px/1 system-ui,-apple-system,"Segoe UI",sans-serif;'
    + `left:${Math.round(x - 12)}px;top:${Math.round(y - 12)}px`;
  root.append(b);
}
document.documentElement.append(root);
"""

CLIP_JS = r"""
document.getElementById(arguments[1])?.remove();
const [x, y, w, h] = arguments[0];
const box = document.createElement('div');
box.id = arguments[1];
box.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:${w}px;height:${h}px;`
  + 'pointer-events:none;background:transparent;z-index:2147483647';
document.documentElement.append(box);
"""


class ShotError(Exception):
    """A selector or state a screenshot needs could not be reached."""


# ---------------------------------------------------------------- the sprites, drawn here
#
# Stand-ins for the screenshots, not art for a game: bands, circles and blocks in the colors of the
# bundled palette. A ramp is named by the index of its first color (Bright); + 1 Light, + 2 the
# pivot, + 3 Shade, + 4 Deep.

COLORS = [bytes(c) + b'\xff' for c in gpl.load_gpl(BUNDLED_PALETTE).colors]
GLOW, SKIN, TAN, SUN, GOLD, OLD_GOLD, AMBER, ORANGE, SIENNA, SCARLET, ROSE, MAUVE = 0, 10, 15, 25, 30, 35, 40, 45, 50, 55, 70, 75
SAND, OAK, WOOD, TIMBER, DRY, OLIVE = 80, 85, 90, 95, 105, 110
GRASS, LEAF, CANOPY, JUNGLE, MOSS, SEA, REEF = 115, 120, 125, 130, 135, 145, 150
SKY, DAY, OCEAN, WATER = 155, 160, 165, 170
STONE, FOG, IRON, SLATE, TWILIGHT, SHADOW = 215, 220, 225, 230, 235, 240
WHITE = 250
BAYER = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]]

MEADOW_LAYERS = ('Sky', 'Sun', 'Clouds', 'Hills', 'Ground', 'Bird', 'Tree', 'Grass')  # bottom first
TREE = MEADOW_LAYERS.index('Tree')
TREE_CELS = [0, 1, 0, 2, 3, 3, 1]  # the drawing of Tree each frame shows: A B A C D D B
TRUNK = (90, 102)  # the tree trunk's columns; the room scene's obstacle and the stand-in go by it


def drawing(w, h, paint):
    """A Drawing of the whole canvas: paint(x, y) gives a palette index, or None for nothing."""
    clear = bytes(4)
    return tqsprite.Drawing(0, 0, w, h, b''.join(
        clear if i is None else COLORS[i] for i in (paint(x, y) for y in range(h) for x in range(w))))


def banded(x, y, stops):
    """The palette index at (x, y) of horizontal bands, [(top row, index), ...] from the top down;
    the two rows where a band meets the next are a checkerboard of both."""
    index = stops[0][1]
    for (_, above), (top, below) in zip(stops, stops[1:]):
        if y > top:
            index = below
        elif y >= top - 1:
            index = below if (x + y) % 2 else above
    return index


def inside(x, y, cx, cy, rx, ry=None):
    """Whether (x, y) is in the ellipse (a circle without ry) around (cx, cy). The radii get a third
    of a pixel more, so a round shape ends in a short flat side, not in a single pixel."""
    return ((x - cx) / (rx + 0.3)) ** 2 + ((y - cy) / ((ry or rx) + 0.3)) ** 2 <= 1


def glow(x, y, cx, cy, r, fade):
    """Whether (x, y) is lit by a light at (cx, cy): all of it within r, then dithered out over
    `fade` pixels with the 4x4 pattern a mood's light uses."""
    lit = 1 - (math.hypot(x - cx, y - cy) - r) / fade
    return (BAYER[y % 4][x % 4] + 0.5) / 16 < lit


def meadow_sprite(rooms=False):
    """A 320x180 meadow in eight layers and seven frames of 200 ms: sky, sun, clouds that drift,
    hills, ground with a path, a bird that crosses in three frames, and in front of the characters a
    tree that sways and grass. Animations breeze (frames 1-4) and gust (5-7). Exports each layer
    separately, with a scene. rooms: for the rooms project, also a color variant (autumn) and a
    hidden Light layer that keeps the sun lit."""
    W, H, N = 320, 180, 7
    sun_at = (262, 30)

    def sky(x, y):
        return banded(x, y, [(0, DAY + 1), (30, SKY + 2), (58, SKY + 1), (84, SKY)])

    def sun(x, y):
        return SUN if inside(x, y, *sun_at, 8) else SUN + 1 if inside(x, y, *sun_at, 12) else None

    def clouds(drift):
        def paint(x, y):
            for cx, cy, s in ((60, 36, 1.0), (150, 20, 0.7), (212, 58, 0.85)):
                cx += drift
                puffs = ((0, 0, 24, 7), (-9, -6, 11, 7), (8, -8, 13, 9))
                if y <= cy + 4 * s and any(inside(x, y, cx + dx * s, cy + dy * s, rx * s, ry * s) for dx, dy, rx, ry in puffs):
                    return FOG if y > cy + 1 else WHITE
            return None
        return paint

    def hills(x, y):
        if y >= 116:
            return None
        if y >= 104 - 7 * math.sin(x / 53 + 3.4):
            return CANOPY + 1
        return JUNGLE if y >= 93 - 9 * math.sin(x / 41 + 0.6) - 3 * math.sin(x / 17) else None

    flowers = {}
    for i, (fx, fy) in enumerate(((30, 124), (52, 168), (144, 122), (204, 166), (238, 126), (292, 128), (268, 170), (176, 172))):
        for dx, dy in ((0, -1), (-1, 0), (1, 0), (0, 1)):
            flowers[fx + dx, fy + dy] = (WHITE, ROSE, SUN + 2)[i % 3]
        flowers[fx, fy] = SUN + 2 if i % 3 < 2 else SCARLET + 1

    def ground(x, y):
        if y < 112:
            return None
        along = y - (145 + 5 * math.sin(x / 38))  # the path winds across
        if abs(along) <= 7:
            return SAND + 3 if along > 5 else SAND + 1
        return flowers.get((x, y), banded(x, y, [(112, GRASS + 1), (128, GRASS + 2), (160, GRASS + 3)]))

    def bird(bx, by, up):
        def paint(x, y):
            dx = abs(x - bx)
            return SLATE + 3 if dx <= 4 and y == (by - (dx * 2 + 1) // 3 if up else by + (dx + 1) // 3) else None
        return paint

    crown = ((0, 50, 30), (-24, 62, 19), (24, 60, 21), (2, 30, 19))  # circles: dx from the trunk, y, radius
    mid = (TRUNK[0] + TRUNK[1]) // 2

    def tree(lean):
        def paint(x, y):
            cx = mid + lean
            if any(inside(x, y, cx + dx, cy, r) for dx, cy, r in crown):
                if not any(inside(x, y, cx + dx - 3, cy - 7, r) for dx, cy, r in crown):
                    return JUNGLE + 2  # the rim away from the sun
                lit = min(math.hypot(x - (cx + dx - 6), y - (cy - 7)) - (r - 9) for dx, cy, r in crown)
                return LEAF + 2 if lit <= 0 or (lit <= 2 and (x + y) % 2) else CANOPY + 2
            wide = 2 if y >= 156 else 0
            if TRUNK[0] - wide <= x <= TRUNK[1] + wide and 70 <= y <= 162:
                return TIMBER + 2 if y < 92 else WOOD + 3 if x > TRUNK[1] - 4 else WOOD + 2
            return None
        return paint

    def grass(lean):
        def paint(x, y):
            for n, tx in enumerate(range(5, W, 13)):
                tall = 6 + (tx * 7) % 8
                tip = tx + (tx * 3) % 5 - 2 + (lean if y < H - tall // 2 else 0)
                if y >= H - tall + abs(x - tip) * 2:
                    return LEAF + 3 if n % 3 else CANOPY + 3
            return CANOPY + 3 if y >= H - 2 else None
        return paint

    def layer(name, drawings, cels, **more):
        return tqsprite.Layer(name, cels, [drawing(W, H, p) for p in drawings], **more)

    layers = [
        layer('Sky', [sky], [0] * N),
        layer('Sun', [sun], [0] * N),
        layer('Clouds', [clouds(0), clouds(3), clouds(6)], [0, 0, 1, 1, 2, 2, 2]),
        layer('Hills', [hills], [0] * N),
        layer('Ground', [ground], [0] * N),
        layer('Bird', [bird(166, 46, True), bird(184, 41, False), bird(202, 37, True)], [None, None, 0, 1, 2, None, None]),
        layer('Tree', [tree(0), tree(1), tree(-1), tree(2)], TREE_CELS, front=True),
        layer('Grass', [grass(0), grass(1)], [0, 1, 0, 1, 1, 1, 0], front=True),
    ]
    assert tuple(l.name for l in layers) == MEADOW_LAYERS
    variants = []
    if rooms:
        layers.append(layer('Light', [lambda x, y: WHITE if inside(x, y, *sun_at, 12) else None], [0] * N,
                            reference=True, light=True, visible=False, opacity=128))
        variants = [{'name': 'autumn', 'map': {a + k: b + k for a, b in ((LEAF, AMBER), (CANOPY, ORANGE), (JUNGLE, SIENNA),
                                                                        (GRASS, DRY)) for k in range(5)}}]
    return tqsprite.Sprite(W, H, frames=[200] * N, layers=layers, variants=variants,
                           tags=[tqsprite.Tag('breeze', 0, 3), tqsprite.Tag('gust', 4, 6)],
                           export={'mode': 'layers', 'name': 'meadow', 'dir': 'sprites/export', 'scene': True, 'auto': True})


def walker_sprite():
    """A 64x64 figure of blocks seen from the side, its feet on the bottom row: the animations idle
    (2 frames) and walk (4). Exports as a whole sprite with a scene."""
    def pose(stride=0, swing=0, rise=0):
        px = {}

        def rect(x, y, w, h, index):
            px.update(((xx, yy), index) for yy in range(y, y + h) for xx in range(x, x + w))
        up = 20 - rise  # the top of the head
        rect(29 - stride, 50, 6, 11 - abs(stride) // 3, SLATE + 3)  # the far leg and its boot
        rect(29 - stride, 61 - abs(stride) // 3, 8, 3, TIMBER + 3)
        rect(29 + stride, 50, 6, 11, SLATE + 2)  # the near leg
        rect(29 + stride, 61, 8, 3, TIMBER + 2)
        rect(26, up + 14, 12, 17 + rise, SEA + 2)  # the coat, darker at its hem
        rect(26, 47, 12, 3, SEA + 3)
        rect(30 + swing, up + 15, 4, 12, SEA + 3)  # the near arm and its hand
        rect(30 + swing, up + 27, 4, 3, SKIN + 2)
        rect(27, up + 3, 10, 10, SKIN + 2)  # the head, an eye, hair
        rect(34, up + 7, 2, 2, TWILIGHT + 2)
        rect(26, up, 11, 4, TIMBER + 2)
        rect(25, up + 2, 3, 8, TIMBER + 2)
        rect(30, up + 13, 5, 1, SKIN + 3)
        return lambda x, y: px.get((x, y))

    poses = [pose(), pose(rise=-1), pose(3, -2), pose(0, 0, 1), pose(-3, 2), pose(0, 0, 1)]
    return tqsprite.Sprite(64, 64, frames=[1200, 400, 140, 140, 140, 140],
                           layers=[tqsprite.Layer('Figure', list(range(6)), [drawing(64, 64, p) for p in poses])],
                           tags=[tqsprite.Tag('idle', 0, 1), tqsprite.Tag('walk', 2, 5)],
                           export={'mode': 'sprite', 'name': 'walker', 'dir': 'sprites/export', 'scene': True, 'auto': True})


def cabin_sprite():
    """One opaque 320x180 picture: a log wall with a window, a plank floor, a table and a rug."""
    W, H = 320, 180

    def paint(x, y):
        if 40 <= x < 112 and 28 <= y < 86:  # the window: sky behind a cross
            frame = x < 44 or x >= 108 or y < 32 or y >= 82 or 74 <= x < 78 or 55 <= y < 58
            return TIMBER + 2 if frame else banded(x, y, [(0, SKY + 2), (60, SKY)])
        if 196 <= x < 284 and 104 <= y < 110:  # the table's top, then its legs
            return OAK + 1
        if (200 <= x < 206 or 274 <= x < 280) and 110 <= y < 150:
            return OAK + 3
        if y < 124:  # logs
            return WOOD + 3 if y % 18 >= 16 else WOOD + 1 if y % 18 < 3 else WOOD + 2
        if inside(x, y, 120, 154, 64, 13):  # the rug
            return ROSE + 2 if inside(x, y, 120, 154, 58, 10) else ROSE + 4
        return OAK + 4 if y == 124 or (x + (y - 124) // 14 * 37) % 74 == 0 or (y - 124) % 14 == 13 else OAK + 2
    return tqsprite.Sprite(W, H, frames=[100], layers=[tqsprite.Layer('Room', [0], [drawing(W, H, paint)])],
                           export={'mode': 'sprite', 'name': 'cabin-01', 'dir': 'sprites/export', 'auto': True})


def bands_sprite():
    """96x54, one layer "Bands": two-color dithered bands above, vertical stripes below, with
    BANDS_HOLE empty for Propose fill; a small "Marks" layer on top."""
    W, H = 96, 54
    hx, hy, hw, hh = BANDS_HOLE

    def paint(x, y):
        if hx <= x < hx + hw and hy <= y < hy + hh:
            return None
        if y < 27:
            return SKY + y // 9 + (0 if (x + y) % 2 else 1)
        return GRASS + 2 if (x // 3) % 2 else GRASS + 4
    return tqsprite.Sprite(W, H, frames=[100], layers=[
        tqsprite.Layer('Bands', [0], [drawing(W, H, paint)]),
        tqsprite.Layer('Marks', [0], [tqsprite.Drawing(2, 2, 2, 2, COLORS[TIMBER] * 4)]),
    ], export={'mode': 'sprite', 'name': 'bands', 'dir': 'sprites/export', 'auto': False})


def door_sprite():
    """A 16x24 door: a wooden frame, a Scarlet panel with its light and shade, a gold knob; the
    variants blue (Scarlet's ramp -> Ocean Blue's) and green (-> Spring Green's)."""
    def paint(x, y):
        if x < 2 or x > 13 or y < 2:
            return WOOD + 2 if (x + y) % 4 else WOOD + 3
        if 10 <= x <= 11 and 12 <= y <= 13:
            return GOLD + 2
        return SCARLET + 1 if x == 2 or y == 2 else SCARLET + 3 if x == 13 or y == 23 else SCARLET + 2
    ramp = lambda a, b: {a + k: b + k for k in range(5)}  # noqa: E731
    return tqsprite.Sprite(16, 24, frames=[100], layers=[tqsprite.Layer('Door', [0], [drawing(16, 24, paint)])],
                           export={'mode': 'sprite', 'name': 'door', 'dir': 'sprites/export', 'scene': True, 'auto': False},
                           variants=[{'name': 'blue', 'map': ramp(SCARLET, OCEAN)}, {'name': 'green', 'map': ramp(SCARLET, GRASS)}])


def den_sprite():
    """A 64x36 room: a stone wall, a wooden floor, a window, a lamp; its Light layer lights the
    window and the lamp's glow, dithered out."""
    W, H = 64, 36

    def paint(x, y):
        if 8 <= x < 22 and 6 <= y < 18:  # the window: a dark frame, glowing panes
            return TIMBER + 2 if x in (8, 14, 21) or y in (6, 11, 17) else GLOW + 2
        if x == 46 and 12 <= y < 27:  # the lamp: a post, a light
            return IRON + 2
        if 44 <= x <= 48 and 8 <= y < 12:
            return GOLD + 1 if 45 <= x <= 47 and 9 <= y <= 10 else GOLD + 3
        if y >= 27:
            return WOOD + 2 if (x // 6 + (y > 31)) % 2 else WOOD + 3  # boards
        return STONE + 1 if (x * 3 + y * 5) % 11 else STONE + 3  # a few darker stones

    def lit(x, y):
        return WHITE if (9 <= x < 21 and 7 <= y < 17) or glow(x, y, 46, 10, 4, 9) else None
    return tqsprite.Sprite(W, H, frames=[100], layers=[
        tqsprite.Layer('Room', [0], [drawing(W, H, paint)]),
        tqsprite.Layer('Light', [0], [drawing(W, H, lit)], reference=True, light=True, opacity=128)],
        export={'mode': 'layers', 'name': 'den', 'dir': 'sprites/export', 'scene': True, 'auto': False})


def flask_sprite():
    """A 28x20 flask of half-transparent glass with a potion in it, on a layer over its soft shadow."""
    W, H = 28, 20

    def pixels(paint):
        """paint(x, y) -> (palette index, opacity in percent) or None."""
        clear = bytes(4)
        found = (paint(x, y) for y in range(H) for x in range(W))
        return tqsprite.Drawing(0, 0, W, H, b''.join(
            clear if p is None else COLORS[p[0]][:3] + bytes([round(p[1] * 2.55)]) for p in found))

    def shadow(x, y):
        far = math.hypot((x - 13.5) / 11, (y - 16.5) / 2.6)
        return None if far > 1 else (TWILIGHT + 4, 70 if far < 0.5 else 45 if far < 0.8 else 20)

    def flask(x, y):
        if 11 <= x <= 16 and 1 <= y < 3:
            return (WOOD + 2, 100)  # the cork
        neck = 3 <= y < 7 and 11 <= x <= 16
        if not neck and not inside(x, y, 13.5, 11.5, 6, 5.5):
            return None
        if neck and x in (11, 16) or not neck and not inside(x, y, 13.5, 11.5, 5, 4.5):
            return (SKY + 1, 100 if x < 13 else 80)  # the glass, seen from its side
        if y >= 11:
            return (GRASS + (1 if y == 11 else 2), 85)  # the potion
        return (SKY + 1, 30)
    return tqsprite.Sprite(W, H, frames=[100], layers=[
        tqsprite.Layer('Shadow', [0], [pixels(shadow)]), tqsprite.Layer('Flask', [0], [pixels(flask)])],
        export={'mode': 'sprite', 'name': 'flask', 'dir': 'sprites/export', 'auto': False})


def lantern_sprite():
    """A 24x32 lantern in 4 frames: an iron frame around a flame that leans and flickers; the flame and
    the glass around it are on a Glow layer."""
    W, H = 24, 32

    def flame(x, y, lean, high):
        up = (24 - y) / high  # 0 at the wick, 1 at the tip
        return 0 <= up <= 1 and abs(x - 11.5 - lean * up * up) <= 3.2 * (1 - up) ** 0.7

    def body(lean, high):
        def paint(x, y):
            if 1 <= y < 5 and inside(x, y, 11.5, 4.5, 4, 3.5) and not inside(x, y, 11.5, 4.5, 2.5, 2):
                return IRON + 1  # the ring
            if 5 <= y < 9 and abs(x - 11.5) <= 3 + (y - 5) * 1.6:
                return IRON + (0 if y == 5 else 1 if x < 10 else 3)  # the roof
            if 9 <= y < 27 and 4 <= x <= 19:
                if x in (4, 5, 18, 19) or x == 11 and y < 11:
                    return IRON + (1 if x < 6 else 3)
                if y >= 25:
                    return WOOD + 3
                return AMBER + 1 if flame(x, y, lean, high) else TIMBER + (3 if (x + y) % 2 and y > 14 else 4)
            if 27 <= y < 31 and abs(x - 11.5) <= 8 + (y > 28):
                return IRON + (0 if y == 27 else 2 if x < 13 else 4)  # the foot
            return None
        return paint

    def lit(lean, high):
        def paint(x, y):
            if not (6 <= x <= 17 and 9 <= y < 25):
                return None
            if flame(x, y, lean, high):
                return GLOW + 1 if flame(x, y + 2, lean, high - 3) else SUN + 2
            return SIENNA + 3 if glow(x, y, 11.5, 19, 1, 9) else None
        return paint
    poses = [(0, 12), (2, 11), (0, 13), (-2, 10)]
    return tqsprite.Sprite(W, H, frames=[143] * 4, layers=[
        tqsprite.Layer('Image', [0, 1, 2, 3], [drawing(W, H, body(*p)) for p in poses]),
        tqsprite.Layer('Glow', [0, 1, 2, 3], [drawing(W, H, lit(*p)) for p in poses], reference=True, glow=True)],
        export={'mode': 'strip', 'name': 'lantern', 'dir': 'assets/sprites'})


def hex_color(index):
    return '#%02x%02x%02x' % tuple(COLORS[index][:3])


def mood_map(*pairs, darker=0):
    """A mood's map of whole ramps, (from ramp, to ramp), step for step; darker: that many steps
    further down the new ramp."""
    return {hex_color(a + k): hex_color(b + min(4, k + darker)) for a, b in pairs for k in range(5)}


# The rooms project's moods. They are a project's own, so each maps colors of every sprite: dusk
# the meadow's and the walker's (also as the variant autumn shows them), night the den's and some.
MOODS = {
    'dusk': {'map': {**mood_map((SKY, ROSE), (DAY, MAUVE), (FOG, ROSE), (SUN, AMBER)), hex_color(WHITE): hex_color(SKIN),
                     **mood_map((GRASS, OLIVE), (LEAF, MOSS), (CANOPY, JUNGLE), (JUNGLE, MOSS), (DRY, OLIVE), (SAND, OAK),
                                (AMBER, ORANGE), (ORANGE, SIENNA), (SIENNA, TIMBER), (WOOD, TIMBER), (STONE, ORANGE),
                                (SEA, REEF), (SKIN, TAN), (SLATE, TWILIGHT), darker=1)}},
    'night': {'_note': 'made for the screenshots',
              'map': mood_map((STONE, TWILIGHT), (WOOD, TIMBER), (IRON, SHADOW), (GOLD, OLD_GOLD), (GLOW, OLD_GOLD), (SKY, WATER),
                              (GRASS, JUNGLE), darker=1)},
}


# ---------------------------------------------------------------- the two projects

def write(project, rel, text):
    path = os.path.join(project, *rel.split('/'))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)


def put(project, rel, sprite, export=False):
    """Save the sprite in the project; export: write its game files too, as a save in the editor does."""
    path = os.path.join(project, *rel.split('/'))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tqsprite.save(sprite, path)
    if export:
        godot.export(sprite, path, project)


def plain_project(project):
    """A Godot project with sprites and nothing else: no settings file, no palette of its own."""
    write(project, 'project.godot', PROJECT_GODOT)
    for rel, sprite in ((MEADOW, meadow_sprite()), (WALKER, walker_sprite()), (CABIN, cabin_sprite()),
                        (BANDS, bands_sprite()), (DOOR, door_sprite()), (FLASK, flask_sprite())):
        put(project, rel, sprite)


def rooms_project(project):
    """A Godot project whose settings turn on rooms and moods: the meadow and the walker with their
    game files, the base scene (a player that shows the walker, a HUD), the room scene (the meadow
    behind and in front of the player, a walkable area, the tree as an obstacle, an exit, an
    entrance, an NPC and a pickup), the den and the moods."""
    write(project, 'project.godot', PROJECT_GODOT)
    write(project, CONFIG, json.dumps(ROOM_SETTINGS, indent=2, ensure_ascii=False) + '\n')
    put(project, MEADOW, meadow_sprite(rooms=True), export=True)
    put(project, WALKER, walker_sprite(), export=True)
    put(project, DEN, den_sprite())
    for name, mood in MOODS.items():
        write(project, 'moods/%s.json' % name, json.dumps(mood, indent=1))
    rooms = ROOM_SETTINGS['rooms']
    base, player, kinds = rooms['base_scene'], rooms['player_node'], rooms['overlay']
    write(project, base[len('res://'):], '\n'.join([
        '[gd_scene format=3]', '',
        '[ext_resource type="SpriteFrames" path="res://sprites/export/walker.tres" id="1_p"]', '',
        '[node name="Room" type="Node2D"]', '',
        '[node name="%s" type="CharacterBody2D" parent="."]' % player, 'position = Vector2(20, 140)', '',
        '[node name="AnimatedSprite2D" type="AnimatedSprite2D" parent="%s"]' % player,
        'position = Vector2(0, -32)', 'sprite_frames = ExtResource("1_p")', 'animation = &"idle"', '',
        '[node name="Feet" type="Marker2D" parent="%s"]' % player, '',
        '[node name="%s" type="CanvasLayer" parent="."]' % rooms['before_node'], '']))
    trunk = '%d, 152, %d, 152, %d, 164, %d, 164' % (TRUNK[0] - 4, TRUNK[1] + 4, TRUNK[1] + 4, TRUNK[0] - 4)
    write(project, ROOM_SCENE, '\n'.join([
        '[gd_scene format=3]', '',
        '[ext_resource type="PackedScene" path="%s" id="1_b"]' % base,
        '[ext_resource type="PackedScene" path="res://sprites/export/meadow.tscn" id="2_r"]',
        '[ext_resource type="PackedScene" path="res://sprites/export/meadow-front.tscn" id="3_f"]', '',
        '[sub_resource type="NavigationPolygon" id="N"]',
        'outlines = Array[PackedVector2Array]([PackedVector2Array(4, 132, 316, 132, 316, 160, 4, 160)])', '',
        '[sub_resource type="RectangleShape2D" id="E"]', 'size = Vector2(14, 34)', '',
        '[sub_resource type="RectangleShape2D" id="P"]', 'size = Vector2(12, 10)', '',
        '[sub_resource type="CircleShape2D" id="C"]', 'radius = 11.0', '',
        '[node name="Meadow" instance=ExtResource("1_b")]', '',
        '[node name="meadow" parent="." index="0" instance=ExtResource("2_r")]', '',
        '[node name="%s" parent="."]' % player, 'position = Vector2(34, 146)', '',
        '[node name="meadow-front" parent="." index="2" instance=ExtResource("3_f")]', '',
        '[node name="NavigationRegion2D" type="NavigationRegion2D" parent="."]', 'navigation_polygon = SubResource("N")', '',
        '[node name="Trunk" type="StaticBody2D" parent="NavigationRegion2D"]', '',
        '[node name="CollisionPolygon2D" type="CollisionPolygon2D" parent="NavigationRegion2D/Trunk"]',
        'polygon = PackedVector2Array(%s)' % trunk, '',
        '[node name="Exit to the lake" type="Area2D" parent="."]',
        '%s = "res://scenes/lake.tscn"' % kinds['exit']['property'], '',
        '[node name="CollisionShape2D" type="CollisionShape2D" parent="Exit to the lake"]',
        'position = Vector2(308, 146)', 'shape = SubResource("E")', '',
        '[node name="%slake" type="Node2D" parent="."]' % kinds['entrance']['name_prefix'], 'position = Vector2(284, 150)', '',
        '[node name="Fox" type="Area2D" parent="."]', 'position = Vector2(212, 140)', '%s = "fox"' % kinds['npc']['property'], '',
        '[node name="CollisionShape2D" type="CollisionShape2D" parent="Fox"]', 'shape = SubResource("C")', '',
        '[node name="Lantern" type="Area2D" parent="."]', 'position = Vector2(150, 154)',
        '%s = "lantern"' % kinds['pickup']['property'], '',
        '[node name="CollisionShape2D" type="CollisionShape2D" parent="Lantern"]', 'shape = SubResource("P")', '']))


def strips_project(project):
    """A game that reads PNG strips: only the lantern's, as if it came from elsewhere (no .tqsprite)."""
    write(project, CONFIG, json.dumps(STRIP_SETTINGS, indent=2) + '\n')
    os.makedirs(os.path.join(project, 'assets', 'sprites'))
    answer = strips.export(lantern_sprite(), os.path.join(project, 'lantern.tqsprite'), project)
    assert not answer['foreign'] and not answer['warnings'], answer


PROJECTS = {'plain': plain_project, 'rooms': rooms_project, 'strips': strips_project}


# ---------------------------------------------------------------- page helpers

def wait(b, condition, *args, what, timeout=15):
    """b.wait_for that fails with ShotError naming `what`."""
    try:
        return b.wait_for(condition, *args, timeout=timeout)
    except WaitTimeout as e:
        raise ShotError('%s did not happen: %s' % (what, e))


def rect(b, selector):
    r = b.rect(selector)
    if r is None:
        raise ShotError('no element matches %r' % selector)
    if r['width'] < 1 or r['height'] < 1:
        raise ShotError('%r is not shown (its box is %sx%s)' % (selector, r['width'], r['height']))
    return r


def page(b, code):
    """Evaluate code in the page's own realm, so a dynamic import shares its module instances."""
    return b.js('return window.eval(arguments[0])', code)


def run_action(b, action):
    """Run a shortcuts.js action."""
    page(b, 'import("./js/shortcuts.js").then((m) => m.run(%s, {}))' % json.dumps(action))


def open_page(b, url='index.html?nostart', path=None):
    b.goto(url)
    wait(b, READY, what='the editor loading (%s)' % url, timeout=30)
    if path:
        wait(b, '__editor.doc.path === arguments[0] && !document.querySelector("#dialog-root > *")', path,
             what='%s opening' % path, timeout=30)
    b.frames(3)


def open_file(b, path):
    open_page(b, 'index.html?file=' + path, path)


def wait_dialog(b, title):
    wait(b, 'const d = document.querySelector(arguments[0]); '
            'return !!d && d.querySelector("h2").textContent === arguments[1]',
         TOP, title, what='the dialog "%s"' % title)
    b.frames(2)


def close_dialogs(b):
    for _ in range(3):
        if not b.js('return !!document.querySelector("#dialog-root > *")'):
            return
        b.key('Escape')
        b.frames(2)
    raise ShotError('a dialog stays open after Escape')


def save(b):
    """Ctrl+S, then wait for the save status to say it saved."""
    b.key('Control+s')
    wait(b, 'const s = document.querySelector("#topbar .save-status"); '
            'return !!s && !s.hidden && /^Saved/.test(s.textContent)',
         what='Ctrl+S saving %s (save status "Saved…")' % b.js('return __editor.doc.path'), timeout=30)


def neutral_pointer(b):
    """Park the pointer on the empty part of the top bar, so nothing shows a hover state."""
    spacer = b.rect('#topbar .spacer')
    if spacer is None or spacer['width'] < 4:
        raise ShotError('no empty #topbar .spacer to park the pointer on')
    bar = rect(b, '#topbar')
    x, y = int(spacer['x'] + min(20, spacer['width'] / 2)), int(bar['y'] + bar['height'] / 2)
    b.move(x, y)
    hit = b.js('const e = document.elementFromPoint(arguments[0], arguments[1]); '
               'return e ? e.closest("button, input, select, canvas, a, [title]") === null : false', x, y)
    if not hit and not b.js('return !!document.querySelector("#dialog-root > *")'):
        raise ShotError('the parking spot (%d, %d) in #topbar .spacer is over a control now' % (x, y))


def settle(b, popup=False):
    """No toasts, cell thumbnails or (unless popup) menus; pointer parked; rendering caught up."""
    neutral_pointer(b)
    if b.js('return !!document.querySelector(".toast")'):
        page(b, 'import("./js/ui/toast.js").then((m) => m.closeToast())')
    wait(b, 'return !document.querySelector(".toast, .tl-thumb")', what='toasts and timeline thumbnails closing')
    if not popup:
        wait(b, 'return !document.querySelector("#popup-root > *")', what='menus and popovers closing')
    b.frames(4)


def union(*rects, pad=0):
    x0 = min(r['x'] for r in rects) - pad
    y0 = min(r['y'] for r in rects) - pad
    x1 = max(r['x'] + r['width'] for r in rects) + pad
    y1 = max(r['y'] + r['height'] for r in rects) + pad
    return {'x': x0, 'y': y0, 'width': x1 - x0, 'height': y1 - y0}


def capture(b, path, area=None):
    """PNG of the viewport, or of area {x, y, width, height} (viewport CSS px, clamped to it)."""
    if area is None:
        b.screenshot(path)
        return
    vw, vh = b.js('return [window.innerWidth, window.innerHeight]')
    x0, y0 = max(0, int(area['x'])), max(0, int(area['y']))
    x1 = min(vw, int(round(area['x'] + area['width'])))
    y1 = min(vh, int(round(area['y'] + area['height'])))
    if x1 - x0 < 8 or y1 - y0 < 8:
        raise ShotError('the crop %r is outside the %dx%d viewport' % (area, vw, vh))
    b.js(CLIP_JS, [x0, y0, x1 - x0, y1 - y0], CLIP_ID)
    try:
        b.screenshot(path, selector='#' + CLIP_ID)
    finally:
        b.js('document.getElementById(arguments[0])?.remove()', CLIP_ID)


def fit_viewport(b, height, condition, what, step=100, limit=1600):
    """Grow the viewport from `height` until the JS condition holds (dialogs and the timeline size
    themselves to the window)."""
    while True:
        b.set_viewport(WIDTH, height)
        b.frames(4)
        if b.js(condition):
            return
        if height >= limit:
            raise ShotError('%s even in a %dx%d window' % (what, WIDTH, height))
        height += step


def to_client(b, x, y):
    p = b.js('const p = window.__editor.view.toClient(arguments[0] + 0.5, arguments[1] + 0.5); return [p.x, p.y]', x, y)
    return int(round(p[0])), int(round(p[1]))


ALL_ROWS = ('const s = document.querySelector("#timeline .tl-scroll"); '
            'return !!s && s.scrollHeight <= s.clientHeight + 1')


def sheet_area(b):
    """The timeline from its sheet's top to its bottom, as wide as the frames and animation bars."""
    sheet = rect(b, '#timeline .tl-scroll')
    ends = b.js('return [...document.querySelectorAll("#timeline .tl-fhead, #timeline .tl-tag")]'
                '.map((e) => e.getBoundingClientRect().right)')
    if not ends:
        raise ShotError('no frame headers (#timeline .tl-fhead)')
    tl = rect(b, '#timeline')
    return {'x': tl['x'], 'y': sheet['y'], 'width': max(ends) + 28 - tl['x'], 'height': tl['y'] + tl['height'] - sheet['y']}


def add_proposal(b, layer, name, frames, box, pattern):
    """Give a layer a proposal layer from its own menu, then proposal pixels in `frames` (0-based)
    through the hook Propose fill uses: `pattern`, the JS body of (x, y, w, h, colors) => a color or
    0, over box (x, y, w, h); and switch In game on."""
    b.click_on('#timeline .tl-lhead[data-l="%d"]:not(.tl-phead) .tl-lname' % layer, button=2)
    item = '#popup-root .menu-item[data-action="proposal.add"]'
    wait(b, 'return !!document.querySelector(arguments[0])', item, what='Add proposal layer in the menu of %s' % name)
    b.click_on(item)
    row = '#timeline .tl-phead[data-l="%d"]' % layer
    wait(b, 'return !!document.querySelector(arguments[0])', row, what='the proposal row under %s' % name)
    page(b, '''import("./js/proposal.js").then((P) => {
      const ed = window.__editor, [x, y, w, h] = %s, at = (x, y, w, h, colors) => { %s };
      const px = Uint32Array.from({ length: w * h }, (_, i) => at(i %% w, Math.floor(i / w), w, h, ed.palette.colors));
      for (const f of %s) P.writeProposal(ed, %d, f, { x, y, w, h }, px);
    })''' % (json.dumps(list(box)), pattern, json.dumps(list(frames)), layer))
    wait(b, 'return document.querySelectorAll(arguments[0] + " ~ .tl-pcell.has").length >= arguments[1]', row, len(frames),
         what='the proposal marks in the frames %s' % ', '.join(str(f + 1) for f in frames))
    b.click_on(row + ' .tl-ingame')
    wait(b, 'return __editor.doc.layers[arguments[0]].proposal.inGame === true', layer, what='In game switched on')
    return row


# ---------------------------------------------------------------- shots

def shot_editor(b, path):
    open_file(b, MEADOW)
    save(b)  # so the top bar shows a save status too
    settle(b)
    points = []
    for n, _, selector, (fx, fy), (dx, dy) in BADGES:
        r = rect(b, selector)
        points.append([n, r['x'] + fx * r['width'] + dx, r['y'] + fy * r['height'] + dy])
    b.js(BADGE_JS, points, BADGES_ID)
    try:
        b.frames(2)
        capture(b, path)
    finally:
        b.js('document.getElementById(arguments[0])?.remove()', BADGES_ID)


def shot_start(b, path):
    for p in (CABIN, WALKER, MEADOW):  # the recent list: the meadow to continue with, the others below
        open_file(b, p)
    open_page(b, 'index.html')
    wait(b, 'document.querySelectorAll(".start-panel .st-continue").length === 1'
            ' && document.querySelectorAll(".start-panel .st-file").length === 2',
         what='the start panel listing Continue and two recent files')
    wait(b, '[...document.querySelectorAll(".start-panel .st-thumb")].every((t) => t.classList.contains("loaded"))',
         what='the start panel thumbnails loading')
    settle(b)
    capture(b, path, union(rect(b, '.start-panel .st-card'), pad=16))


def shot_new_dialog(b, path):
    # As in the tutorial: Sprite on the start panel, then the name lantern.
    open_page(b, 'index.html')
    b.click_on('.start-panel .st-new[data-preset="sprite"]')
    wait_dialog(b, 'New sprite')
    wait(b, 'return document.querySelector(arguments[0] + " .card.on")?.dataset.value === "sprite"', TOP,
         what='the New dialog opening with Sprite picked')
    b.click_on(TOP + ' .np-name')
    b.type_text('lantern')
    wait(b, 'const d = document.querySelector(arguments[0]); '
            'return d.querySelector(".np-source").textContent === "sprites/lantern.tqsprite" '
            '&& [...d.querySelectorAll(".np-files code")].map((c) => c.textContent).join(" ") === '
            '"lantern.png lantern.tres"', TOP,
         what='the New dialog naming sprites/lantern.tqsprite and lantern.png and .tres')
    b.js('document.activeElement?.blur()')  # no blinking caret
    settle(b)
    capture(b, path, rect(b, TOP))
    close_dialogs(b)


def shot_save_as_dialog(b, path):
    open_file(b, CABIN)
    run_action(b, 'file.save-as')
    wait_dialog(b, 'Save as')
    wait(b, 'return document.querySelector(arguments[0] + " .np-source").textContent === arguments[1]', TOP, CABIN,
         what='Save as starting from %s' % CABIN)
    b.click_on(TOP + ' .sa-rename')
    b.click_on(TOP + ' .np-name')
    b.key('Control+a')
    b.type_text('cabin')
    wait(b, 'const d = document.querySelector(arguments[0]); '
            'return d.querySelector(".np-source").textContent === "sprites/cabin.tqsprite" '
            '&& d.querySelector(".sa-files").checked && !d.querySelector(\'button[data-value="save"]\').disabled '
            '&& [...d.querySelectorAll(".np-files code")].map((c) => c.textContent).join(" ") === "cabin.png cabin.tres"',
         TOP, what='Save as renaming to sprites/cabin.tqsprite with cabin.png and cabin.tres')
    b.js('document.activeElement?.blur()')  # no blinking caret
    settle(b)
    capture(b, path, rect(b, TOP))
    close_dialogs(b)


def shot_palette(b, path):
    open_file(b, MEADOW)
    settle(b)
    capture(b, path, rect(b, '#palette-panel'))


def shot_timeline(b, path):
    try:
        open_file(b, MEADOW)
        # The timeline gives up layer rows to fit the art at a higher zoom; a taller window shows all.
        fit_viewport(b, HEIGHT, ALL_ROWS, 'the timeline does not show every layer')
        settle(b)
        capture(b, path, sheet_area(b))
    finally:
        b.set_viewport(WIDTH, HEIGHT)


def shot_proposals(b, path):
    try:
        open_file(b, MEADOW)
        # Proposal pixels for the drawings A and B of Tree: a mark in each frame that shows one of them.
        row = add_proposal(b, TREE, 'Tree', [0, 1], (120, 60, 48, 32), 'return (x + y) % 2 ? colors[40] : 0;')
        b.click_on('#timeline .tl-pcell[data-l="%d"][data-f="1"]' % TREE)
        wait(b, 'return __editor.side === "proposal" && __editor.frame === 1', what='frame 2 of the proposal row current')
        wait(b, 'return !!document.querySelector(arguments[0])', row, what='the proposal row')
        fit_viewport(b, HEIGHT, ALL_ROWS, 'the timeline does not show every row')
        settle(b)
        capture(b, path, sheet_area(b))
    finally:
        b.set_viewport(WIDTH, HEIGHT)


def shot_propose(b, path):
    try:
        open_file(b, BANDS)
        b.click_on('#timeline .tl-cell[data-l="0"][data-f="0"]')
        b.key('m')
        x, y, w, h = BANDS_HOLE
        b.drag([to_client(b, x, y), to_client(b, x + 4, y + 4), to_client(b, x + w - 1, y + h - 1)])
        wait(b, 'const s = __editor.selection?.bounds; return !!s && s.w === arguments[0] && s.h === arguments[1]', w, h,
             what='the hole selected')
        run_action(b, 'proposal.fill')
        wait_dialog(b, 'Propose fill')
        wait(b, 'return !document.querySelector(arguments[0] + " .pf-loading")', TOP, what='the sources loaded', timeout=30)
        # The dialog's own choice: the layer itself, no layer of the project's other sprites.
        chosen = b.js('return [...document.querySelectorAll(arguments[0] + " .pf-sources input:checked")].map((i) => i.dataset.source)', TOP)
        if chosen != ['self']:
            raise ShotError('Propose fill would copy from %r, not only from the layer itself' % chosen)
        b.click_on(TOP + ' button[data-value="propose"]')
        wait(b, 'const k = document.querySelector(arguments[0] + \' button[data-value="keep"]\'); return !!k && !k.hidden && !k.disabled', TOP,
             what='a proposal in the preview', timeout=60)
        b.js('document.activeElement?.blur()')
        fit_viewport(b, HEIGHT, 'const d = document.querySelector("%s .dlg-body"); '
                                'return !!d && d.scrollHeight <= d.clientHeight + 1' % TOP,
                     'the Propose fill dialog still scrolls')
        settle(b)
        capture(b, path, rect(b, TOP))
        close_dialogs(b)
    finally:
        b.set_viewport(WIDTH, HEIGHT)


def shot_export_dialog(b, path):
    try:
        open_file(b, MEADOW)
        save(b)  # so the dialog can say where Godot uses the files
        run_action(b, 'file.export-settings')
        wait_dialog(b, 'Game export')
        wait(b, 'return document.querySelector(arguments[0] + " .card.on")?.dataset.value === "layers"', TOP,
             what='Game export showing "Each layer separately" for the meadow')
        wait(b, 'const f = document.querySelector(arguments[0] + " .ex-files")?.dataset.files?.split("\\n") ?? []; '
                'return f.includes("res://sprites/export/meadow.tscn") '
                '&& f.includes("res://sprites/export/meadow-front.tscn")', TOP,
             what='Game export listing meadow.tscn and meadow-front.tscn')
        wait(b, 'return !/Looking/.test(document.querySelector(arguments[0] + " .ex-usage")?.textContent ?? "Looking")', TOP,
             what='Game export saying where Godot uses the files')
        b.js('document.activeElement?.blur()')
        fit_viewport(b, HEIGHT, 'const d = document.querySelector("%s .dlg-body"); '
                                'return !!d && d.scrollHeight <= d.clientHeight + 1' % TOP,
                     'the Game export dialog still scrolls')
        settle(b)
        capture(b, path, rect(b, TOP))
        close_dialogs(b)
    finally:
        b.set_viewport(WIDTH, HEIGHT)


def shot_save_status(b, path):
    open_file(b, WALKER)
    save(b)
    settle(b)
    b.click_on('#topbar .save-status')
    wait(b, 'return !!document.querySelector("#popup-root .status-pop")', what='the save details popover opening')
    settle(b, popup=True)
    # From the popover's left edge (what lies left of it is cut-off tool hint text) to the window's
    # right edge, so the top bar shows from Game export… to Help.
    pop = rect(b, '#popup-root .status-pop')
    area = union(rect(b, '#topbar'), pop, pad=14)
    area['width'] -= pop['x'] - area['x']
    area['x'] = pop['x']
    capture(b, path, area)
    b.key('Escape')


def shot_compare(b, path):
    # The walker remembered on the path, as after dragging its handle there.
    b.goto('index.html?nostart')
    b.js('localStorage.setItem("tq-sprite.reference", JSON.stringify({[arguments[0]]: '
         '{path: arguments[1], x: 182, y: 86, mode: "front", opacity: 100}}))', MEADOW, WALKER)
    open_file(b, MEADOW)
    wait(b, 'return window.__editor.reference?.path === arguments[0]', WALKER, what='the walker shown over the meadow',
         timeout=20)
    settle(b)
    # It plays its animation; frame 0 holds for 1.2 s, long enough for the shot.
    wait(b, 'window.__editor.reference.frame === 0', what='the reference showing its first frame')
    b.frames(2)
    capture(b, path, rect(b, '#canvas-area'))


def shot_variants(b, path):
    open_file(b, DOOR)
    run_action(b, 'sprite.variants')
    wait_dialog(b, 'Color variants')
    b.click_on(TOP + ' .va-row[data-i="%d"]' % (SCARLET + 2))
    wait(b, 'return document.querySelector(arguments[0] + " .va-row.on")?.dataset.to === arguments[1]', TOP, str(OCEAN + 2),
         what='Scarlet picked in the variant blue')
    b.js('document.activeElement?.blur()')
    settle(b, popup=True)
    capture(b, path, rect(b, TOP))
    close_dialogs(b)


def shot_rotate(b, path):
    open_file(b, DOOR)
    run_action(b, 'edit.rotate-by')
    wait_dialog(b, 'Rotate')
    wait(b, 'return document.querySelector("#ro-angle")?.value === "30" '
            '&& [...document.querySelectorAll(arguments[0] + " .card-sub")].every((s) => s.textContent)', TOP,
         what='both results at 30° in the Rotate dialog')
    b.js('document.activeElement?.blur()')
    settle(b, popup=True)
    capture(b, path, rect(b, TOP))
    close_dialogs(b)


def shot_transparency(b, path):
    open_file(b, FLASK)
    run_action(b, 'view.transparency')
    wait(b, 'window.__editor.transparency', what='the transparency view on')
    settle(b)
    capture(b, path, rect(b, '#canvas-area'))


def room_overlay_on(b, x, y):
    """Open the meadow with its room overlay remembered on and the stand-in at (x, y)."""
    b.goto('index.html?nostart')
    b.js('localStorage.setItem("tq-sprite.room-overlay", JSON.stringify({[arguments[0]]: '
         '{on: true, scene: arguments[1], x: arguments[2], y: arguments[3]}}))', MEADOW, ROOM_SCENE, x, y)
    open_file(b, MEADOW)
    wait(b, 'window.__editor.roomOverlay?.x === arguments[0] && !!window.__editor.view.standIn', x,
         what='the room overlay from %s with the stand-in at %d, %d' % (ROOM_SCENE, x, y), timeout=20)


def shot_room_overlay(b, path):
    room_overlay_on(b, TRUNK[0] - 2, 148)  # behind the tree, where the front layer covers half of it
    settle(b)
    capture(b, path, rect(b, '#canvas-area'))


def shot_moods(b, path):
    open_file(b, DEN)
    run_action(b, 'view.moods')
    wait_dialog(b, 'Moods')
    wait(b, 'return !!document.querySelector(arguments[0] + " .va-item[data-name=night]")', TOP, what='the moods listed')
    b.click_on(TOP + ' .va-item[data-name="night"]')
    b.click_on(TOP + ' .va-row[data-i="%d"]' % (STONE + 1))
    wait(b, 'return document.querySelector(arguments[0] + " .va-row.on")?.dataset.to === arguments[1]', TOP, str(TWILIGHT + 2),
         what='Warm Stone picked in the mood night')
    b.js('document.activeElement?.blur()')
    settle(b, popup=True)
    capture(b, path, rect(b, TOP))
    close_dialogs(b)


def shot_strips(b, path):
    open_page(b, 'index.html?file=' + LANTERN, 'assets/sprites/lantern.tqsprite')
    wait(b, 'return document.querySelector(".pv-canvas").dataset.frame === "0"', what='the first frame in the preview')
    b.click_on('.pv-stage')  # pause it, so the shot is the same every time
    b.key('Home')
    settle(b)
    capture(b, path)


def shot_specials(b, path):
    open_page(b, 'index.html?file=' + LANTERN, 'assets/sprites/lantern.tqsprite')
    b.js('document.querySelector(".import-banner button")?.click()')
    b.click_on('#timeline .tl-cell[data-l="0"][data-f="0"]')
    b.key('s')

    def give(x, y, key, value=None):
        b.click(*to_client(b, x, y))
        wait(b, 'return !!document.querySelector(".sv-pop")', what='the special values of a pixel')
        b.click_on('.sv-chip[data-key="%s"]' % key)
        if value is not None:
            b.type_text(value)
        b.js('document.activeElement?.dispatchEvent(new Event("change", {bubbles: true}))')
    give(11, 2, 'hand')
    b.key('Escape')
    give(11, 12, 'light', '40')
    b.click_on('.sv-chip[data-key="sparks"]')
    b.js('document.activeElement?.blur()')
    settle(b, popup=True)
    capture(b, path, rect(b, '#canvas-area'))
    b.key('Escape')


def shot_readme_editor(b, path):
    try:
        b.set_viewport(WIDTH, README_HEIGHT)
        open_file(b, MEADOW)
        save(b)
        b.click_on('#timeline .tl-cell[data-l="%d"][data-f="2"]' % MEADOW_LAYERS.index('Clouds'))  # the bird is in frame 3
        wait(b, 'return __editor.frame === 2', what='frame 3 current')
        settle(b)
        capture(b, path)
    finally:
        b.set_viewport(WIDTH, HEIGHT)


def shot_readme_everything(b, path):
    try:
        b.set_viewport(WIDTH, README_HEIGHT)
        room_overlay_on(b, TRUNK[0] - 2, 148)
        # A proposal for every drawing of Tree: a bush beside the trunk.
        add_proposal(b, TREE, 'Tree', [TREE_CELS.index(d) for d in sorted(set(TREE_CELS))], (104, 138, 30, 22),
                     'const d = Math.hypot((x - w / 2) / (w / 2), (y - h) / h); '
                     'return d > 1 ? 0 : colors[d > 0.8 || (x + y) %% 3 === 0 ? %d : %d];' % (CANOPY + 2, LEAF + 2))
        save(b)
        b.key('k')  # the first color variant
        wait(b, 'return __editor.variant?.name === "autumn"', what='the color variant autumn shown')
        run_action(b, 'view.moods')
        wait_dialog(b, 'Moods')
        wait(b, 'return !!document.querySelector(arguments[0] + " .va-item[data-name=dusk]")', TOP, what='the moods listed')
        b.click_on(TOP + ' .va-item[data-name="dusk"]')
        b.click_on(TOP + ' button[data-value="done"]')
        wait(b, 'return !document.querySelector("#dialog-root > *") && __editor.mood?.name === "dusk"', what='the mood dusk shown')
        b.click_on('#timeline .tl-pcell[data-l="%d"][data-f="2"]' % TREE)
        wait(b, 'return __editor.side === "proposal" && __editor.frame === 2', what='frame 3 of the proposal row current')
        settle(b)
        # The menu of a frame of Tree: its drawings to show there, with their pictures.
        b.click_on('#timeline .tl-cell[data-l="%d"][data-f="6"]:not(.tl-pcell)' % TREE, button=2)
        wait(b, 'return !!document.querySelector("#popup-root .menu-item")', what='the menu of a frame of Tree')
        settle(b, popup=True)
        capture(b, path)
        b.key('Escape')
    finally:
        b.set_viewport(WIDTH, HEIGHT)


# (name, the project it runs in, the function)
SHOTS = [
    ('editor', 'plain', shot_editor),
    ('start', 'plain', shot_start),
    ('new-dialog', 'plain', shot_new_dialog),
    ('save-as-dialog', 'plain', shot_save_as_dialog),
    ('palette', 'plain', shot_palette),
    ('timeline', 'plain', shot_timeline),
    ('proposals', 'plain', shot_proposals),
    ('propose', 'plain', shot_propose),
    ('export-dialog', 'plain', shot_export_dialog),
    ('save-status', 'plain', shot_save_status),
    ('compare', 'plain', shot_compare),
    ('variants', 'plain', shot_variants),
    ('rotate', 'plain', shot_rotate),
    ('transparency', 'plain', shot_transparency),
    ('room-overlay', 'rooms', shot_room_overlay),
    ('moods', 'rooms', shot_moods),
    ('strips', 'strips', shot_strips),
    ('specials', 'strips', shot_specials),
    ('readme-editor', 'plain', shot_readme_editor),
    ('readme-everything', 'rooms', shot_readme_everything),
]


# ---------------------------------------------------------------- main

def _sigterm(signum, frame):
    raise SystemExit(128 + signum)  # unwinds the context managers, so Firefox and the server stop


def print_errors(b):
    errors = b.errors()
    if errors:
        print('    console errors:\n' + '\n'.join('      ' + x for x in errors))


def run(names, out, headed):
    os.makedirs(out, exist_ok=True)
    written = []
    tmp = tempfile.mkdtemp(prefix='tumeric-sprite-shots-')
    try:
        with contextlib.ExitStack() as stack:
            servers = {}
            for kind in dict.fromkeys(kind for name, kind, _ in SHOTS if name in names):
                project = os.path.join(tmp, kind)
                PROJECTS[kind](project)
                servers[kind] = stack.enter_context(Server(project))
            b = stack.enter_context(Firefox(width=WIDTH, height=HEIGHT, headless=not headed))
            for name, kind, func in SHOTS:
                if name not in names:
                    continue
                b.base_url = servers[kind].url
                path = os.path.join(out, name + '.png')
                try:
                    func(b, path)
                except (ShotError, WaitTimeout, MarionetteError, ValueError) as e:
                    failed = os.path.join(tempfile.gettempdir(), 'tumeric-sprite-shot-failed-%s.png' % name)
                    try:
                        b.screenshot(failed)
                    except (MarionetteError, OSError):
                        failed = None
                    print('FAILED %s.png: %s' % (name, e))
                    if failed:
                        print('    the page at that moment: %s' % failed)
                    print_errors(b)
                    return 1
                finally:
                    try:  # what a shot leaves behind (recent files, Compare with) stays out of the next
                        b.js('localStorage.clear(); sessionStorage.clear()')
                    except MarionetteError:
                        pass
                size = os.path.getsize(path)
                written.append((name, size))
                print('%-22s %4d KB%s' % (name + '.png', round(size / 1024),
                                         '  -- over %d KB' % (MAX_BYTES // 1024) if size > MAX_BYTES else ''))
                print_errors(b)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    big = [n for n, s in written if s > MAX_BYTES]
    over = ', %d over %d KB' % (len(big), MAX_BYTES // 1024) if big else ''
    print('%d screenshots in %s%s' % (len(written), out, over))
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--out', default=OUT_DIR, help='folder for the PNGs (default web/documentation/img)')
    ap.add_argument('--only', help='comma-separated shot names, e.g. editor,timeline (default: all)')
    ap.add_argument('--headed', action='store_true', help='show the Firefox window (debugging)')
    args = ap.parse_args()
    known = [n for n, _, _ in SHOTS]
    names = known if not args.only else [re.sub(r'\.png$', '', n.strip()) for n in args.only.split(',') if n.strip()]
    unknown = [n for n in names if n not in known]
    if unknown:
        ap.error('unknown shot(s) %s; known: %s' % (', '.join(unknown), ', '.join(known)))
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, _sigterm)
    try:
        return run(set(names), os.path.abspath(args.out), args.headed)
    except KeyboardInterrupt:
        print('Interrupted.')
        return 130
    except (ShotError, RuntimeError, OSError) as e:
        print('make_doc_screenshots: %s' % e)
        return 2


if __name__ == '__main__':
    sys.exit(main())
