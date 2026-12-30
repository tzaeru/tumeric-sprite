"""A project whose game reads PNG strips and has no use for Godot: a link to a strip opens it with its
frames and its glow, saving writes the game's files where they are, and nobody's picture is replaced
unasked. Nothing on screen speaks of Godot.

    python3 tests/run_browser_tests.py --e2e -k strips [--artifacts DIR]
"""
import json
import os
import shutil
import sys

E2E_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, E2E_DIR)
sys.path.insert(0, os.path.dirname(os.path.dirname(E2E_DIR)))  # the editor's folder, for spritelib
from spritelib import gpl, png, project as settings  # noqa: E402
from test_dialogs import (TOP, click_button, editor, paint, pixel, ready, run_action, save_status, shot,  # noqa: E402
                          wait_dialog, wait_no_dialog, wait_saved)
from test_generic import shown  # noqa: E402
from test_timeline import click_menu, right_click  # noqa: E402

COLORS = gpl.load_gpl(settings.BUNDLED_PALETTE).colors
BODY, EYE, ODD = (bytes((*c, 255)) for c in (COLORS[57], COLORS[20], (1, 2, 3)))
W, H, N = 12, 8, 4


def strip(folder, name, color, box):
    """name@4.png: in each frame a box of one color, a pixel further down every other frame."""
    x0, y0, x1, y1 = box
    rgba = b''.join(color if x0 <= x < x1 and y0 <= y - f % 2 < y1 else bytes(4)
                    for y in range(H) for f in range(N) for x in range(W))
    with open(os.path.join(folder, name), 'wb') as f:
        f.write(png.encode_rgba(W * N, H, rgba))


def strips_project(root):
    """Pictures and a data file of a game that reads strips, and nothing else."""
    for name in os.listdir(root):
        path = os.path.join(root, name)
        (shutil.rmtree if os.path.isdir(path) else os.unlink)(path)
    art = os.path.join(root, 'art')
    os.makedirs(art)
    strip(art, 'bat@4.png', BODY, (2, 1, 10, 6))
    strip(art, 'bat@4.glow.png', EYE, (4, 2, 6, 4))
    strip(art, 'moth@4.png', ODD, (2, 1, 10, 6))
    with open(os.path.join(root, 'foes.json'), 'w', encoding='utf-8') as f:
        json.dump({'foes': [{'looks': 'bat', 'fps': 13}]}, f)
    with open(os.path.join(root, settings.CONFIG), 'w', encoding='utf-8') as f:
        json.dump({'sprites_dir': 'art', 'export_dir': 'art', 'godot': False,
                   'strips': {'speeds_in': [{'file': 'foes.json', 'name': 'looks', 'fps': 'fps'}]}}, f)


def files(root):
    return sorted(f for f in os.listdir(os.path.join(root, 'art')))


def read(root, name):
    with open(os.path.join(root, 'art', name), 'rb') as f:
        return f.read()


def color_at(root, name, x, y):
    w, _, rgba = png.decode(read(root, name))
    return rgba[(y * w + x) * 4:][:4]


def assert_no_godot(b, where):
    lines = [x for x in shown(b).split('\n') if 'godot' in x.lower() or 'res://' in x or '.tres' in x]
    assert not lines, '%s speaks of Godot: %s' % (where, lines)


