"""Usability pass, app basics: the start panel, the "also changed in frames ..." toast after painting
a linked drawing, the warning for strokes hidden under a layer above and layer solo.

    python3 tests/run_browser_tests.py --e2e -k app_ux [--artifacts DIR]

Screenshots go to <artifacts>/app-ux/.
"""
import json
import os

TOP = '#dialog-root > .dlg-backdrop:last-child .dlg'
READY = ('!!(window.__editor && window.__editor.doc && window.__editor.palette'
         ' && window.__editor.palette.size > 200 && document.querySelector("#palette-panel .sw")'
         ' && window.__editor.view.comp)')

PAGE_MODULE = (
    "window.__modDone = false;"
    "const s = document.createElement('script'); s.type = 'module';"
    "s.textContent = arguments[0] + '\\nwindow.__modDone = true;';"
    "document.body.append(s);"
)

# Replaces the document. Placeholders: W, H, SETUP (doc, ed, C(i) = palette color i).
NEW_DOC = """
import * as D from './js/doc.js';
import { editor as ed } from './js/editor.js';
const W = %(w)d, H = %(h)d;
const doc = D.createDoc(W, H, { frames: %(frames)d, layers: %(layers)d });
const C = (i) => ed.palette.colors[i];
%(setup)s
ed.setDoc(doc);
ed.setLayer(%(layer)d);
"""


# ---------------------------------------------------------------- helpers

def ready(b, url='index.html'):
    b.goto(url)
    b.wait_for(READY, timeout=20)
    b.frames(2)


def ed(b, expr):
    return b.js('const ed = window.__editor; return (%s);' % expr)


def module(b, code):
    b.js(PAGE_MODULE, code)
    b.wait_for('window.__modDone === true', timeout=5)


def run_action(b, action, info=None):
    b.js('return window.eval(arguments[0])',
         'import("./js/shortcuts.js").then((m) => m.run(%s, %s))' % (json.dumps(action), json.dumps(info or {})))


def new_doc(b, w, h, frames=1, layers=1, layer=None, setup=''):
    module(b, NEW_DOC % dict(w=w, h=h, frames=frames, layers=layers, setup=setup,
                             layer=layers - 1 if layer is None else layer))
    b.wait_for('__editor.doc.width === %d && __editor.view.zoom >= 1' % w)
    b.frames(3)


def art_point(b, x, y):
    """Viewport coordinates of the centre of art pixel (x, y)."""
    p = b.js('const v = __editor.view; const p = v.toClient(arguments[0] + 0.5, arguments[1] + 0.5); return [p.x, p.y]', x, y)
    return int(p[0]), int(p[1])


def center(b, selector):
    r = b.rect(selector)
    return int(r['x'] + r['width'] / 2), int(r['y'] + r['height'] / 2)


def wait_dialog(b, title, timeout=10):
    b.wait_for('const d = document.querySelector(arguments[0]); return !!d && d.querySelector("h2").textContent === arguments[1]',
               TOP, title, timeout=timeout, message='dialog "%s"' % title)
    b.frames(1)


def status(b):
    return b.js('return document.querySelector(".sb-msg").textContent')


def shot(b, artifacts, name, selector=None):
    if artifacts:
        b.frames(3)
        b.screenshot(os.path.join(artifacts, 'app-ux', name + '.png'), selector=selector)


def no_errors(b):
    errors = b.errors()
    assert not errors, 'console errors:\n' + '\n'.join(errors)


def panel_shown(b):
    return b.js('return !!document.querySelector("#canvas-area .start-panel")')


# ---------------------------------------------------------------- U1 start panel

