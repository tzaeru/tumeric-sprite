"""Dialogs and the save / open / recovery flow, driven with real pointer and key events.

    python3 tests/run_browser_tests.py --e2e -k dialogs [--artifacts DIR]

Screenshots of every dialog go to <artifacts>/dialogs/ for a visual check.
"""
import json
import os

TOP = '#dialog-root > .dlg-backdrop:last-child .dlg'
READY = ('!!(window.__editor && window.__editor.doc && window.__editor.palette'
         ' && window.__editor.palette.size > 200 && document.querySelector("#palette-panel .sw"))')


# ---------------------------------------------------------------- helpers

def page(b, code):
    """Evaluate code in the page's own realm (dynamic imports share its module instances)."""
    return b.js('return window.eval(arguments[0])', code)


def run_action(b, action):
    page(b, 'import("./js/shortcuts.js").then((m) => m.run(%s))' % json.dumps(action))


def ready(b, url='index.html'):
    b.goto(url)
    b.wait_for(READY, timeout=20)
    b.frames(2)


def shot(b, artifacts, name, selector=None):
    if not artifacts:
        return
    b.frames(2)
    b.screenshot(os.path.join(artifacts, 'dialogs', name + '.png'), selector=selector)


def wait_dialog(b, title, timeout=10):
    b.wait_for('const d = document.querySelector(arguments[0]); return !!d && d.querySelector("h2").textContent === arguments[1]',
               TOP, title, timeout=timeout, message='dialog "%s"' % title)
    b.frames(1)


def wait_no_dialog(b, timeout=10):
    b.wait_for('return !document.querySelector("#dialog-root > *")', timeout=timeout, message='all dialogs closed')


def click_button(b, value):
    sel = '%s button[data-value="%s"]' % (TOP, value)
    b.wait_for('const e = document.querySelector(arguments[0]); return !!e && !e.disabled', sel, message='enabled ' + sel)
    b.click_on(sel)


def pixel_xy(b, x, y):
    p = b.js('const p = window.__editor.view.toClient(arguments[0] + 0.5, arguments[1] + 0.5); return [p.x, p.y]', x, y)
    return int(round(p[0])), int(round(p[1]))


def pixel(b, x, y, layer=None):
    return b.js('const e = window.__editor; const l = e.doc.layers[arguments[2] ?? e.layer]; '
                'const d = l.cels[e.frame]; return d ? d.pixels[arguments[1] * e.doc.width + arguments[0]] : 0', x, y, layer)


def paint(b, x, y):
    b.click(*pixel_xy(b, x, y))
    b.frames(1)


def save_status(b):
    return b.js('const s = document.querySelector(".save-status .ss-text"); return s ? s.textContent : ""')


def wait_saved(b, timeout=15):
    b.wait_for('const s = document.querySelector(".save-status"); return !!s && /^Saved/.test(s.textContent) '
               '&& !window.__editor.history.dirty', timeout=timeout, message='"Saved" in the top bar')


def type_into(b, selector, text):
    """Focus a field with a real click, select all and type."""
    b.click_on(selector)
    b.key('Control+a')
    b.type_text(text)


def editor(b, expr):
    return b.js('const e = window.__editor; return ' + expr)


SMALL_DOC = {
    'format': 'tqsprite', 'version': 1, 'width': 16, 'height': 16, 'palette': 'tumeric-256.gpl',
    'frames': [{'duration': 100}],
    'layers': [{'name': 'A', 'visible': True, 'locked': False, 'export': True, 'reference': False,
                'opacity': 255, 'cels': [None], 'drawings': []}],
    'tags': [],
    'export': {'mode': 'sprite', 'name': 'rec', 'dir': 'sprites/export', 'scene': False, 'auto': False},
}


def put_sprite(server, path, doc=None):
    status, body = server.request('PUT', '/api/sprite?path=' + path, doc or SMALL_DOC)
    assert status == 200, (status, body)


# ---------------------------------------------------------------- scenarios

