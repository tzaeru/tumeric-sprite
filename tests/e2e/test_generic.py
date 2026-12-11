"""A project the editor is told nothing about: no tumeric-sprite.json and no palette file of its own
(in one scenario no project.godot either). What its owner sees: the page starts, offers the built-in
sizes, shows no trace of rooms and moods, and saves into sprites/ with the bundled palette. And a page
that gets no settings at all from its server does not start; one whose settings file has mistakes says
which, and one whose settings file cannot be read stops until it is fixed.

    python3 tests/run_browser_tests.py --e2e -k generic
"""
import json
import os
import re
import sys
import threading

E2E_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, E2E_DIR)
sys.path.insert(0, os.path.dirname(E2E_DIR))  # tests/, for fixtures
sys.path.insert(0, os.path.dirname(os.path.dirname(E2E_DIR)))  # the editor's folder, for server
import server as editor_server  # noqa: E402
from fixtures import SETTINGS  # noqa: E402
from test_dialogs import (TOP, click_button, editor, paint, put_sprite, ready, run_action, wait_dialog,  # noqa: E402
                          wait_no_dialog, wait_saved)
from test_timeline import menu_labels, right_click  # noqa: E402


def bare(project):
    """The fixture project without its settings and its palette file."""
    os.unlink(os.path.join(project, 'tumeric-sprite.json'))
    os.unlink(os.path.join(project, 'tumeric-256.gpl'))


def bare_folder(project):
    """Sprites in a folder that is no Godot project either."""
    bare(project)
    os.unlink(os.path.join(project, 'project.godot'))


def _leaves(value):
    if isinstance(value, dict):
        return [leaf for v in value.values() for leaf in _leaves(v)]
    return [value] if isinstance(value, str) else []


# The names the fixture's settings give its rooms and moods (its base scene, properties, script,
# folders, hints): what the page may only know from a project's settings. A plain word ("Player",
# "item") is anybody's and says nothing, so those are left out.
SETTINGS_NAMES = [name for name in _leaves(SETTINGS['rooms']) + _leaves(SETTINGS['moods'])
                  if not re.fullmatch(r'[A-Za-z]+', name.strip())] + [
    os.path.splitext(os.path.basename(SETTINGS['rooms'][key]))[0] for key in ('base_scene', 'storyboard')]


def shown(b, selector='body'):
    """The text on screen in an element, with its tooltips and placeholders."""
    return b.js('const el = document.querySelector(arguments[0]);'
                'return [el.innerText, ...[...el.querySelectorAll("[title], [placeholder]")]'
                '.flatMap((e) => [e.title, e.getAttribute("placeholder")])].filter(Boolean).join("\\n")', selector)


def assert_no_settings_names(b, where):
    """Nothing on screen now, tooltips included, comes from another project's settings."""
    text = shown(b)
    found = [name for name in SETTINGS_NAMES if name.lower() in text.lower()]
    assert not found, '%s shows %s' % (where, found)


def assert_no_room_words(b, where):
    """The dialog on top does not speak of rooms or a player: those are what a project's `rooms`
    settings bring, and without them it is backgrounds, scenes and characters."""
    assert_no_settings_names(b, where)
    found = [line.strip() for line in shown(b, TOP).split('\n') if re.search(r'\broom|\bplayer', line, re.I)]
    assert not found, '%s shows %s' % (where, found)