def test_start_panel(browser, artifacts=None):
    b = browser
    ready(b)
    assert panel_shown(b), 'no ?file: the start panel shows'
    assert b.js('return [...document.querySelectorAll(".st-new")].map((x) => x.dataset.preset)') == ['room', 'character', 'prop', 'icon']
    assert not b.js('return !!document.querySelector(".st-continue")'), 'no recent files yet: nothing to continue'
    link = b.js('const a = document.querySelector(".start-panel .st-docs"); return [new URL(a.href).pathname, a.target]')
    assert link == ['/documentation/', '_blank'], link
    shot(b, artifacts, 'start-panel-first-launch')
    # New character: the New dialog with that preset (and a scene in the game files)
    b.click_on('.st-new[data-preset="character"]')
    wait_dialog(b, 'New sprite')
    assert b.js('return document.querySelector(arguments[0] + " .card.on").dataset.value', TOP) == 'character'
    b.wait_for('return [...document.querySelectorAll(arguments[0] + " .np-files code")].some((c) => c.textContent.endsWith(".tscn"))', TOP)
    b.key('Escape')
    b.wait_for('return !document.querySelector("#dialog-root > *")')
    assert panel_shown(b), 'cancelling the dialog keeps the panel'
    b.key('Escape')
    assert not panel_shown(b), 'Esc closes it; the untitled sprite is ready underneath'

    # Opening files makes them recent: continue with the newest, then the others.
    ready(b, 'index.html?file=sprites/main-character.aseprite')
    ready(b, 'index.html?file=sprites/bedroom-01.aseprite')
    ready(b)
    b.wait_for('return !!document.querySelector(".st-continue")', timeout=10)
    assert b.js('return document.querySelector(".st-continue").dataset.path') == 'sprites/bedroom-01.aseprite'
    assert b.js('return [...document.querySelectorAll(".st-file")].map((x) => x.dataset.path)') == ['sprites/main-character.aseprite']
    b.wait_for('return document.querySelectorAll(".st-thumb.loaded img").length === 2', timeout=10)
    assert b.js('const i = document.querySelector(".st-continue img"); return i.naturalWidth > 0 && getComputedStyle(i).imageRendering') == 'pixelated'
    shot(b, artifacts, 'start-panel-continue')
    b.click_on('.st-file[data-path="sprites/main-character.aseprite"]')
    b.wait_for('return window.__editor.doc.importedFrom === "sprites/main-character.aseprite"', timeout=15)
    assert not panel_shown(b), 'opening a file closes the panel'
    assert 'file=sprites/main-character.aseprite' in b.js('return location.search')

    # Not modal: a press on the canvas beside the card paints and closes it.
    ready(b)
    assert panel_shown(b)
    card = b.rect('.st-card')
    x, y = art_point(b, 1, 1)
    assert y < card['y'] or x < card['x'], 'art pixel (1, 1) is outside the card'
    b.js('__editor.setColor("primary", __editor.palette.colors[12])')
    b.click(x, y)
    assert not panel_shown(b)
    assert ed(b, 'ed.doc.layers[0].cels[0] && ed.doc.layers[0].cels[0].pixels[ed.doc.width + 1]') == ed(b, 'ed.palette.colors[12]')

    # ?nostart: never shown
    ready(b, 'index.html?nostart')
    assert not panel_shown(b)
    no_errors(b)


# ---------------------------------------------------------------- T4 linked drawings

# Drawing A in frames 1-3, B in frames 4-5, C in frame 6 only.
LINKED = """
const l = doc.layers[0];
const d = D.newDrawing(doc, l);
l.cels[0] = d; l.cels[1] = d; l.cels[2] = d;
const e = D.newDrawing(doc, l);
l.cels[3] = e; l.cels[4] = e;
l.cels[5] = D.newDrawing(doc, l);
"""


