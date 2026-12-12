"""Edit › Replace color, Edit › Outline and Edit › Rotate by angle, driven with real pointer and
key events: opened from the Edit menu and with Shift+R / Shift+O / Ctrl+Shift+R, applied, undone,
and refused on a locked layer. The pixel rules (scopes, selections, canvas edges, refusals, the
two ways to turn pixels) are unit tests in test-edit-ops.js and test-rotate.js.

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


# -- rotate by angle -----------------------------------------------------------------------------

ROTATE_SETUP = """
draw(0, 0, (x, y) => (x >= 10 && x < 16 && y >= 8 && y < 12 ? (y === 8 ? C(12) : C(40)) : null));
"""


def floating(c):
    """The floating pixels: place, size, what they remember of their turning, and their colors."""
    return c.js("""
        const f = __editor.selection?.floating; if (!f) return null;
        const n = {}; for (const p of f.pixels) if (p) n[p] = (n[p] ?? 0) + 1;
        return {x: f.x, y: f.y, w: f.w, h: f.h, angle: f.turn?.angle ?? 0, method: f.turn?.method ?? null, counts: n};""")


def set_angle(b, value):
    b.js('const i = document.querySelector("#ro-angle"); i.focus(); i.select();')
    b.type_text(str(value))
    b.frames(2)


def preview_pixels(b, method):
    """Opaque pixels of one method's preview in the Rotate dialog."""
    return b.js("""
        const cv = document.querySelector('.dlg-rotate canvas[data-method="' + arguments[0] + '"]');
        const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
        let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
        return n;""", method)


