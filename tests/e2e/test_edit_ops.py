"""Edit › Replace color and Edit › Outline, driven with real pointer and key events: opened from
the Edit menu and with Shift+R / Shift+O, applied, undone, and refused on a locked layer. The
pixel rules (scopes, selections, canvas edges, refusals) are unit tests in test-edit-ops.js.

    python3 tests/run_browser_tests.py --e2e -k edit_ops [--artifacts DIR]

With --artifacts, screenshots of the dialogs and their results go to <artifacts>/edit-ops/.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_tools import Canvas  # noqa: E402

TOP = '#dialog-root > .dlg-backdrop:last-child .dlg'
NO_DIALOG = '!document.querySelector("#dialog-root > *")'

# Layers bottom to top: a reference photo and a locked layer (both full of color 12, never
# changed), "Body" with drawing A held in frames 1-3 (a 4x4 block of 12 and a row of 40), and
# "Hat" with color 12 in frames 1 and 3 (2 + 3 pixels; frame 2 empty).
SPRITE_SETUP = """
const [ref, locked, body, hat] = doc.layers;
ref.name = 'Photo'; ref.reference = true; ref.opacity = 128;
locked.name = 'Sky'; locked.locked = true;
body.name = 'Body'; hat.name = 'Hat';
draw(0, 0, (x, y) => (y < 2 ? C(12) : null));
draw(1, 0, (x, y) => (y === 15 ? C(12) : null));
const a = draw(2, 0, (x, y) => (x >= 4 && x < 8 && y >= 4 && y < 8 ? C(12) : y === 10 && x < 6 ? C(40) : null));
body.cels = [a, a, a];
draw(3, 0, (x, y) => (y === 3 && (x === 12 || x === 13) ? C(12) : null));
draw(3, 2, (x, y) => (y === 3 && x >= 12 && x < 15 ? C(12) : null));
ed.setColor('primary', C(12));
ed.setColor('secondary', C(77));
"""


def shot(c, name, selector=None):
    if c.artifacts:
        c.b.frames(3)
        c.b.screenshot(os.path.join(c.artifacts, 'edit-ops', name + '.png'), selector=selector)


def open_edit_menu(b):
    b.click_on('#topbar .menu-btn[title^="Edit"]')
    b.wait_for('!!document.querySelector("#popup-root .menu")')
    return b.js('return [...document.querySelectorAll("#popup-root .menu-item")].map((x) => '
                '({label: x.querySelector(".menu-label").textContent, keys: x.querySelector(".menu-keys").textContent, disabled: x.disabled}))')


def click_menu_item(b, label):
    i = b.js('return [...document.querySelectorAll("#popup-root .menu-item")].findIndex((x) => '
             'x.querySelector(".menu-label").textContent === arguments[0])', label)
    assert i >= 0, label
    b.js('document.querySelectorAll("#popup-root .menu-item")[arguments[0]].id = "eo-mi"', i)
    b.click_on('#eo-mi')


def wait_dialog(b, title):
    b.wait_for('const d = document.querySelector(arguments[0]); return !!d && d.querySelector("h2").textContent === arguments[1]',
               TOP, title, message='dialog "%s"' % title)
    b.frames(1)


def no_dialog(b):
    return b.js('return !document.querySelector("#dialog-root > *")')


def text(b, selector):
    return b.js('const el = document.querySelector(arguments[0]); return el ? el.textContent : null', selector)


def count(c, color, layer, frame=0):
    return c.js("""
        const d = __editor.doc.layers[arguments[1]].cels[arguments[2]];
        return d ? d.pixels.reduce((n, p) => n + (p === arguments[0] ? 1 : 0), 0) : 0;""", color, layer, frame)


def test_replace_color_in_the_whole_sprite_and_undo(browser, artifacts=None):
    b = browser
    c = Canvas(b, artifacts, 24, 16, frames=3, layers=4, layer=3, setup=SPRITE_SETUP)
    C12, C40, C77 = c.color(12), c.color(40), c.color(77)
    name = lambda i: c.js('return __editor.palette.names[arguments[0]]', i)  # noqa: E731
    entries = len(c.labels())

    items = open_edit_menu(b)
    item = [i for i in items if i['label'] == 'Replace color…']
    assert item and item[0]['keys'] == 'Shift+R' and not item[0]['disabled'], items
    assert any(i['label'].startswith('Outline') and i['keys'] == 'Shift+O' for i in items), items
    click_menu_item(b, 'Replace color…')
    wait_dialog(b, 'Replace color')

    # Defaults: primary -> secondary, this drawing (Hat, frame 1: 2 pixels).
    assert text(b, '.rc-pick[data-role="replace"] .rc-name') == name(12)
    assert text(b, '.rc-pick[data-role="with"] .rc-name') == name(77)
    assert b.js('return document.querySelector(".card.on").dataset.value') == 'drawing'
    assert text(b, '.rc-summary') == 'Replaces 2 pixels in 1 drawing'

    b.click_on(TOP + ' .card[data-value="layer"]')
    assert text(b, '.rc-summary') == 'Replaces 5 pixels in 2 drawings'
    b.click_on(TOP + ' .card[data-value="sprite"]')
    assert text(b, '.rc-summary') == 'Replaces 21 pixels in 3 drawings', 'drawing A counts once although it shows in 3 frames'
    notes = text(b, '.rc-notes')
    assert 'Skips locked layer "Sky"' in notes and 'Guide layer "Photo" is never changed' in notes, notes

    # "With": a color the sprite already uses, picked from the used strip.
    b.click_on('.rc-pick[data-role="with"] .rc-sw[data-color="%d"]' % C40)
    assert text(b, '.rc-pick[data-role="with"] .rc-name') == name(40)
    shot(c, 'replace-dialog', TOP)

    b.key('Enter')
    b.wait_for(NO_DIALOG)
    assert count(c, C12, 2) == 0 and count(c, C40, 2) == 16 + 6, 'Body: the block became color 40'
    assert all(count(c, C12, 2, f) == 0 for f in range(3)), 'every frame showing drawing A changed'
    assert count(c, C12, 3, 0) == 0 and count(c, C12, 3, 2) == 0 and count(c, C40, 3, 2) == 3
    assert count(c, C12, 1) == 24, 'the locked layer is untouched'
    assert count(c, C12, 0) == 48, 'the reference layer is untouched'
    assert c.labels()[-1] == 'Replace color' and len(c.labels()) == entries + 1, c.labels()
    assert 'Replaced 21 pixels' in c.status() and 'skipped locked "Sky"' in c.status(), c.status()
    shot(c, 'replace-result')

    b.key('Control+z')
    assert count(c, C12, 2) == 16 and count(c, C12, 3, 0) == 2 and count(c, C12, 3, 2) == 3
    assert count(c, C40, 2) == 6
    assert c.js('return [__editor.layer, __editor.frame]') == [3, 0], 'undo stays where the user is'
    b.key('Control+Shift+z')
    assert count(c, C12, 2) == 0

    # Shift+R opens it again, remembering the scope; a transparent target erases.
    b.key('Control+z')
    b.key('Shift+R')
    wait_dialog(b, 'Replace color')
    assert b.js('return document.querySelector(".card.on").dataset.value') == 'sprite'
    b.click_on('.rc-pick[data-role="with"] .rc-quick-btn[aria-label^="Transparent"]')
    assert text(b, '.rc-pick[data-role="with"] .rc-name') == 'Transparent'
    b.click_on(TOP + ' .dlg-foot button[data-value="replace"]')
    b.wait_for(NO_DIALOG)
    assert c.opaque(2) == 6 and c.opaque(3, 0) == 0 and c.opaque(3, 2) == 0
    b.key('Control+z')
    assert count(c, C12, 2) == 16
    c.no_errors()


def test_outline_a_drawing_and_undo(browser, artifacts=None):
    b = browser
    setup = """