def test_new_character_paint_save_exports(browser, server, project, artifacts):
    b = browser
    ready(b)
    b.click_on('#topbar [data-action="file.new"]')
    wait_dialog(b, 'New sprite')
    b.type_text('Hero')  # the name field has focus
    b.click_on(TOP + ' .card[data-value="character"]')
    b.wait_for('return document.querySelector(arguments[0] + " .np-source").textContent === "sprites/hero.tqsprite"', TOP)
    assert b.js('return document.querySelector(arguments[0] + " .np-room-field").hidden', TOP), 'no storyboard: no room picker'
    files = b.js('return [...document.querySelectorAll(arguments[0] + " .np-files code")].map((c) => c.textContent)', TOP)
    assert files == ['hero.png', 'hero.tres', 'hero.tscn'], files  # characters get a scene too
    shot(b, artifacts, 'new-sprite')
    click_button(b, 'create')
    wait_no_dialog(b)
    assert editor(b, '[e.doc.width, e.doc.height, e.doc.path, e.doc.exportSettings.mode, e.doc.exportSettings.name]') == \
        [70, 70, 'sprites/hero.tqsprite', 'sprite', 'hero']
    assert 'file=sprites/hero.tqsprite' in b.url
    assert not editor(b, 'e.history.dirty'), 'a fresh sprite has nothing to lose'

    paint(b, 10, 12)
    assert pixel(b, 10, 12) != 0, 'the click painted a pixel'
    b.wait_for('return document.title.startsWith("●")', message='dirty dot in the title')
    b.key('Control+s')
    wait_saved(b)
    assert save_status(b) == 'Saved · exported 3 files', save_status(b)
    status, listing = server.request('GET', '/api/files')
    assert 'sprites/hero.tqsprite' in [f['path'] for f in listing['files']]
    for name in ('hero.png', 'hero.tres', 'hero.tscn'):
        assert os.path.isfile(os.path.join(project, 'sprites', 'export', name)), name
    assert not b.js('return document.title.startsWith("●")')

    # The status opens a popover with the written files.
    b.click_on('#topbar .save-status')
    b.wait_for('return !!document.querySelector(".status-pop")')
    pop = b.js('return document.querySelector(".status-pop").textContent')
    assert 'res://sprites/export/hero.png' in pop and 'res://sprites/export/hero.tres' in pop, pop
    shot(b, artifacts, 'save-status-popover')
    b.key('Escape')


def test_save_reports_export_and_validation_errors(browser, server, project, artifacts):
    b = browser
    # A file the editor did not write blocks the export; the save itself still counts.
    os.makedirs(os.path.join(project, 'sprites', 'export'), exist_ok=True)
    with open(os.path.join(project, 'sprites', 'export', 'blocked.png'), 'wb') as f:
        f.write(b'not ours')
    ready(b)
    b.click_on('#topbar [data-action="file.new"]')
    wait_dialog(b, 'New sprite')
    b.type_text('blocked\n')  # Enter right after typing waits for the name's path (QA B1)
    wait_no_dialog(b)
    paint(b, 1, 1)
    b.key('Control+s')
    b.wait_for('return document.querySelector(".save-status .ss-text").textContent === "Saved · export failed"', timeout=15)
    assert not editor(b, 'e.history.dirty'), 'the save itself succeeded'
    assert os.path.isfile(os.path.join(project, 'sprites', 'blocked.tqsprite'))
    b.wait_for('return !!document.querySelector(".status-pop")', message='the error opens the details by itself')
    assert 'not overwriting' in b.js('return document.querySelector(".status-pop .sp-error").textContent')
    assert 'export failed' in b.js('return document.querySelector("#statusbar .sb-msg.error").textContent')
    shot(b, artifacts, 'export-error')
    b.key('Escape')

    # The server rejects the document (400): nothing is saved and the message is shown.
    b.js('window.__editor.doc.exportSettings.name = "Bad Name"')
    paint(b, 2, 2)
    b.key('Control+s')
    b.wait_for('return document.querySelector(".save-status .ss-text").textContent === "Save failed"', timeout=15)
    assert editor(b, 'e.history.dirty')
    assert 'may only contain' in b.js('return document.querySelector(".status-pop").textContent')
    assert 'Save failed' in b.js('return document.querySelector("#statusbar .sb-msg").textContent')