def test_rotate_by_angle(browser, artifacts=None):
    b = browser
    c = Canvas(b, artifacts, 32, 24, setup=ROTATE_SETUP)
    C12, C40 = c.color(12), c.color(40)
    b.js('localStorage.removeItem("tq-sprite.rotate")')
    whole = {str(C12): 6, str(C40): 18}
    entries = len(c.labels())

    # The selected pixels, with the key: Ctrl+Shift+R must not reload the page.
    b.key('m')
    c.drag([(9, 7), (16, 12)])
    c.js('window.__marker = 42')
    b.key('Control+Shift+R')
    wait_dialog(b, 'Rotate')
    assert c.js('return window.__marker') == 42, 'Ctrl+Shift+R must not reload the page'
    assert b.js('return document.querySelector(".dlg-rotate .card.on").dataset.value') == 'smooth', 'the default method'
    assert b.js('return document.querySelector("#ro-angle").value') == '30'
    assert 'the selected pixels' in text(b, '.ro-what') and '8×6' in text(b, '.ro-what'), text(b, '.ro-what')
    assert text(b, '.ro-turned') is None
    assert 18 <= preview_pixels(b, 'smooth') <= 30, preview_pixels(b, 'smooth')
    assert preview_pixels(b, 'shear') == 24, 'this one keeps every pixel'
    assert c.sel()['floating'] is None and c.opaque() == 24, 'nothing changes while the dialog is open'

    # Another angle shows in both pictures at once; a bad one is refused.
    sizes = lambda: b.js('return [...document.querySelectorAll(".dlg-rotate .card-sub")].map((s) => s.textContent)')  # noqa: E731
    before = sizes()
    set_angle(b, 80)
    assert sizes() != before, (before, sizes())
    assert b.js('return document.querySelector(".dlg-rotate input[type=range]").value') == '80'
    set_angle(b, 400)
    assert 'from -360 to 360' in text(b, '.dlg-rotate .fld-error')
    assert b.js('return document.querySelector(".dlg-rotate .dlg-foot button[data-value=rotate]").disabled')
    set_angle(b, 0)
    assert b.js('return document.querySelector(".dlg-rotate .dlg-foot button[data-value=rotate]").disabled'), '0 turns nothing'
    set_angle(b, 30)
    b.click_on(TOP + ' .ro-step:last-of-type')
    assert b.js('return document.querySelector("#ro-angle").value') == '45', 'the +15° button'
    shot(c, 'rotate-dialog', TOP)

    b.click_on(TOP + ' .card[data-value="shear"]')
    b.click_on(TOP + ' .dlg-foot button[data-value="rotate"]')
    b.wait_for(NO_DIALOG)
    f = floating(c)
    assert f['angle'] == 45 and f['method'] == 'shear' and f['counts'] == whole, f
    assert c.opaque() == 0, 'the pixels float'
    assert abs(f['x'] + f['w'] / 2 - 13) <= 1 and abs(f['y'] + f['h'] / 2 - 10) <= 1, 'turned around their centre'
    assert 'Rotated to 45° (Keep every pixel)' in c.status(), c.status()
    shot(c, 'rotate-floating')

    # Again on the floating pixels: their angle and method, and 0 gives the original back.
    c.click_option('Rotate by angle… (selection or drawing)')
    wait_dialog(b, 'Rotate')
    assert b.js('return document.querySelector("#ro-angle").value') == '45'
    assert b.js('return document.querySelector(".dlg-rotate .card.on").dataset.value') == 'shear'
    assert 'turned 45° already' in text(b, '.ro-turned')
    assert 'the floating pixels' in text(b, '.ro-what') and '8×6' in text(b, '.ro-what'), 'the size before the turning'
    set_angle(b, 0)
    b.key('Enter')
    b.wait_for(NO_DIALOG)
    f = floating(c)
    assert (f['x'], f['y'], f['w'], f['h'], f['angle']) == (9, 7, 8, 6, 0) and f['counts'] == whole, f
    assert c.js('const f = __editor.selection.floating; return [f.pixels[1 * 8 + 1], f.pixels[2 * 8 + 1]]') == [C12, C40]

    # A quarter turn is exact; moving the pixels and turning on keeps them where they were put.
    b.key('Control+Shift+R')
    wait_dialog(b, 'Rotate')
    set_angle(b, 90)
    b.click_on(TOP + ' .card[data-value="smooth"]')
    b.key('Enter')
    b.wait_for(NO_DIALOG)
    f = floating(c)
    assert (f['w'], f['h'], f['angle'], f['method']) == (6, 8, 90, 'smooth') and f['counts'] == whole, f
    b.key('ArrowRight', 'ArrowRight', 'ArrowRight')
    x = floating(c)['x']
    assert x == f['x'] + 3
    b.key('Enter')
    assert c.sel()['floating'] is None and c.sel()['bounds'] == {'x': x, 'y': f['y'], 'w': 6, 'h': 8}
    assert c.opaque() == 24 and count(c, C12, 0) == 6
    assert c.px(x + 4, f['y'] + 1) == C12, 'the top row is the right column now'
    assert len(c.labels()) == entries + 2, 'the select, then everything done to the floating pixels as one step: %s' % c.labels()

    b.key('Control+z')
    assert c.sel()['floating'] is None and c.sel()['bounds'] == {'x': 9, 'y': 7, 'w': 8, 'h': 6}
    assert c.row(8, 9, 16) == [0] + [C12] * 6 + [0] and c.opaque() == 24, 'one undo puts everything back'

    # Nothing selected: the whole drawing, from the Edit menu. The angle and method are remembered.
    b.key('Control+d')
    items = open_edit_menu(b)
    item = [i for i in items if i['label'].startswith('Rotate by angle')]
    assert item and item[0]['keys'] == 'Ctrl+Shift+R' and not item[0]['disabled'], items
    click_menu_item(b, item[0]['label'])
    wait_dialog(b, 'Rotate')
    assert 'drawing A' in text(b, '.ro-what') and '6×4' in text(b, '.ro-what'), text(b, '.ro-what')
    assert b.js('return document.querySelector("#ro-angle").value') == '90'
    assert b.js('return document.querySelector(".dlg-rotate .card.on").dataset.value') == 'smooth'
    set_angle(b, -30)
    b.key('Enter')
    b.wait_for(NO_DIALOG)
    f = floating(c)
    assert f['angle'] == -30 and c.sel()['bounds'] is None, f
    assert set(f['counts']) == {str(C12), str(C40)} and 18 <= sum(f['counts'].values()) <= 30, f
    b.key('Enter')
    assert c.sel() is None, 'a whole drawing drops without a selection around it'
    assert 18 <= c.opaque() <= 30
    b.key('Control+z')
    assert c.row(8, 9, 16) == [0] + [C12] * 6 + [0] and c.opaque() == 24

    # Esc changes nothing; a locked layer never opens the dialog.
    b.key('Control+Shift+R')
    wait_dialog(b, 'Rotate')
    b.key('Escape')
    b.wait_for(NO_DIALOG)
    assert c.sel() is None and c.opaque() == 24
    b.click_on('.tl-lock')
    n = len(c.labels())
    b.key('Control+Shift+R')
    b.frames(2)
    assert no_dialog(b), 'Rotate does not open on a locked layer'
    assert 'locked' in c.status(), c.status()
    assert c.opaque() == 24 and len(c.labels()) == n
    c.no_errors()