def test_a_link_to_a_strip_and_back_into_the_game(browser, server, project, artifacts):
    b = browser
    before = read(project, 'bat@4.png')
    ready(b, 'index.html?file=art/bat@4.png')
    assert editor(b, '[e.doc.width, e.doc.height, e.doc.frames.length, e.doc.path]') == [W, H, N, 'art/bat.tqsprite']
    assert editor(b, '[e.currentLayer().name, ...e.doc.layers.map((l) => l.glow)]') == ['Image', False, True]
    b.wait_for('return /13 fps in the game/.test(document.querySelector(".pv-caption").textContent)', message='the speed')
    # The preview lights the eyes and dims the rest.
    lit = b.js('const c = document.querySelector(".pv-canvas"); const t = document.createElement("canvas"); t.width = c.width; t.height = c.height;'
               'const g = t.getContext("2d"); g.drawImage(c, 0, 0); const s = Math.floor(c.width / 12);'
               'const at = (x, y) => { const p = g.getImageData((c.width - 12 * s) / 2 + (x + 0.5) * s, (c.height - 8 * s) / 2 + (y + 0.5) * s, 1, 1).data; return p[0] + p[1] + p[2]; };'
               'return [at(4, 3), at(8, 5)]')  # inside the boxes in every frame
    assert lit[0] > sum(EYE[:3]) * 0.9 and lit[1] < sum(BODY[:3]), lit
    shot(b, artifacts, 'strip')

    # Saved as it was: the sprite appears, the pictures stay to the byte, and nothing is asked.
    run_action(b, 'file.save')
    b.wait_for('return /exported 2 files/.test(document.querySelector(".save-status").textContent)', message='the save')
    assert files(project) == ['bat.tqsprite', 'bat@4.glow.png', 'bat@4.png', 'moth@4.png']
    assert read(project, 'bat@4.png') == before

    # Painted on: somebody else's picture is replaced after one question.
    paint(b, 0, 0)
    b.key('Control+s')
    wait_dialog(b, 'Replace the game’s picture?')
    assert_no_godot(b, 'the question')
    shot(b, artifacts, 'strip-replace')
    click_button(b, '')  # Not now
    wait_no_dialog(b)
    assert 'not in the game yet' in save_status(b) and read(project, 'bat@4.png') == before
    paint(b, 1, 0)
    b.key('Control+s')
    wait_saved(b)
    b.frames(3)
    assert not b.js('return !!document.querySelector("#dialog-root > *")'), 'asked once'
    b.click_on('#topbar .save-status')
    b.wait_for('!!document.querySelector(".status-pop .gr-replace")')
    assert_no_godot(b, 'the save details')
    b.click_on('.status-pop .gr-replace')
    wait_dialog(b, 'Replace the game’s picture?')
    click_button(b, 'replace')
    wait_no_dialog(b)
    b.wait_for('return /^Exported 2 files/.test(document.querySelector(".save-status").textContent)', message='the export')
    assert color_at(project, 'bat@4.png', 1, 0)[3] == 255
    kept = os.path.join(project, '.tq-recovery', 'replaced')
    with open(os.path.join(kept, os.listdir(kept)[0]), 'rb') as f:
        assert f.read() == before

    # From now on they are the sprite's own: a new Glow layer and one frame less, without a question.
    run_action(b, 'layer.new')
    b.key('Escape')
    right_click(b, '.tl-lhead[data-l="1"] .tl-lname')
    assert_no_godot(b, 'the layer menu')
    click_menu(b, 'Glow layer (shines in the game)')
    assert editor(b, '[e.layer, e.doc.layers[1].glow, e.doc.layers[1].reference]') == [1, True, True]
    paint(b, 3, 5)
    run_action(b, 'frame.delete')
    assert editor(b, 'e.doc.frames.length') == N - 1
    run_action(b, 'frame.prev')
    paint(b, 3, 5)
    b.key('Control+s')
    wait_saved(b)
    assert files(project) == ['bat.tqsprite', 'bat@3.glow.png', 'bat@3.png', 'moth@4.png'], files(project)
    assert any(color_at(project, 'bat@3.glow.png', 3 + f * W, 5)[3] for f in range(N - 1))
    run_action(b, 'file.export-settings')
    wait_dialog(b, 'Game export')
    assert b.js('return document.querySelector(arguments[0] + " .ex-files").dataset.files', TOP) == \
        'res://art/bat@3.png\nres://art/bat@3.glow.png'
    assert b.js('return [...document.querySelectorAll(arguments[0] + " .card")].map((c) => c.dataset.value)', TOP) == ['strip']
    assert_no_godot(b, 'Game export')
    shot(b, artifacts, 'strip-export')


test_a_link_to_a_strip_and_back_into_the_game.project = strips_project


def test_links_that_need_a_question(browser, server, project, artifacts):
    b = browser
    # Colors the palette does not have: kept or changed, as the user says.
    for answer, color in (('keep', ODD), ('snap', None)):
        b.goto('index.html?file=art/moth@4.png')
        wait_dialog(b, 'Keep its colors?')
        shot(b, artifacts, 'strip-colors')
        click_button(b, answer)
        wait_no_dialog(b)
        b.wait_for('return window.__editor.doc?.path === "art/moth.tqsprite"')
        there = pixel(b, 4, 3) & 0xffffff
        assert (there == int.from_bytes(ODD[:3], 'little')) == (color is ODD), hex(there)
    # The picture changed after the sprite was saved: which of the two?
    run_action(b, 'file.save')
    wait_dialog(b, 'Replace the game’s picture?')
    click_button(b, 'replace')
    b.wait_for('return /^Exported/.test(document.querySelector(".save-status").textContent)', message='the export')
    strip(os.path.join(project, 'art'), 'moth@4.png', BODY, (0, 0, 3, 3))
    for answer, drawn in (('sprite', False), ('picture', True)):
        b.goto('index.html?file=art/moth@4.png')
        wait_dialog(b, 'Which one do you want to work on?')
        shot(b, artifacts, 'strip-which')
        click_button(b, answer)
        wait_no_dialog(b)
        b.wait_for('return window.__editor.doc?.path === "art/moth.tqsprite"')
        assert bool(pixel(b, 0, 0)) == drawn, answer
    # A strip that is not there is said so, and can be started: with its name, folder and frames.
    b.goto('index.html?file=art/wolf@6.png')
    wait_dialog(b, 'wolf@6.png is not there')
    shot(b, artifacts, 'strip-missing')
    click_button(b, 'new')
    wait_dialog(b, 'New sprite')
    b.wait_for('return document.querySelector(arguments[0] + " .np-files").textContent === "art/wolf@6.png"', TOP)
    assert_no_godot(b, 'New sprite')
    click_button(b, 'create')
    wait_no_dialog(b)
    assert editor(b, '[e.doc.path, e.doc.frames.length, e.doc.exportSettings.mode]') == ['art/wolf.tqsprite', 6, 'strip']
    # What else there is to read: the start panel, the Open dialog, the shortcuts.
    ready(b)
    assert_no_godot(b, 'the start page')
    for action, title in (('file.open', 'Open sprite'), ('help.shortcuts', 'Keyboard shortcuts')):
        run_action(b, action)
        wait_dialog(b, title)
        b.wait_for('return !/Loading/.test(document.querySelector(arguments[0]).textContent)', TOP)
        assert_no_godot(b, title)
        shot(b, artifacts, 'strip-' + action.split('.')[-1])
        b.key('Escape')
        wait_no_dialog(b)
    assert [e for e in b.errors() if '404' not in e] == [], b.errors()


test_links_that_need_a_question.project = strips_project