def test_untitled_save_asks_for_a_name(browser, server, project, artifacts):
    b = browser
    ready(b)
    paint(b, 3, 3)
    b.key('Control+s')
    wait_dialog(b, 'Save sprite')
    shot(b, artifacts, 'save-as')
    b.type_text('Lamp Post\n')  # Enter right after typing waits for the name's path (QA B1)
    wait_saved(b)
    assert editor(b, '[e.doc.path, e.doc.exportSettings.name]') == ['sprites/lamp-post.tqsprite', 'lamp-post']
    assert os.path.isfile(os.path.join(project, 'sprites', 'lamp-post.tqsprite'))
    assert os.path.isfile(os.path.join(project, 'sprites', 'export', 'lamp-post.png'))


def test_open_aseprite_shows_banner_and_saves_a_tqsprite(browser, server, project, artifacts):
    b = browser
    src = os.path.join(project, 'sprites', 'screen1.aseprite')
    with open(src, 'rb') as f:
        original = f.read()
    ready(b)
    b.key('Control+o')
    wait_dialog(b, 'Open sprite')
    b.wait_for('return document.querySelectorAll(arguments[0] + " .of-row").length >= 4', TOP)
    badge = b.js('return document.querySelector(\'.of-row[data-path="sprites/screen1.aseprite"] .of-badge\').textContent')
    assert badge == 'Aseprite · opens as a copy', badge
    shot(b, artifacts, 'open')
    b.type_text('screen')
    b.wait_for('return document.querySelectorAll(arguments[0] + " .of-row").length === 1', TOP)
    b.click_on('.of-row[data-path="sprites/screen1.aseprite"]')
    wait_no_dialog(b, timeout=20)
    b.wait_for('return !!document.querySelector(".import-banner")')
    banner = b.js('return document.querySelector(".import-banner").textContent')
    assert 'Imported from screen1.aseprite' in banner and 'Save writes screen1.tqsprite' in banner, banner
    assert b.js('return document.querySelector(".import-banner").title') == 'sprites/screen1.aseprite → sprites/screen1.tqsprite'
    assert editor(b, '[e.doc.width, e.doc.height, e.doc.importedFrom, e.doc.path]') == \
        [480, 270, 'sprites/screen1.aseprite', 'sprites/screen1.tqsprite']
    assert 'file=sprites/screen1.aseprite' in b.url, b.url
    shot(b, artifacts, 'import-banner')

    b.key('Control+s')
    wait_saved(b, timeout=30)
    assert os.path.isfile(os.path.join(project, 'sprites', 'screen1.tqsprite'))
    assert os.path.isfile(os.path.join(project, 'sprites', 'export', 'screen1', 'screen1-sky.png'))
    with open(src, 'rb') as f:
        assert f.read() == original, 'the .aseprite source must never change'
    assert 'file=sprites/screen1.tqsprite' in b.url, b.url
    assert 'Saved as' in b.js('return document.querySelector(".import-banner").textContent')

    # The aseprite now has a native sibling: the dialog offers it.
    b.key('Control+o')
    wait_dialog(b, 'Open sprite')
    b.wait_for('return !!document.querySelector(\'.of-row[data-path="sprites/screen1.aseprite"]\')')
    b.click_on('.of-row[data-path="sprites/screen1.aseprite"]')
    wait_dialog(b, 'Open the existing sprite?')
    shot(b, artifacts, 'open-native-instead')
    click_button(b, 'native')
    wait_no_dialog(b, timeout=20)
    assert editor(b, '[e.doc.path, e.doc.importedFrom]') == ['sprites/screen1.tqsprite', None]
    assert not b.js('return !!document.querySelector(".import-banner")')


