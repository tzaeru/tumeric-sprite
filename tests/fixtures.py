"""Throwaway projects and an editor server for end-to-end tests (stdlib only).

    from fixtures import make_project, temp_project, Server
    with temp_project() as project, Server(project) as server:
        print(server.url)                      # http://127.0.0.1:<free port>/
        status, body = server.request('GET', '/api/files')

make_project(dir) builds a project out of what this repository holds: the palette bundled with the
editor, a tumeric-sprite.json that sets up rooms and moods (SETTINGS), sprites/*.aseprite|*.ase
sources generated here (aseprite_files) and a minimal project.godot. Server runs server.py with
TUMERIC_SPRITE_PROJECT=<project>.

The Aseprite builders at the end (ase_file and its chunks) write files by hand, in any color mode
and with the old chunk kinds; tests/test_aseprite.py uses them too.
"""
import contextlib
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zlib

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
EDITOR_DIR = os.path.dirname(TESTS_DIR)
SERVER_PY = os.path.join(EDITOR_DIR, 'server.py')
PALETTE = os.path.join(EDITOR_DIR, 'spritelib', 'tumeric-256.gpl')  # the palette bundled with the editor
STARTUP_TIMEOUT = 15  # seconds for server.py to answer

try:
    from browser import child_process_kwargs, free_port, stop_process
except ImportError:  # imported as tests.fixtures, by the unit tests
    from .browser import child_process_kwargs, free_port, stop_process

PROJECT_GODOT = """; Engine configuration file (sprite-editor test fixture).

config_version=5

[application]

config/name="fixture"
"""

# The fixture project's tumeric-sprite.json: a made-up game with rooms and moods, which is what the
# end-to-end tests of those features work in. Tests take its names from here.
SETTINGS = {
    'palette': 'tumeric-256.gpl',
    'ramps': {'size': 5, 'count': 50},
    'sprites_dir': 'sprites',
    'export_dir': 'sprites/export',
    'skip_dirs': ['storyboard', 'build', 'export'],
    'open_skip_png': ['sprites/export/', 'sprites/sheets/', 'gui/'],
    'untitled': {'w': 70, 'h': 70},
    'default_preset': 'character',
    'presets': [
        {'id': 'room', 'title': 'Room', 'w': 480, 'h': 270, 'text': 'One screen. Layers export separately, plus a scene.',
         'export': {'mode': 'layers', 'scene': True}, 'layer': 'Background', 'hint': 'A background with depth layers'},
        {'id': 'wide', 'title': 'Wide room', 'w': 960, 'h': 270, 'text': 'Two screens wide, for a room that scrolls.',
         'export': {'mode': 'layers', 'scene': True}, 'layer': 'Background'},
        {'id': 'character', 'title': 'Character', 'w': 70, 'h': 70, 'text': 'With animations. Plus a scene.',
         'export': {'mode': 'sprite', 'scene': True}, 'hint': 'With animations: idle, walk…'},
        {'id': 'prop', 'title': 'Prop', 'w': 32, 'h': 32, 'text': 'An object in a room. Plus a scene.',
         'export': {'mode': 'sprite', 'scene': True}, 'hint': 'An object in a room'},
        {'id': 'icon', 'title': 'Icon', 'w': 16, 'h': 16, 'text': 'Items, buttons, cursors.',
         'export': {'mode': 'sprite'}, 'hint': 'Items, buttons, cursors'},
    ],
    'rooms': {
        'base_scene': 'res://scenes/base-room.tscn',
        'player_node': 'Player',
        'before_node': 'HUD',
        'light_property': 'light_mask',
        'storyboard': 'storyboard/data/storyboard.json',
        'new_room_hint': 'make one in Godot with Scene → New Inherited Scene',
        'overlay': {
            'exit': {'property': 'leads_to', 'script': 'exit.gd'},
            'npc': {'property': 'npc'},
            'pickup': {'property': 'item'},
            'entrance': {'name_prefix': 'From '},
        },
    },
    'moods': {
        'dir': 'moods',
        'fade_ms': 800,
        'hint': 'The game shows it in a room whose mood is “{name}”.',
    },
}


