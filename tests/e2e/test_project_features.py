"""Project integration, driven with real pointer and key events: a PNG (placeholder art) opened from
the Open dialog as a new sprite and saved, with its previews and "copy res:// path" buttons, and the
storyboard room picker in the New dialog.

    python3 tests/run_browser_tests.py --e2e -k project_features [--artifacts DIR]

With --artifacts, screenshots of the dialogs go to <artifacts>/project/.
"""
import json
import os
import sys

E2E_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, E2E_DIR)
sys.path.insert(0, os.path.dirname(os.path.dirname(E2E_DIR)))  # the editor's folder, for spritelib
from spritelib import gpl, png  # noqa: E402
from test_dialogs import TOP, click_button, editor, ready, wait_dialog, wait_no_dialog, wait_saved  # noqa: E402

TREE = 'sprites/placeholders/placeholder-tree.png'


def shot(b, artifacts, name):
    if artifacts:
        b.frames(2)
        b.screenshot(os.path.join(artifacts, 'project', name + '.png'))


def palette(project):
    return gpl.load_gpl(os.path.join(project, 'tumeric-256.gpl'))


def write_png(project, rel, width, height, pixel):
    """A PNG drawn by pixel(x, y) -> (r, g, b, a)."""
    rgba = b''.join(bytes(pixel(x, y)) for y in range(height) for x in range(width))
    path = os.path.join(project, *rel.split('/'))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(png.encode_rgba(width, height, rgba))
    return rgba


def placeholder_tree(project):
    """A 24x32 tree in palette colors with red stripes (the placeholder convention) and one
    off-palette pixel, so the import has something to snap."""
    pal = palette(project)
    leaf, trunk, red = pal.colors[62] + (255,), pal.colors[18] + (255,), (255, 0, 0, 255)

    def pixel(x, y):
        if (x, y) == (12, 2):
            return (pal.colors[62][0] ^ 3, pal.colors[62][1], pal.colors[62][2], 255)  # one step off
        if y < 20 and (x - 12) ** 2 + (y - 10) ** 2 < 100:
            return red if (x + y) % 6 == 0 else leaf
        if y >= 20 and 10 <= x < 14:
            return trunk
        return (0, 0, 0, 0)
    return write_png(project, TREE, 24, 32, pixel)


def open_dialog(b):
    b.click_on('#topbar [data-action="file.open"]')
    wait_dialog(b, 'Open sprite')


def row(path):
    return '%s .of-row[data-path="%s"]' % (TOP, path)


def status_text(b):
    return b.js('const s = document.querySelector("#statusbar .sb-msg-text"); return s ? s.textContent : ""')


def in_dialog(b, selector, prop='textContent'):
    """A property of the first element matching selector inside the top dialog."""
    return b.js('return document.querySelector(arguments[0] + " " + arguments[1])[arguments[2]]', TOP, selector, prop)


def wait_source(b, path):
    """Wait until the New dialog shows the source path the server suggested."""
    b.wait_for('return document.querySelector(arguments[0] + " .np-source").textContent === arguments[1]', TOP, path,
               message='source path ' + path)


# ---------------------------------------------------------------- scenarios