def test_reimport_asks_before_replacing_the_tqsprite(browser, server, project, artifacts):
    b = browser
    put_sprite(server, 'sprites/main-character.tqsprite')
    ready(b, 'index.html?file=sprites/main-character.aseprite')
    b.wait_for('return !!document.querySelector(".import-banner")')
    b.click_on('.import-banner .ib-toggle')
    assert 'already exists' in b.js('return document.querySelector(".import-banner .ib-notes").textContent')
    b.key('Control+s')
    wait_dialog(b, 'Replace the existing file?')
    shot(b, artifacts, 'replace-existing')
    click_button(b, '')  # Cancel
    wait_no_dialog(b)
    with open(os.path.join(project, 'sprites', 'main-character.tqsprite'), encoding='utf-8') as f:
        assert json.load(f)['width'] == 16, 'cancel kept the old file'
    b.key('Control+s')
    wait_dialog(b, 'Replace the existing file?')
    click_button(b, 'replace')
    wait_saved(b)
    with open(os.path.join(project, 'sprites', 'main-character.tqsprite'), encoding='utf-8') as f:
        assert json.load(f)['width'] == 70
    # Asked once: the next save goes straight through.
    paint(b, 2, 2)
    b.key('Control+s')
    wait_saved(b)
    assert not b.js('return !!document.querySelector("#dialog-root > *")')


def test_recovery_round_trip(browser, server, project, artifacts):
    b = browser
    put_sprite(server, 'sprites/rec.tqsprite')
    url = 'index.html?file=sprites/rec.tqsprite'
    ready(b, url)
    paint(b, 5, 6)
    color = pixel(b, 5, 6)
    assert color
    page(b, 'import("./js/ui/file-flow.js").then((m) => m.postRecovery())')
    status, _ = server.request('GET', '/api/recovery?path=sprites/rec.tqsprite')
    assert status == 200, status

    ready(b, url)
    wait_dialog(b, 'Restore unsaved work?')
    shot(b, artifacts, 'recovery')
    assert pixel(b, 5, 6) == 0, 'the saved version is shown behind the question'
    click_button(b, 'restore')
    wait_no_dialog(b)
    b.wait_for(lambda: pixel(b, 5, 6) == color, message='restored pixels')  # restoring fetches after the dialog closes
    assert editor(b, 'e.history.dirty'), 'restored work is unsaved'
    b.key('Control+s')
    wait_saved(b)
    status, _ = server.request('GET', '/api/recovery?path=sprites/rec.tqsprite')
    assert status == 404, 'a save removes the recovery copy'

    # Discard: the copy goes away and the saved state stays.
    paint(b, 1, 1)
    page(b, 'import("./js/ui/file-flow.js").then((m) => m.postRecovery())')
    ready(b, url)
    wait_dialog(b, 'Restore unsaved work?')
    click_button(b, 'discard')
    wait_no_dialog(b)
    assert pixel(b, 1, 1) == 0
    b.wait_for(lambda: server.request('GET', '/api/recovery?path=sprites/rec.tqsprite')[0] == 404,
               message='recovery copy deleted')