def test_painting_a_linked_drawing_offers_undo_and_unlink(browser, artifacts=None):
    b = browser
    ready(b, 'index.html?nostart')
    new_doc(b, 16, 12, frames=6, setup=LINKED)
    b.js('__editor.setFrame(1); __editor.setColor("primary", __editor.palette.colors[12])')
    b.key('b')
    b.click(*art_point(b, 3, 3))
    b.wait_for('return !!document.querySelector(".toast[data-toast=\'linked-stroke\']")')
    text = b.js('return document.querySelector(".toast .toast-text").textContent')
    assert 'Also changed in frames 1, 3' in text, text
    assert b.js('return document.querySelector(".toast .toast-action").textContent') == 'Undo & unlink this frame'
    # the toast sits at the bottom of the canvas view
    t, v = b.rect('.toast'), b.rect('.view-canvas')
    assert t['y'] + t['height'] <= v['y'] + v['height'] and t['y'] > v['y'] + v['height'] / 2, (t, v)
    shot(b, artifacts, 'toast-linked-stroke')
    C12 = ed(b, 'ed.palette.colors[12]')
    px = 'const l = ed.doc.layers[0]; return [0, 1, 2].map((f) => l.cels[f].pixels[3 * 16 + 3])'
    assert b.js('const ed = __editor; ' + px) == [C12] * 3
    b.key('F6')  # the toast is reachable from the keyboard
    assert b.js('return document.activeElement.className') == 'toast-action'
    b.key('Enter')
    assert not b.js('return !!document.querySelector(".toast")')
    assert b.js('const ed = __editor; ' + px) == [0, 0, 0], 'the stroke is undone everywhere'
    assert ed(b, 'ed.frame') == 1
    assert ed(b, 'ed.doc.layers[0].cels[1] !== ed.doc.layers[0].cels[0] && ed.doc.layers[0].cels[0] === ed.doc.layers[0].cels[2]'), 'frame 2 has its own copy'
    assert 'paint again' in status(b)
    b.click(*art_point(b, 3, 3))
    assert b.js('const ed = __editor; ' + px) == [0, C12, 0], 'painting again changes only this frame'
    assert not b.js('return !!document.querySelector(".toast")'), 'unlinked: no toast'
    # Once per drawing: frames 1 and 3 still share the drawing that warned already
    b.js('__editor.setFrame(0)')
    b.click(*art_point(b, 5, 5))
    b.frames(2)
    assert not b.js('return !!document.querySelector(".toast")'), 'one warning per drawing'
    # another linked drawing warns once too
    b.js('__editor.setFrame(3)')
    b.click(*art_point(b, 5, 5))
    b.wait_for('return !!document.querySelector(".toast")')
    assert 'Also changed in frame 5 (linked' in b.js('return document.querySelector(".toast .toast-text").textContent')
    b.click_on('.toast .toast-close')
    b.click(*art_point(b, 6, 5))
    b.frames(2)
    assert not b.js('return !!document.querySelector(".toast")')
    # A drawing shown in one frame only never warns
    b.js('__editor.setFrame(5)')
    b.click(*art_point(b, 7, 7))
    b.frames(2)
    assert not b.js('return !!document.querySelector(".toast")')
    no_errors(b)


# ---------------------------------------------------------------- U7 hidden strokes and solo

COVERED = """
doc.layers[0].name = 'Big Tree';
doc.layers[1].name = 'Blur Layer';
const top = doc.layers[1];
const d = D.newDrawing(doc, top);
top.cels[0] = d;
for (let y = 0; y < H; y++) for (let x = 0; x < W / 2; x++) d.pixels[y * W + x] = C(40);
"""


def test_hidden_stroke_warning_and_solo(browser, artifacts=None):
    b = browser
    ready(b, 'index.html?nostart')
    new_doc(b, 16, 12, layers=2, layer=0, setup=COVERED)
    b.js('__editor.setColor("primary", __editor.palette.colors[12])')
    b.key('b')
    b.drag([art_point(b, 2, 2), art_point(b, 4, 2), art_point(b, 6, 3)])
    msg = status(b)
    assert 'Covered by "Blur Layer" above' in msg and 'Alt+click the eye of "Big Tree"' in msg, msg
    assert b.js('return document.querySelector(".sb-msg").classList.contains("warn")')
    shot(b, artifacts, 'hidden-stroke-warning')
    # A stroke that shows (right half is uncovered) says nothing of the kind
    b.js('__editor.status("")')
    b.click(*art_point(b, 12, 4))
    assert 'Covered by' not in status(b)
    # Solo: Alt+click on the eye of "Big Tree" shows only it; the same again brings "Blur Layer"
    # back (one undo step each)
    b.click(*center(b, '.tl-lhead[data-l="0"] [data-act="visible"]'), modifiers='Alt')
    assert ed(b, 'ed.doc.layers.map((l) => l.visible)') == [True, False]
    assert ed(b, 'ed.history.undoLabel') == 'Show only "Big Tree"'
    assert 'Alt+click its eye again' in status(b)
    run_action(b, 'layer.solo', {'layer': 0})
    assert ed(b, 'ed.doc.layers.map((l) => l.visible)') == [True, True]
    assert ed(b, 'ed.history.undoLabel') == 'Show the other layers again'
    no_errors(b)