def test_a_project_without_settings_gets_the_generic_editor(browser, server, project):
    b = browser
    status, answer = server.request('GET', '/api/project')
    assert (status, answer['config'], answer['rooms'], answer['moods']) == (200, None, None, None), answer
    assert answer['skip_dirs'] == ['.git', '.godot', 'addons'], answer['skip_dirs']
    status, palette = server.request('GET', '/api/palette')
    assert (status, len(palette['colors']), palette['ramps']) == (200, 256, {'size': 5, 'count': 50}), 'the bundled palette'

    # The page starts with the built-in sizes on its start panel, and nothing of rooms or moods.
    ready(b)
    assert b.errors() == [], b.errors()
    assert editor(b, '[e.doc.width, e.doc.height, e.palette.size, e.project.rooms, e.project.moods]') == [32, 32, 256, None, None]
    presets = ['sprite', 'character', 'icon', 'background']
    assert b.js('return [...document.querySelectorAll(".st-new")].map((x) => x.dataset.preset)') == presets
    assert_no_settings_names(b, 'the start panel')
    b.key('Escape')
    assert not b.js('return !!document.querySelector("[data-action=\\"view.room\\"], .room-chip, .mo-chip")')
    b.key('r')
    b.key('Shift+M')
    b.frames(2)
    assert editor(b, '[!!e.roomOverlay, !!e.mood, !!document.querySelector("#dialog-root > *")]') == [False, False, False]
    b.click_on('#topbar .menu-btn[title^="Sprite"]')
    b.wait_for('!!document.querySelector("#popup-root .menu-item")', message='the Sprite menu')
    labels = menu_labels(b)
    assert 'Color variants…' in labels and not any('mood' in x.lower() for x in labels), labels
    b.key('Escape')
    right_click(b, '.tl-lhead[data-l="0"] .tl-lname')
    labels = menu_labels(b)
    assert labels and not any('light' in x.lower() for x in labels), labels
    b.key('Escape')
    b.key('?')
    wait_dialog(b, 'Keyboard shortcuts')
    rows = b.js('return [...document.querySelectorAll(".kb-row[data-id]")].map((r) => r.dataset.id)')
    assert 'tool.shade' in rows and 'view.room' not in rows and 'view.moods' not in rows, rows
    b.key('Escape')
    wait_no_dialog(b)

    # New sprite: the four built-in sizes and Custom; it goes to sprites/, its game files to sprites/export.
    b.click_on('#topbar [data-action="file.new"]')
    wait_dialog(b, 'New sprite')
    cards = b.js('return [...document.querySelectorAll(arguments[0] + " .card")].map((c) => c.dataset.value)', TOP)
    assert cards == presets + ['custom'], cards
    assert b.js('return document.querySelector(arguments[0] + " .card input:checked").closest(".card").dataset.value', TOP) == 'sprite'
    assert b.js('return document.querySelector(arguments[0] + " .np-room-field").hidden', TOP)
    b.type_text('Hill')
    b.click_on(TOP + ' .card[data-value="background"]')
    b.wait_for('return document.querySelector(arguments[0] + " .np-source").textContent === "sprites/hill.tqsprite"', TOP)
    assert b.js('return document.querySelector(arguments[0] + " .np-dir").textContent', TOP) == 'res://sprites/export/'
    assert_no_settings_names(b, 'the New dialog')
    click_button(b, 'create')
    wait_no_dialog(b)
    assert editor(b, '[e.doc.width, e.doc.height, e.doc.exportSettings.mode]') == [320, 180, 'layers']
    paint(b, 10, 12)
    b.key('Control+s')
    wait_saved(b)
    with open(os.path.join(project, 'sprites', 'hill.tqsprite'), encoding='utf-8') as f:
        saved = json.load(f)
    assert (saved['palette'], saved['export']['dir']) == ('tumeric-256.gpl', 'sprites/export'), saved['export']
    assert os.path.isfile(os.path.join(project, 'sprites', 'export', 'hill.tscn'))
    assert not os.path.exists(os.path.join(project, 'tumeric-256.gpl')), 'the palette stays the editor’s own copy'

    # Neither the save details nor the Game export dialog offers to add the scene to a room.
    b.click_on('#topbar .save-status')
    b.wait_for('!!document.querySelector(".status-pop")', message='the save details')
    assert not b.js('return !!document.querySelector(".status-pop .sp-add-room")')
    b.key('Escape')
    run_action(b, 'file.export-settings')
    wait_dialog(b, 'Game export')
    b.wait_for('return /Not used in any scene yet/.test(document.querySelector(arguments[0] + " .ex-usage").textContent)',
               TOP, message='the usage list')
    assert not b.js('return !!document.querySelector(arguments[0] + " .ex-add-room")', TOP)
    # In both export modes, with and without a layer in front, it speaks of scenes and characters:
    # rooms and a player are what a project's settings bring.
    assert_no_room_words(b, 'the Game export dialog')
    b.click_on(TOP + ' .ex-front-list input')
    b.wait_for('return /-front\\.tscn/.test(document.querySelector(arguments[0] + " .ex-files").dataset.files)', TOP)
    assert_no_room_words(b, 'the Game export dialog, a layer in front')
    b.click_on(TOP + ' .card[data-value="sprite"]')
    b.wait_for('return /Or drag/.test(document.querySelector(arguments[0] + " .ex-hint").textContent)', TOP)
    assert_no_room_words(b, 'the Game export dialog, whole sprite')
    b.key('Escape')
    wait_no_dialog(b)
    assert b.errors() == [], b.errors()


test_a_project_without_settings_gets_the_generic_editor.project = bare


def test_a_folder_without_project_godot_exports_without_the_godot_report(browser, server, project):
    b = browser
    assert server.request('GET', '/api/project')[1]['godot'] is False
    put_sprite(server, 'sprites/rec.tqsprite')
    ready(b, 'index.html?file=sprites/rec.tqsprite')
    paint(b, 3, 3)
    run_action(b, 'file.export-settings')
    wait_dialog(b, 'Game export')
    heads = b.js('return [...document.querySelectorAll(arguments[0] + " h3")].map((x) => x.textContent)', TOP)
    assert 'How to use in Godot' in heads and 'Used in Godot' not in heads, heads
    click_button(b, 'export')
    b.wait_for('return /Wrote 2 files/.test(document.querySelector(arguments[0] + " .ex-result").textContent)', TOP,
               timeout=20, message='the export')
    assert os.path.isfile(os.path.join(project, 'sprites', 'export', 'rec.png'))
    b.key('Escape')
    wait_no_dialog(b)
    assert '/api/usage' not in server.log(), 'nothing looks for Godot scenes'
    assert b.errors() == [], b.errors()