def test_unsaved_changes_guard(browser, server, project, artifacts):
    b = browser
    put_sprite(server, 'sprites/rec.tqsprite')
    put_sprite(server, 'sprites/other.tqsprite', dict(SMALL_DOC, width=20))
    ready(b, 'index.html?file=sprites/rec.tqsprite')
    paint(b, 2, 2)
    b.click_on('#topbar [data-action="file.open"]')
    wait_dialog(b, 'Open sprite')
    b.wait_for('return !!document.querySelector(\'.of-row[data-path="sprites/other.tqsprite"]\')')
    b.click_on('.of-row[data-path="sprites/other.tqsprite"]')
    wait_dialog(b, 'Save changes?')
    shot(b, artifacts, 'unsaved-guard')
    b.key('Escape')  # = Cancel
    wait_dialog(b, 'Open sprite')
    assert editor(b, '[e.doc.path, e.history.dirty]') == ['sprites/rec.tqsprite', True]
    b.click_on('.of-row[data-path="sprites/other.tqsprite"]')
    wait_dialog(b, 'Save changes?')
    click_button(b, 'discard')
    wait_no_dialog(b, timeout=20)
    assert editor(b, '[e.doc.path, e.doc.width, e.history.dirty]') == ['sprites/other.tqsprite', 20, False]

    # Save from the guard: New sprite after an edit.
    paint(b, 1, 1)
    b.click_on('#topbar [data-action="file.new"]')
    wait_dialog(b, 'New sprite')
    b.type_text('after')
    click_button(b, 'create')
    wait_dialog(b, 'Save changes?')
    click_button(b, 'save')
    wait_no_dialog(b, timeout=20)
    assert editor(b, 'e.doc.path') == 'sprites/after.tqsprite'
    with open(os.path.join(project, 'sprites', 'other.tqsprite'), encoding='utf-8') as f:
        assert json.load(f)['layers'][0]['drawings'], 'the guard saved the edit'


def test_export_settings_mode_and_file_list(browser, server, project, artifacts):
    b = browser
    ready(b)
    b.click_on('#topbar [data-action="file.new"]')
    wait_dialog(b, 'New sprite')
    b.type_text('meadow')
    b.click_on(TOP + ' .card[data-value="room"]')
    b.wait_for('return document.querySelector(arguments[0] + " .np-source").textContent === "sprites/meadow.tqsprite"', TOP)
    click_button(b, 'create')
    wait_no_dialog(b)
    assert editor(b, '[e.doc.width, e.doc.height, e.doc.layers[0].name, e.doc.exportSettings.mode, e.doc.exportSettings.scene]') == \
        [480, 270, 'Background', 'layers', True]

    files = lambda: b.js('return document.querySelector(arguments[0] + " .ex-files").dataset.files.split("\\n")', TOP)  # noqa: E731
    b.click_on('#topbar [data-action="file.export-settings"]')
    wait_dialog(b, 'Game export')
    assert files() == ['res://sprites/export/meadow/meadow-background.png', 'res://sprites/export/meadow/meadow-background.tres',
                       'res://sprites/export/meadow.tscn'], files()
    # A room is listed folder by folder: its scene, then the folder with the layers' files.
    folders = b.js('return [...document.querySelectorAll(arguments[0] + " .ex-files .ex-dirline")].map((d) => d.textContent)', TOP)
    assert folders == ['res://sprites/export/', 'res://sprites/export/meadow/'], folders
    copies = b.js('return [...document.querySelectorAll(arguments[0] + " .ex-files .copy-btn")].map((c) => c.dataset.copy)', TOP)
    assert copies == ['res://sprites/export/meadow.tscn', 'res://sprites/export/meadow/meadow-background.tres'], copies
    assert 'Quick Load / Load, paste the path' in b.js('return document.querySelector(arguments[0] + " .ex-files").textContent', TOP)
    b.click_on(TOP + ' .ex-files .copy-btn[data-copy="res://sprites/export/meadow.tscn"]')
    b.wait_for('return /meadow\\.tscn/.test(document.querySelector("#statusbar .sb-msg-text").textContent)', timeout=5)
    shot(b, artifacts, 'export-layers')
    b.click_on(TOP + ' .card[data-value="sprite"]')
    b.click_on(TOP + ' .ex-scene')
    assert files() == ['res://sprites/export/meadow.png', 'res://sprites/export/meadow.tres'], files()
    type_into(b, TOP + ' .ex-name', 'meadow_bg')
    assert files()[0] == 'res://sprites/export/meadow_bg.png'
    type_into(b, TOP + ' .ex-name', 'Bad Name')
    b.wait_for('return !document.querySelector(arguments[0] + " .fld-error").hidden', TOP)
    assert b.js('return document.querySelector(arguments[0] + \' button[data-value="apply"]\').disabled', TOP)
    type_into(b, TOP + ' .ex-name', 'meadow_bg')
    # The folder rules are unit-tested; here the wiring: a folder the project's settings tell the
    # editor to keep out of (skip_dirs in tumeric-sprite.json), which the page has from the server.
    type_into(b, TOP + ' .ex-dir', 'storyboard/art')
    b.wait_for('return !document.querySelector(arguments[0] + " .ex-dir + .fld-error").hidden', TOP)
    assert b.js('return document.querySelector(arguments[0] + \' button[data-value="apply"]\').disabled', TOP)
    type_into(b, TOP + ' .ex-dir', 'sprites/export')
    shot(b, artifacts, 'export-sprite')
    click_button(b, 'apply')
    wait_no_dialog(b)
    assert editor(b, '[e.doc.exportSettings.mode, e.doc.exportSettings.scene, e.doc.exportSettings.name]') == ['sprite', False, 'meadow_bg']
    b.key('Control+z')
    assert editor(b, '[e.doc.exportSettings.mode, e.doc.exportSettings.scene]') == ['layers', True]
    b.key('Control+y')

    # Export now saves first (the sprite has never been saved) and writes the files.
    run_action(b, 'file.export-settings')
    wait_dialog(b, 'Game export')
    click_button(b, 'export')
    b.wait_for('return !document.querySelector(".ex-result").hidden', timeout=20)
    assert 'Wrote 2 files' in b.js('return document.querySelector(".ex-result").textContent')
    for name in ('meadow_bg.png', 'meadow_bg.tres'):
        assert os.path.isfile(os.path.join(project, 'sprites', 'export', name)), name
    b.key('Escape')
    wait_no_dialog(b)