def test_open_png_as_new_sprite_and_save(browser, server, project, artifacts):
    b = browser
    original = placeholder_tree(project)
    ready(b)
    open_dialog(b)
    b.wait_for('return !!document.querySelector(arguments[0])', row(TREE), message='the PNG in the list')
    groups = b.js('return [...document.querySelectorAll(arguments[0] + " .of-group")].map((g) => g.textContent)', TOP)
    assert groups[-1] == 'Images (opens as a new sprite)', groups
    badge = b.js('return document.querySelector(arguments[0] + " .of-badge").textContent', row(TREE))
    assert badge == 'Image · new sprite', badge
    b.click_on(row(TREE))
    wait_no_dialog(b)
    b.wait_for('return window.__editor.doc.importedFrom === arguments[0]', TREE)
    assert editor(b, '[e.doc.path, e.doc.width, e.doc.height, e.doc.layers.map((l) => l.name), e.doc.exportSettings.name]') == \
        ['sprites/placeholders/placeholder-tree.tqsprite', 24, 32, ['Image'], 'placeholder-tree']
    banner = b.js('return document.querySelector(".import-banner .ib-text").textContent')
    assert 'placeholder-tree.png' in banner and 'the .png is not changed' in banner, banner
    b.click_on('.import-banner .ib-toggle')
    notes = b.js('return document.querySelector(".import-banner .ib-notes").textContent')
    assert '1 pixel(s) in 1 color(s) not in the palette' in notes, notes
    assert 'file=sprites/placeholders/placeholder-tree.png' in b.url

    b.key('Control+s')
    wait_saved(b)
    for rel in ('sprites/placeholders/placeholder-tree.tqsprite', 'sprites/export/placeholder-tree.png',
                'sprites/export/placeholder-tree.tres'):
        assert os.path.isfile(os.path.join(project, *rel.split('/'))), rel
    with open(os.path.join(project, *TREE.split('/')), 'rb') as f:
        assert png.decode(f.read())[2] == original, 'the PNG itself is never changed'
    with open(os.path.join(project, 'sprites', 'export', 'placeholder-tree.png'), 'rb') as f:
        assert png.read_text(f.read())['Source'] == 'res://sprites/placeholders/placeholder-tree.tqsprite'

    # The save details list the files, each with a copy button, and say how to use them in Godot.
    b.click_on('#topbar .save-status')
    b.wait_for('return !!document.querySelector(".status-pop .copy-btn")')
    copies = b.js('return [...document.querySelectorAll(".status-pop .copy-btn")].map((c) => c.dataset.copy)')
    assert copies == ['res://sprites/export/placeholder-tree.png', 'res://sprites/export/placeholder-tree.tres'], copies
    assert 'Quick Load / Load, paste the path' in b.js('return document.querySelector(".status-pop").textContent')
    shot(b, artifacts, 'save-details-copy')
    b.click_on('.status-pop .copy-btn[data-copy="res://sprites/export/placeholder-tree.tres"]')
    b.wait_for(lambda: 'placeholder-tree.tres' in status_text(b), timeout=5, message='the copy reported')
    said = status_text(b)
    assert said in ('Copied res://sprites/export/placeholder-tree.tres',
                    'Press Ctrl+C to copy res://sprites/export/placeholder-tree.tres (it is selected)'), said
    b.key('Escape')

    # The Open dialog now offers the sprite made from the image.
    open_dialog(b)
    b.wait_for('return !!document.querySelector(arguments[0])', row(TREE))
    badge = b.js('return document.querySelector(arguments[0] + " .of-badge").textContent', row(TREE))
    assert badge == 'Image · placeholder-tree.tqsprite exists', badge
    b.wait_for('return [...document.querySelectorAll(arguments[0] + " .of-thumb img")].every((i) => i.naturalWidth > 0) '
               '&& document.querySelectorAll(arguments[0] + " .of-thumb img").length >= 6', TOP, timeout=15)
    shot(b, artifacts, 'open-dialog-recent')
    b.key('Escape')
    wait_no_dialog(b)


STORYBOARD = {
    'version': 1, 'title': 'Fixture story',
    'acts': [{'id': 'act_1', 'title': 'Act 1', 'color': '#e0a458', 'notes': ''}],
    'scenes': [
        {'id': 's_bedroom01', 'title': 'Bedroom', 'kind': 'room', 'act': 'act_1', 'status': 'blocked-out',
         'godotScene': 'res://scenes/bedroom-01.tscn', 'summary': '', 'plot': '', 'notes': '', 'x': 0, 'y': 0},
        {'id': 's_lightwoods1', 'title': 'Light woods', 'kind': 'room', 'act': 'act_1', 'status': 'blocked-out',
         'godotScene': 'res://scenes/light-woods1.tscn', 'summary': '', 'plot': '', 'notes': '', 'x': 0, 'y': 0},
        {'id': 's_mill', 'title': 'Old Mill', 'kind': 'room', 'act': None, 'status': 'idea',
         'godotScene': '', 'summary': '', 'plot': '', 'notes': '', 'x': 0, 'y': 0},
        {'id': 's_puzzle', 'title': 'Puzzle', 'kind': 'minigame', 'act': None, 'status': 'idea',
         'godotScene': '', 'summary': '', 'plot': '', 'notes': '', 'x': 0, 'y': 0},
    ],
    'links': [],
}