test_a_folder_without_project_godot_exports_without_the_godot_report.project = bare_folder


def mistyped(project):
    """The fixture's settings with a mistyped key and a value that does not fit."""
    path = os.path.join(project, 'tumeric-sprite.json')
    with open(path, encoding='utf-8') as f:
        settings = json.load(f)
    settings.update(pallete='mine.gpl', untitled={'w': 0, 'h': 16})
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(settings, f)


def test_the_page_says_what_the_settings_get_wrong(browser, server, project):
    """What the server ignored in tumeric-sprite.json is not only in its terminal."""
    b = browser
    ready(b)
    wait_dialog(b, 'Check the project’s settings')
    said = b.js('return document.querySelector(arguments[0]).innerText', TOP)
    assert "tumeric-sprite.json: unknown key 'pallete' ignored" in said and "'untitled' must be" in said, said
    click_button(b, 'ok')
    wait_no_dialog(b)
    assert editor(b, '[e.doc.width, e.doc.height, !!e.project.rooms]') == [32, 32, True]
    assert b.errors() == [], b.errors()


test_the_page_says_what_the_settings_get_wrong.project = mistyped


def test_settings_that_cannot_be_read_stop_the_editor_until_fixed(browser, server, project):
    """The settings file breaks while the server runs (a half-written save, say). Nothing falls back
    to the defaults, which would open the folders the project had put off limits: a page loaded then
    does not start, a save says what is wrong and writes nothing. Fixed, both work again."""
    b = browser
    path = os.path.join(project, 'tumeric-sprite.json')
    sprite = os.path.join(project, 'sprites', 'rec.tqsprite')
    with open(path, encoding='utf-8') as f:
        good = f.read()

    def write(text):
        with open(path, 'w', encoding='utf-8') as f:
            f.write(text)

    put_sprite(server, 'sprites/rec.tqsprite')
    with open(sprite, 'rb') as f:
        saved = f.read()
    write(good[:len(good) // 2])
    b.goto(server.url + 'index.html?file=sprites/rec.tqsprite')
    b.wait_for('!!document.querySelector("#dialog-root .boot-error")', message='the refusal')
    said = b.js('return document.querySelector("#dialog-root .boot-error").innerText')
    assert 'cannot read the project\'s settings' in said and os.path.realpath(path) in said, said
    assert 'Fix the file and reload this page' in said and 'start it again' not in said, said

    write(good)
    ready(b, 'index.html?file=sprites/rec.tqsprite')
    write(good[:len(good) // 2])
    paint(b, 3, 3)
    b.key('Control+s')
    b.wait_for('return /cannot read the project\'s settings/.test('
               'document.querySelector(".status-pop .sp-error")?.textContent ?? "")', message='the reason the save failed')
    assert editor(b, 'e.history.dirty') is True
    with open(sprite, 'rb') as f:
        assert f.read() == saved, 'nothing was written'
    b.key('Escape')
    write(good)
    b.key('Control+s')
    wait_saved(b)
    with open(sprite, 'rb') as f:
        assert f.read() != saved


def test_the_page_does_not_start_without_the_projects_settings(browser, project):
    """A server that cannot say what the project is (one started before an update has no GET
    /api/project): the page says so instead of starting with guesses, which would save a new
    sprite with no palette named."""
    b = browser

    class OldHandler(editor_server.Handler):
        ROUTES = {route: f for route, f in editor_server.Handler.ROUTES.items() if route != ('GET', '/api/project')}

        def log_message(self, *args):
            pass

    old = editor_server.Server(('127.0.0.1', 0), project, recovery_dir=os.path.join(project, '.recovery'))
    old.RequestHandlerClass = OldHandler
    threading.Thread(target=old.serve_forever, daemon=True).start()
    try:
        b.goto('http://127.0.0.1:%d/index.html' % old.server_address[1])
        b.wait_for('!!document.querySelector("#dialog-root .boot-error")', message='the refusal')
        said = b.js('return document.querySelector("#dialog-root .boot-error").innerText')
        assert 'The editor could not start' in said and 'start it again and reload this page' in said, said
        assert editor(b, '[e.doc, document.querySelector("#topbar").childElementCount]') == [None, 0], 'nothing started'
    finally:
        old.shutdown()
        old.server_close()