def test_import_image_as_layer(browser, server, project, artifacts):
    b = browser
    ready(b)
    make_file = r'''
      const [w, h, name] = arguments;
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d');
      g.fillStyle = '#fe0101'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#20e020'; g.fillRect(0, 0, 4, 4);
      return new Promise((r) => c.toBlob((blob) => r(blob), 'image/png')).then((blob) => {
        window.__importFile = new File([blob], name, { type: 'image/png' });
        return true;
      });'''
    # 1) file input, reference layer, centered
    run_action(b, 'file.import-image')
    wait_dialog(b, 'Import image as layer')
    b.js(make_file, 20, 10, 'sketch.png')
    b.js('const i = document.querySelector(".imp-file"); const dt = new DataTransfer(); dt.items.add(window.__importFile); '
         'i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true }))')
    b.wait_for('return !document.querySelector(".imp-preview").hidden')
    assert b.js('return document.querySelector(".imp-name").value') == 'sketch'
    b.click_on(TOP + ' .card[data-value="true"]')   # reference layer
    b.click_on(TOP + ' .card[data-value="center"]')
    shot(b, artifacts, 'import-image')
    click_button(b, 'import')
    wait_no_dialog(b)
    n = editor(b, 'e.doc.layers.length')
    assert n == 2
    assert editor(b, '[e.layer, e.currentLayer().name, e.currentLayer().reference, e.currentLayer().opacity]') == [1, 'sketch', True, 128]
    assert pixel(b, 35, 35) == 0xff0101fe, hex(pixel(b, 35, 35))  # colors kept on a reference layer
    assert pixel(b, 25, 30) == 0xff20e020, hex(pixel(b, 25, 30))  # the image's top-left corner, centered
    assert pixel(b, 0, 0) == 0
    b.key('Control+z')
    assert editor(b, 'e.doc.layers.length') == 1

    # 2) dropped on the canvas, bigger than the canvas, normal layer, grow the canvas
    b.js(make_file, 100, 40, 'wide.png')
    b.js('const a = document.querySelector("#canvas-area"); const dt = new DataTransfer(); dt.items.add(window.__importFile); '
         'for (const t of ["dragenter", "dragover", "drop"]) a.dispatchEvent(new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true }));')
    wait_dialog(b, 'Import image as layer')
    b.wait_for('return !document.querySelector(".imp-warn").hidden')
    b.click_on(TOP + ' .imp-fit')
    assert '100 × 70' in b.js('return document.querySelector(".imp-warn").textContent')
    shot(b, artifacts, 'import-image-too-big')
    click_button(b, 'import')
    wait_no_dialog(b)
    assert editor(b, '[e.doc.width, e.doc.height, e.currentLayer().name, e.currentLayer().reference]') == [100, 70, 'wide', False]
    snapped = pixel(b, 50, 20)
    assert snapped >> 24 == 255 and snapped != 0xff0101fe, 'normal layers snap to the palette'
    assert editor(b, 'e.palette.indexOf(%d)' % snapped) >= 0
    assert editor(b, 'e.currentLayer().cels.every((c) => c === e.currentLayer().cels[0])')
    b.key('Control+z')
    assert editor(b, '[e.doc.width, e.doc.layers.length]') == [70, 1]