def make_project(tmpdir, settings=SETTINGS):
    """Fill tmpdir with a minimal project: the palette, the settings (None: no tumeric-sprite.json,
    so every default), .aseprite sources and a project.godot."""
    os.makedirs(os.path.join(tmpdir, 'sprites'), exist_ok=True)
    shutil.copy2(PALETTE, os.path.join(tmpdir, 'tumeric-256.gpl'))
    for name, data in aseprite_files().items():
        with open(os.path.join(tmpdir, 'sprites', name), 'wb') as f:
            f.write(data)
    with open(os.path.join(tmpdir, 'project.godot'), 'w', encoding='utf-8') as f:
        f.write(PROJECT_GODOT)
    if settings is not None:
        with open(os.path.join(tmpdir, 'tumeric-sprite.json'), 'w', encoding='utf-8') as f:
            json.dump(settings, f, indent=2, ensure_ascii=False)
    return tmpdir


@contextlib.contextmanager
def temp_project(prefix='tq-fixture-'):
    """make_project() in a fresh temp dir that is deleted afterwards."""
    tmp = tempfile.mkdtemp(prefix=prefix)
    try:
        yield make_project(tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


class Server:
    """The editor's server on a free port.

    .url (with trailing slash), .port, .game_dir (the project); log() returns its output."""

    def __init__(self, game_dir):
        self.game_dir = os.path.abspath(game_dir)
        self.port = None
        self.url = None
        self.proc = None
        self._log_file = None
        self._log_text = ''

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *exc):
        self.stop()

    def start(self):
        try:
            self._start_server()
        except BaseException:
            self.stop()
            raise
        return self

    def _start_server(self):
        for attempt in range(3):
            self.port = free_port()
            self.url = 'http://127.0.0.1:%d/' % self.port
            self._log_file = tempfile.NamedTemporaryFile(prefix='tq-server-', suffix='.log', delete=False)
            env = dict(os.environ, TUMERIC_SPRITE_PROJECT=self.game_dir,
                       TUMERIC_SPRITE_RECOVERY=os.path.join(self.game_dir, '.tq-recovery'),
                       PYTHONUNBUFFERED='1', PYTHONDONTWRITEBYTECODE='1')
            self.proc = subprocess.Popen(
                [sys.executable, SERVER_PY, '--port', str(self.port), '--host', '127.0.0.1'],
                cwd=EDITOR_DIR, env=env, stdin=subprocess.DEVNULL, stdout=self._log_file,
                stderr=subprocess.STDOUT, **child_process_kwargs())
            if self._wait_ready():
                return
            # Exited early: most likely a port race with another run; retry on a new port.
            output = self.log()
            if 'Address already in use' not in output or attempt == 2:
                raise RuntimeError('server.py exited with %s before answering:\n%s'
                                   % (self.proc.returncode, output))
            self._drop_log()

    def _wait_ready(self):
        deadline = time.monotonic() + STARTUP_TIMEOUT
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                return False
            try:
                urllib.request.urlopen(self.url + 'api/files', timeout=2).close()
                return True
            except urllib.error.HTTPError:
                return True  # it answered; the tests will report what is wrong
            except (urllib.error.URLError, ConnectionError, OSError):
                time.sleep(0.05)
        raise RuntimeError('server.py did not answer GET /api/files within %ss:\n%s'
                           % (STARTUP_TIMEOUT, self.log()))

    def stop(self):
        if self.proc is not None:
            stop_process(self.proc)
            self.proc = None
        self._drop_log()

    def _drop_log(self):
        if self._log_file is not None:
            self._log_text = self.log()
            self._log_file.close()
            try:
                os.unlink(self._log_file.name)
            except OSError:
                pass
            self._log_file = None

    def log(self):
        """Server stdout+stderr; kept after stop()."""
        if self._log_file is not None:
            with open(self._log_file.name, encoding='utf-8', errors='replace') as f:
                return f.read()
        return self._log_text

    def request(self, method, path, body=None, timeout=30):
        """HTTP request against the server -> (status, parsed JSON or text). body: dict/list -> JSON."""
        data = None
        headers = {} if method == 'GET' else {'Content-Type': 'application/json'}  # the API wants it
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body).encode('utf-8')
        req = urllib.request.Request(self.url.rstrip('/') + '/' + path.lstrip('/'), data=data,
                                     method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status, raw, ctype = resp.status, resp.read(), resp.headers.get('Content-Type', '')
        except urllib.error.HTTPError as e:
            status, raw, ctype = e.code, e.read(), e.headers.get('Content-Type', '')
        text = raw.decode('utf-8', errors='replace')
        if 'json' in ctype:
            try:
                return status, json.loads(text)
            except ValueError:
                pass
        return status, text


# ---------------------------------------------------------------- .aseprite files, built by hand

def chunk(ctype, body):
    return struct.pack('<IH', len(body) + 6, ctype) + body


def string(text):
    raw = text.encode('utf-8')
    return struct.pack('<H', len(raw)) + raw


def layer_chunk(name, flags=3, ltype=0, level=0, blend=0, opacity=255):
    """flags: 1 visible, 2 editable (not locked), 8 background, 64 reference."""
    return chunk(0x2004, struct.pack('<HHHHHHB3x', flags, ltype, level, 0, 0, blend, opacity) + string(name))


def cel_chunk(layer, x, y, w, h, pixels, compressed=True, opacity=255, z=0):
    head = struct.pack('<HhhBHh5xHH', layer, x, y, opacity, 2 if compressed else 0, z, w, h)
    return chunk(0x2005, head + (zlib.compress(pixels) if compressed else pixels))


def linked_chunk(layer, frame, x=0, y=0):
    """A cel that shows the cel of an earlier frame. x, y: where that cel is; Aseprite takes a link
    with another position for a copy moved there."""
    return chunk(0x2005, struct.pack('<HhhBHh5xH', layer, x, y, 255, 1, 0, frame))


def old_palette_chunk(colors, six_bit=False, skip=0, ctype=None):
    """0x0004 (0-255) or, with six_bit, 0x000B (0-63; the spec document calls it 0x0011)."""
    body = struct.pack('<HBB', 1, skip, len(colors) % 256)
    for c in colors:
        body += bytes(c)
    return chunk(ctype or (0x000B if six_bit else 0x0004), body)


def new_palette_chunk(colors):
    body = struct.pack('<III8x', len(colors), 0, len(colors) - 1)
    for i, c in enumerate(colors):
        body += struct.pack('<HBBBB', 1, *c, 255) + string(f'Color {i}')
    return chunk(0x2019, body)


def tags_chunk(tags):
    """tags: (name, from, to, direction code, repeat, deprecated rgb)."""
    body = struct.pack('<H8x', len(tags))
    for name, f0, f1, direction, repeat, rgb in tags:
        body += struct.pack('<HHBH6xBBBx', f0, f1, direction, repeat, *rgb) + string(name)
    return chunk(0x2018, body)


def user_data_chunk(rgb=None, text=None):
    flags = (1 if text is not None else 0) | (2 if rgb is not None else 0)
    body = struct.pack('<I', flags)
    if text is not None:
        body += string(text)
    if rgb is not None:
        body += struct.pack('<BBBB', *rgb, 255)
    return chunk(0x2020, body)


def ase_file(width, height, depth, frames, tindex=0, flags=1, speed=100, old_counts=False):
    """frames: [(duration, [chunk, ...]), ...]"""
    out = b''
    for duration, chunks in frames:
        body = b''.join(chunks)
        new = 0 if old_counts else len(chunks)
        out += struct.pack('<IHHH2xI', 16 + len(body), 0xF1FA, len(chunks), duration, new) + body
    header = struct.pack('<IHHHHHIHIIB3xHBBhhHH84x', 128 + len(out), 0xA5E0, len(frames), width, height,
                         depth, flags, speed, 0, 0, tindex, 256, 1, 1, 0, 0, 16, 16)
    return header + out


# ---------------------------------------------------------------- the fixture project's sources

class _Indexed:
    """A canvas of palette indices to draw simple shapes on; index 0 is nothing."""

    def __init__(self, width, height):
        self.width, self.height = width, height
        self.rows = [bytearray(width) for _ in range(height)]

    def rect(self, x, y, w, h, index):
        x0, x1 = max(0, x), min(self.width, x + w)
        for row in self.rows[max(0, y):max(0, y + h)]:
            row[x0:x1] = bytes([index]) * max(0, x1 - x0)
        return self

    def bands(self, x, y, w, h, indices):
        """Horizontal bands, one per index, that fill the rectangle."""
        for i, index in enumerate(indices):
            top = y + h * i // len(indices)
            self.rect(x, top, w, y + h * (i + 1) // len(indices) - top, index)
        return self

    def checker(self, x, y, w, h, size, a, b=None, shift=0):
        """A checkerboard of size x size squares in the indices a and b (None: every other one is
        left as it is), moved `shift` pixels to the right."""
        for yy in range(max(0, y), min(self.height, y + h)):
            for xx in range(max(0, x), min(self.width, x + w), 1):
                index = a if ((xx - x - shift) // size + (yy - y) // size) % 2 == 0 else b
                if index is not None:
                    self.rows[yy][xx] = index
        return self

    def bounds(self):
        """(x, y, w, h) of what is drawn."""
        rows = self.rows
        used = [i for i, row in enumerate(rows) if row.strip(b'\0')]
        top, bottom = used[0], used[-1] + 1
        left = min(len(row) - len(row.lstrip(b'\0')) for row in rows[top:bottom] if row.strip(b'\0'))
        right = max(len(row.rstrip(b'\0')) for row in rows[top:bottom])
        return left, top, right - left, bottom - top

    def cel(self, layer, whole=False):
        """The cel chunk of what is drawn, cropped to it (whole: the full canvas, index 0 included)."""
        x, y, w, h = (0, 0, self.width, self.height) if whole else self.bounds()
        return cel_chunk(layer, x, y, w, h, b''.join(row[x:x + w] for row in self.rows[y:y + h]))


def _palette_chunk():
    """The bundled palette as the old palette chunk 0x0004, which 8-bit files made by older Aseprite
    versions carry."""
    colors = []
    with open(PALETTE, encoding='utf-8') as f:
        for line in f:
            parts = line.split()
            if len(parts) >= 3 and all(p.isdigit() for p in parts[:3]):
                colors.append(tuple(int(p) for p in parts[:3]))
    assert len(colors) == 256, 'the bundled palette has 256 colors'
    return old_palette_chunk(colors)


def _screen(palette):
    """screen1.aseprite: a 480x270 room in bands, blocks and checkerboards. 7 frames of 250 ms, the
    animation CloudShift over all of them, and 9 layers, all locked but Big Tree. Bottom first, with
    the drawing each frame shows: Sky AAAAAAA, Cloud3 AAAAAAA, Cloud2 AAAAAAA, Cloud1 ABBCCCC,
    Terrain ABCDEFG, Background trees AAAAAAA, Tree Shadow AABBCDB, Big Tree ABCDEEF, Blur Layer
    AAAAAAA. Sky covers the canvas, so every pixel of the picture is opaque."""
    W, H = 480, 270

    def canvas():
        return _Indexed(W, H)

    def cloud1(k):
        c = canvas()
        for i in range(5):
            c.rect(40 + k + i * 84, 32 + (i % 2) * 20, 64, 14, 250).rect(46 + k + i * 84, 44 + (i % 2) * 20, 52, 4, 220)
        return c

    def terrain(k):
        return (canvas().bands(0, 150, W, 120, [117, 126, 123, 132])
                .checker(0, 150, W, 8, 8, 126, 117, shift=k).rect(60 + 40 * k, 200, 24, 6, 103))

    def shadow(x):
        return canvas().rect(x + 20, 238, 100, 6, 128).rect(x, 244, 140, 12, 128).rect(x + 20, 256, 100, 6, 128)

    def tree(k):
        c = canvas().rect(196, 110, 28, 152, 97).rect(204, 110, 6, 152, 103)
        c.rect(140, 10, 140, 110, 123).checker(140, 10, 140, 110, 10, 126).rect(160, 0, 100, 10, 128)
        return c.rect(150 + 18 * k, 30 + 6 * k, 12, 12, 117)  # a bright leaf that moves from drawing to drawing

    trees = canvas()
    for i in range(9):
        trees.rect(18 + i * 52, 118, 8, 40, 88).rect(4 + i * 52, 70 + (i % 3) * 8, 36, 50, 132)
    drawings = [  # (layer, flags, [drawing], the drawing each frame shows)
        ('Sky', 1, [canvas().bands(0, 0, W, H, [160, 160, 155, 155, 205, 220, 140, 141, 141])], [0] * 7),
        ('Cloud3', 1, [canvas().rect(150, 7, 70, 30, 250).rect(160, 31, 50, 6, 220)], [0] * 7),
        ('Cloud2', 1, [canvas().rect(300, 14, 120, 24, 250).checker(300, 30, 120, 8, 4, 220)], [0] * 7),
        ('Cloud1', 1, [cloud1(0), cloud1(2), cloud1(5)], [0, 1, 1, 2, 2, 2, 2]),
        ('Terrain', 1, [terrain(k) for k in range(7)], list(range(7))),
        ('Background trees', 1, [trees], [0] * 7),
        ('Tree Shadow', 1, [shadow(x) for x in (102, 101, 99, 100)], [0, 0, 1, 1, 2, 3, 1]),
        ('Big Tree', 3, [tree(k) for k in range(6)], [0, 1, 2, 3, 4, 4, 5]),
        ('Blur Layer', 1, [canvas().checker(0, 0, W, 12, 2, 220).checker(0, 258, W, 12, 2, 132)], [0] * 7),
    ]
    frames = []
    for f in range(7):
        chunks = []
        if f == 0:
            chunks += [palette] + [layer_chunk(name, flags) for name, flags, _, _ in drawings]
            chunks.append(tags_chunk([('CloudShift', 0, 6, 0, 0, (0, 0, 0))]))
        for li, (_, _, images, shows) in enumerate(drawings):
            image, first = images[shows[f]], shows.index(shows[f])
            # A drawing shown again is a linked cel, as Aseprite saves it.
            chunks.append(image.cel(li) if first == f else linked_chunk(li, first, *image.bounds()[:2]))
        frames.append((250, chunks))
    return ase_file(W, H, 8, frames, speed=250)


def _character(palette):
    """main-character.aseprite: a 70x70 figure of blocks on one layer; 4 frames of 1500, 150, 150
    and 1200 ms, each its own drawing, under the animation PingPong."""
    frames = []
    for f, duration in enumerate((1500, 150, 150, 1200)):
        c = _Indexed(70, 70)
        c.rect(28, 4 + (f > 0), 15, 4, 24).rect(28, 8, 15, 13, 21)  # hair that settles, a head
        c.rect(31, 13, 2, 2 - (f == 3), 251).rect(38, 13, 2, 2 - (f == 3), 251)  # eyes, half shut in the last frame
        c.rect(26, 21, 19, 26, 68).checker(26, 39, 19, 8, 2, 69).rect(28, 47, 6, 22, 82).rect(37, 47, 6, 22, 82)
        c.rect(28, 66, 7, 3, 44).rect(37, 66, 7, 3, 44)
        c.rect(24 + (f == 3), 22, 3, 16 - 2 * f, 22).rect(45, 22, 2, 16 - 2 * (f % 2), 22)  # the arms move
        chunks = [palette, layer_chunk('Layer 1'), tags_chunk([('PingPong', 0, 3, 2, 0, (0, 0, 0))])] if f == 0 else []
        frames.append((duration, chunks + [c.cel(0)]))
    return ase_file(70, 70, 8, frames, speed=1500)


def _bedroom(palette):
    """bedroom-01.aseprite: one opaque 480x270 picture, a wall in bands over a checkered floor."""
    c = _Indexed(480, 270).bands(0, 0, 480, 180, [5, 5, 7, 7, 14]).checker(0, 180, 480, 90, 30, 91, 88)
    c.rect(40, 40, 90, 70, 155).rect(82, 40, 6, 70, 24).rect(40, 72, 90, 6, 24)  # a window
    c.rect(250, 150, 190, 60, 82).rect(250, 130, 40, 30, 5).rect(250, 200, 190, 14, 24)  # a bed
    return ase_file(480, 270, 8, [(100, [palette, layer_chunk('Layer 1'), c.cel(0, whole=True)])])


def _palette_swatches(palette):
    """main-palette.ase: every palette color once, 16x16, on a background layer."""
    return ase_file(16, 16, 8, [(100, [palette, layer_chunk('Background', flags=1 | 2 | 8),
                                       cel_chunk(0, 0, 0, 16, 16, bytes(range(256)))])])


_files = {}


def aseprite_files():
    """{file name: bytes} of the fixture project's sprites/*.aseprite and *.ase: 8-bit indexed files
    with the old palette chunk, drawn here in the bundled palette's colors. Built once."""
    if not _files:
        palette = _palette_chunk()
        _files.update({'screen1.aseprite': _screen(palette), 'main-character.aseprite': _character(palette),
                       'bedroom-01.aseprite': _bedroom(palette), 'main-palette.ase': _palette_swatches(palette)})
    return dict(_files)