def choose_room(b, title):
    """Pick a room in the New dialog's room picker with the keyboard, as a user would."""
    sel = TOP + ' .np-room'
    options = b.js('return [...document.querySelector(arguments[0]).options].map((o) => o.textContent)', sel)
    target = next(i for i, t in enumerate(options) if t.startswith(title + ' →'))
    b.js('document.querySelector(arguments[0]).focus()', sel)
    current = b.js('return document.querySelector(arguments[0]).selectedIndex', sel)
    step = 'ArrowDown' if target > current else 'ArrowUp'
    for _ in range(abs(target - current)):
        b.key(step)
    b.wait_for('return document.querySelector(arguments[0]).selectedIndex === arguments[1]', sel, target)


def files_in_summary(b):
    return b.js('return [...document.querySelectorAll(arguments[0] + " .np-files code")].map((c) => c.textContent)', TOP)


def test_new_dialog_storyboard_room_picker(browser, server, project, artifacts):
    b = browser
    os.makedirs(os.path.join(project, 'storyboard', 'data'))
    with open(os.path.join(project, 'storyboard', 'data', 'storyboard.json'), 'w', encoding='utf-8') as f:
        json.dump(STORYBOARD, f, indent=2)
    ready(b)
    b.click_on('#topbar [data-action="file.new"]')
    wait_dialog(b, 'New sprite')
    b.wait_for('const f = document.querySelector(arguments[0] + " .np-room-field"); return !!f && !f.hidden', TOP,
               message='the storyboard room picker')
    groups = b.js('return [...document.querySelectorAll(arguments[0] + " .np-room optgroup")].map((g) => '
                  '[g.label, [...g.children].map((o) => o.textContent)])', TOP)
    assert groups == [['Act 1', ['Bedroom → bedroom-01  ·  has a sprite', 'Light woods → light-woods1']],
                      ['No act', ['Old Mill → old-mill']]], groups

    choose_room(b, 'Light woods')
    wait_source(b, 'sprites/light-woods1.tqsprite')
    assert in_dialog(b, '.np-name', 'value') == 'light-woods1'
    assert b.js('return document.querySelector(arguments[0] + \' .card[data-value="room"] input\').checked', TOP)
    assert files_in_summary(b) == ['light-woods1/light-woods1-background.png', 'light-woods1/light-woods1-background.tres',
                                   'light-woods1.tscn'], files_in_summary(b)
    info = in_dialog(b, '.np-room-info')
    assert 'scenes/light-woods1.tscn' in info and 'blocked-out' in info, info
    shot(b, artifacts, 'new-dialog-storyboard-room')

    # A room that already has art: the source file gets a free name, the game files keep the room's.
    choose_room(b, 'Bedroom')
    wait_source(b, 'sprites/bedroom-01-2.tqsprite')
    assert files_in_summary(b)[0] == 'bedroom-01/bedroom-01-background.png', files_in_summary(b)
    assert 'Already has a sprite: sprites/bedroom-01.aseprite' in in_dialog(b, '.np-room-info')
    shot(b, artifacts, 'new-dialog-room-with-sprite')

    # Typing another name means it is no longer that room's sprite.
    b.click_on(TOP + ' .np-name')
    b.key('End')
    b.type_text('-sketch')
    wait_source(b, 'sprites/bedroom-01-sketch.tqsprite')
    assert in_dialog(b, '.np-room', 'value') == ''
    assert files_in_summary(b)[0] == 'bedroom-01-sketch/bedroom-01-sketch-background.png', files_in_summary(b)

    choose_room(b, 'Light woods')
    wait_source(b, 'sprites/light-woods1.tqsprite')
    click_button(b, 'create')
    wait_no_dialog(b)
    assert editor(b, '[e.doc.width, e.doc.height, e.doc.path, e.doc.exportSettings.name, e.doc.exportSettings.mode, '
                     'e.doc.exportSettings.scene]') == [480, 270, 'sprites/light-woods1.tqsprite', 'light-woods1', 'layers', True]