def test_save_aseprite_copy_never_overwrites(browser, server, project, artifacts):
    b = browser
    put_sprite(server, 'sprites/rec.tqsprite')
    ready(b, 'index.html?file=sprites/rec.tqsprite')
    paint(b, 3, 3)
    b.click_on('#topbar .split-more')
    b.wait_for('return !!document.querySelector(\'.menu [data-action="file.save-aseprite"]\')')
    b.click_on('.menu [data-action="file.save-aseprite"]')
    wait_dialog(b, 'Save .aseprite copy')
    assert b.js('return document.querySelector(".ase-path").value') == 'sprites/rec.aseprite'
    shot(b, artifacts, 'aseprite-copy')
    click_button(b, 'save')
    wait_no_dialog(b, timeout=20)
    target = os.path.join(project, 'sprites', 'rec.aseprite')
    assert os.path.isfile(target)
    with open(target, 'rb') as f:
        first = f.read()
    assert editor(b, 'e.history.dirty'), 'an .aseprite copy does not save the sprite'

    # An existing .aseprite is never replaced: the server refuses and suggests a free name.
    run_action(b, 'file.save-aseprite')
    wait_dialog(b, 'Save .aseprite copy')
    b.wait_for('return document.querySelector(".ase-path").value === "sprites/rec-copy.aseprite"')
    type_into(b, '.ase-path', 'sprites/rec.aseprite')
    b.wait_for('return document.querySelector(".ase-state").classList.contains("bad")')
    assert b.js('return document.querySelector(arguments[0] + \' button[data-value="save"]\').disabled', TOP), \
        'a file known to exist cannot be chosen'
    # A file that appears after the dialog listed the folder: the server refuses (409) and the
    # dialog offers the free name it suggests, calmly, without replacing anything.
    with open(os.path.join(project, 'sprites', 'late.aseprite'), 'wb') as f:
        f.write(first)
    type_into(b, '.ase-path', 'sprites/late.aseprite')
    click_button(b, 'save')
    b.wait_for('return document.querySelector(".ase-path").value === "sprites/late-copy.aseprite"', timeout=20)
    state = b.js('return document.querySelector(".ase-state").textContent')
    assert 'late.aseprite already exists' in state and 'never replaced' in state, state
    assert b.js('return document.querySelector(arguments[0] + " .dlg-error").hidden', TOP), 'no error box for a suggestion'
    shot(b, artifacts, 'aseprite-exists')
    with open(target, 'rb') as f:
        assert f.read() == first
    with open(os.path.join(project, 'sprites', 'late.aseprite'), 'rb') as f:
        assert f.read() == first
    click_button(b, 'save')
    wait_no_dialog(b, timeout=20)
    assert os.path.isfile(os.path.join(project, 'sprites', 'late-copy.aseprite'))
    status, listing = server.request('GET', '/api/files')
    assert [f['path'] for f in listing['files']].count('sprites/rec.aseprite') == 1

    # The .aseprite a sprite was imported from can never be the target.
    ready(b, 'index.html?file=sprites/bedroom-01.aseprite')
    run_action(b, 'file.save-aseprite')
    wait_dialog(b, 'Save .aseprite copy')
    type_into(b, '.ase-path', 'sprites/bedroom-01.aseprite')
    b.wait_for('return document.querySelector(arguments[0] + \' button[data-value="save"]\').disabled', TOP)
    b.key('Escape')