draw(0, 0, (x, y) => (x >= 8 && x < 11 && y >= 5 && y < 8 ? C(40) : null));
ed.setColor('primary', C(12));
"""
    c = Canvas(b, artifacts, 20, 14, setup=setup)
    C12 = c.color(12)
    b.js('localStorage.removeItem("tq-sprite.outline")')

    b.key('Shift+O')
    wait_dialog(b, 'Outline')
    assert b.js('return document.querySelector(".card.on").dataset.value') == '4', 'crisp 4 sides by default'
    subs = b.js('return [...document.querySelectorAll(".dlg-outline .card-sub")].map((s) => s.textContent)')
    assert subs == ['adds 12 pixels', 'adds 16 pixels'], subs
    assert 'drawing A' in text(b, '.ol-what')
    shot(c, 'outline-dialog', TOP)
    b.key('Enter')
    b.wait_for(NO_DIALOG)
    assert c.row(4, 7, 11) == [0, C12, C12, C12, 0], 'no corner pixels with 4 sides'
    assert c.px(7, 6) == C12 and c.px(11, 6) == C12 and c.px(9, 8) == C12
    assert c.opaque() == 9 + 12
    assert c.labels()[-1] == 'Outline'
    assert 'Outlined drawing A: 12 pixels (4 sides)' in c.status(), c.status()
    shot(c, 'outline-result-4')

    b.key('Control+z')
    assert c.opaque() == 9

    # From the Edit menu, 8 sides: corners too. The choice is remembered.
    open_edit_menu(b)
    click_menu_item(b, 'Outline… (primary color)')
    wait_dialog(b, 'Outline')
    b.click_on(TOP + ' .card[data-value="8"]')
    b.click_on(TOP + ' .dlg-foot button[data-value="outline"]')
    b.wait_for(NO_DIALOG)
    assert c.opaque() == 9 + 16
    assert c.px(7, 4) == C12 and c.px(11, 8) == C12
    shot(c, 'outline-result-8')
    b.key('Control+z')
    assert c.opaque() == 9
    b.key('Shift+O')
    wait_dialog(b, 'Outline')
    assert b.js('return document.querySelector(".card.on").dataset.value') == '8', 'remembered'
    b.key('Escape')
    b.wait_for(NO_DIALOG)
    assert c.opaque() == 9

    # A locked layer: the dialog does not open and the status line says why.
    b.click_on('.tl-lock')
    assert c.js('return __editor.doc.layers[0].locked') is True
    entries = len(c.labels())
    b.key('Shift+O')
    b.frames(2)
    assert no_dialog(b), 'Outline does not open on a locked layer'
    assert 'locked' in c.status(), c.status()
    assert c.opaque() == 9 and len(c.labels()) == entries
    c.no_errors()