def test_save_as_renames_the_sprite_and_its_game_files(browser, server, project, artifacts):
    b = browser
    room = dict(SMALL_DOC, layers=[dict(SMALL_DOC['layers'][0], name='Fence')],
                export=dict(SMALL_DOC['export'], mode='layers', name='sprite', auto=True))
    put_sprite(server, 'sprites/sprite.tqsprite', room)
    export = os.path.join(project, 'sprites', 'export')
    assert os.listdir(export) == ['sprite'], 'a room: the layer files are in a folder named after it'
    assert sorted(os.listdir(os.path.join(export, 'sprite'))) == ['sprite-fence.png', 'sprite-fence.tres']
    ready(b, 'index.html?file=sprites/sprite.tqsprite')
    b.key('Control+Shift+S')  # Firefox's own screenshot key: the editor takes it
    wait_dialog(b, 'Save as')
    sel = TOP + ' button[data-value="save"]'
    files = 'return [...document.querySelectorAll(arguments[0] + " .np-files code")].map((c) => c.textContent).join(" ")'
    b.wait_for('return document.querySelector(arguments[0] + " .np-source").textContent === "sprites/sprite.tqsprite"', TOP)
    assert b.js('return document.querySelector(arguments[0] + " .np-name").value', TOP) == 'sprite'
    assert b.js('return document.querySelector(arguments[0]).disabled', sel), 'the current path cannot be the target'
    assert b.js('return document.querySelector(arguments[0] + " .sa-files-row").hidden', TOP)

    # Rename: the game files get the new name by default (the export name was the file's own).
    b.click_on(TOP + ' .sa-rename')
    assert b.js('return document.querySelector(arguments[0] + " .sa-files").checked', TOP)
    type_into(b, TOP + ' .np-name', 'Beach')
    b.wait_for(files + ' === "beach/beach-fence.png beach/beach-fence.tres"', TOP, message='the new game file names')
    b.click_on(TOP + ' .sa-files')  # unticked: the files would keep their names
    assert b.js(files, TOP) == 'sprite/sprite-fence.png sprite/sprite-fence.tres'
    b.click_on(TOP + ' .sa-files')
    assert b.js('return document.querySelector(arguments[0]).textContent', sel) == 'Rename'
    shot(b, artifacts, 'save-as-rename')
    click_button(b, 'save')
    wait_no_dialog(b, timeout=20)
    b.wait_for('return document.querySelector(".save-status .ss-text").textContent === arguments[0]',
               'Renamed to beach.tqsprite · exported 2 files', timeout=15, message='the rename in the top bar')

    assert editor(b, '[e.doc.path, e.doc.exportSettings.name, e.history.dirty]') == ['sprites/beach.tqsprite', 'beach', False]
    assert 'file=sprites/beach.tqsprite' in b.url, b.url
    assert not os.path.exists(os.path.join(project, 'sprites', 'sprite.tqsprite'))
    assert os.path.isfile(os.path.join(project, 'sprites', 'beach.tqsprite'))
    assert os.listdir(export) == ['beach'], 'the unused old files are gone, and their folder with them'
    assert sorted(os.listdir(os.path.join(export, 'beach'))) == ['beach-fence.png', 'beach-fence.tres']
    recent = b.js('return JSON.parse(localStorage.getItem("tq-sprite.recent")).map((e) => e.path)')
    assert recent == ['sprites/beach.tqsprite'], recent
    b.click_on('#topbar .save-status')
    b.wait_for('return !!document.querySelector(".status-pop .gr-renamed")', message='the old files in the save details')
    assert 'Deleted sprite-fence.png, sprite-fence.tres' in b.js('return document.querySelector(".status-pop .gr-renamed").textContent')
    b.key('Escape')
