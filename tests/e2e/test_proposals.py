"""Proposal layers (machine-made pixels kept apart from the hand-drawn ones), driven with real
pointer and key events: added from a layer's menu, painted on its own timeline row, hidden, put
into the game, saved and exported, merged into the drawing, cleared, deleted, and everything
undone. The model and the operations are unit tests in test-proposal.js.

    python3 tests/run_browser_tests.py --e2e -k proposals [--artifacts DIR]

The sprite is synthetic (flat palette colours). With --artifacts, screenshots go to
<artifacts>/proposals/.
"""
import os
import sys

E2E_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, E2E_DIR)
sys.path.insert(0, os.path.dirname(os.path.dirname(E2E_DIR)))  # the editor's folder, for spritelib
from spritelib import gpl, png, tqsprite  # noqa: E402
from test_dialogs import TOP, editor, page, ready, run_action, wait_dialog, wait_saved  # noqa: E402

SPRITE = 'sprites/proposed.tqsprite'
SHEET = 'sprites/export/proposed.png'
PROPOSAL_ROW = '.tl-phead[data-l="0"]'


def shot(b, artifacts, name, selector=None):
    if artifacts:
        b.frames(2)
        b.screenshot(os.path.join(artifacts, 'proposals', name + '.png'), selector=selector)


def no_errors(b):
    errors = b.errors()
    assert not errors, 'console errors:\n' + '\n'.join(errors)


def palette(project):
    return [bytes(c) + b'\xff' for c in gpl.load_gpl(os.path.join(project, 'tumeric-256.gpl')).colors]


def sprite(colors):
    """8x6, three frames. Sky: drawing A (colour 10, the top half) linked in frames 1-2, B (colour
    11) in frame 3. Top: one pixel in frame 1. Sketch: a guide layer."""
    def fill(x, y, w, h, c):
        return tqsprite.Drawing(x, y, w, h, c * (w * h))
    return tqsprite.Sprite(8, 6, frames=[100, 100, 100], layers=[
        tqsprite.Layer('Sky', [0, 0, 1], [fill(0, 0, 8, 3, colors[10]), fill(0, 0, 8, 3, colors[11])]),
        tqsprite.Layer('Top', [0, None, None], [fill(7, 5, 1, 1, colors[12])]),
        tqsprite.Layer('Sketch', [0, 0, 0], [fill(0, 5, 1, 1, colors[13])], reference=True, opacity=128),
    ], export={'mode': 'sprite', 'name': 'proposed', 'dir': 'sprites/export', 'auto': True})


def to_client(b, x, y):
    p = b.js('const p = window.__editor.view.toClient(arguments[0] + 0.5, arguments[1] + 0.5); return [p.x, p.y]', x, y)
    return int(round(p[0])), int(round(p[1]))


def menu_labels(b):
    return b.js('return [...document.querySelectorAll("#popup-root .menu-item")].map((x) => '
                '[x.querySelector(".menu-label").textContent, x.disabled])')


def right_click(b, selector):
    b.click_on(selector, button=2)
    b.wait_for('!!document.querySelector("#popup-root .menu")', message='a menu on ' + selector)


def click_menu(b, label):
    i = b.js('return [...document.querySelectorAll("#popup-root .menu-item")].findIndex((x) => '
             'x.querySelector(".menu-label").textContent === arguments[0])', label)
    assert i >= 0, 'menu item %r not in %r' % (label, menu_labels(b))
    b.js('document.querySelectorAll("#popup-root .menu-item")[arguments[0]].id = "pr-mi"', i)
    b.click_on('#pr-mi')
    b.frames(2)


def status(b):
    return b.js('return document.querySelector(".sb-msg").textContent')


def flags(b):
    return b.js('return [...document.querySelectorAll(".sb-flags .sb-flag")].map((f) => f.textContent)')


def proposal_px(b, x, y, frame=0):
    return editor(b, 'e.doc.layers[0].cels[%d].proposal?.pixels[%d] ?? null' % (frame, y * 8 + x))


def drawing_px(b, x, y, frame=0):
    return editor(b, 'e.doc.layers[0].cels[%d].pixels[%d]' % (frame, y * 8 + x))


def marks(b):
    """Frames whose proposal cell carries the mark."""
    return b.js('return [...document.querySelectorAll(\'.tl-pcell[data-l="0"]\')].filter((c) => c.classList.contains("has")).map((c) => +c.dataset.f)')


def test_proposal_layer_paint_show_game_merge_clear_delete(browser, server, project, artifacts):
    b = browser
    colors = palette(project)
    status_code, body = server.request('PUT', '/api/sprite?path=' + SPRITE, tqsprite.to_json(tqsprite.normalize(sprite(colors))))
    assert status_code == 200, body
    ready(b, 'index.html?file=' + SPRITE)
    sky_color = editor(b, 'e.palette.colors[10]')
    pen = editor(b, 'e.palette.colors[40]')

    # 1. Guide layers are not offered a proposal layer; Sky is. It appears right under Sky's row.
    right_click(b, '.tl-lhead[data-l="2"]')
    assert 'Add proposal layer' not in [label for label, _ in menu_labels(b)]
    b.key('Escape')
    right_click(b, '.tl-lhead[data-l="0"]')
    click_menu(b, 'Add proposal layer')
    b.wait_for('!!document.querySelector(arguments[0])', PROPOSAL_ROW, message='the proposal row')
    order = b.js('return [...document.querySelectorAll(".tl-lhead")].map((h) => h.dataset.l + (h.dataset.side === "proposal" ? "p" : ""))')
    assert order == ['2', '1', '0', '0p'], order
    assert editor(b, '[e.layer, e.side, e.doc.layers[0].proposal]') == [0, 'proposal', {'visible': True, 'inGame': False}]
    assert b.js('return document.querySelector(".tl-cell.cur").dataset.side') == 'proposal'
    assert b.js('return document.querySelector(arguments[0]).classList.contains("cur")', PROPOSAL_ROW)
    assert 'painting on proposal' in flags(b)
    in_game = PROPOSAL_ROW + ' .tl-ingame'
    assert b.js('return document.querySelector(arguments[0]).getAttribute("aria-pressed")', in_game) == 'false'
    assert 'Not in the game' in b.js('return document.querySelector(arguments[0]).title', in_game)

    # 2. The pencil paints into the proposal; the hand-drawn pixels stay. Frames 1 and 2 share
    # drawing A, so both get the mark.
    b.key('b')
    editor(b, 'e.setColor("primary", e.palette.colors[40])')
    b.click(*to_client(b, 2, 1))
    b.frames(2)
    assert proposal_px(b, 2, 1) == pen
    assert drawing_px(b, 2, 1) == sky_color
    assert marks(b) == [0, 1]
    assert editor(b, 'e.view.sample(2, 1)') == pen, 'shown right above its drawing'
    assert 'Painting on the proposal' in status(b) or 'proposal' in status(b).lower(), status(b)
    shot(b, artifacts, 'painted', '#timeline')

    # 3. Its eye hides it (one undo step); the bar's Proposals toggle hides them all (view only).
    b.click_on(PROPOSAL_ROW + ' [data-act="proposal-visible"]')
    b.frames(2)
    assert editor(b, 'e.view.sample(2, 1)') == sky_color
    assert editor(b, 'e.history.undoLabel') == 'Hide proposal'
    b.key('Control+z')
    b.frames(2)
    assert editor(b, 'e.view.sample(2, 1)') == pen
    b.click_on('.tl-bar [data-action="view.proposals"]')
    b.frames(2)
    assert editor(b, '[e.showProposals, e.view.sample(2, 1)]') == [False, sky_color]
    assert b.js('return document.querySelector("#timeline").classList.contains("no-proposals")')
    b.click(*to_client(b, 3, 1))  # painting a hidden proposal is refused
    b.frames(1)
    assert proposal_px(b, 3, 1) == 0
    assert 'Proposals are hidden' in status(b), status(b)
    b.click_on('.tl-bar [data-action="view.proposals"]')
    b.frames(2)
    assert editor(b, '[e.showProposals, e.view.sample(2, 1)]') == [True, pen]

    # 4. In game: the switch on the row; the export dialog names the layer; save exports it.
    b.click_on(in_game)
    b.frames(2)
    assert editor(b, '[e.doc.layers[0].proposal.inGame, e.history.undoLabel]') == [True, 'Proposal in the game']
    assert b.js('return document.querySelector(arguments[0]).getAttribute("aria-pressed")', in_game) == 'true'
    run_action(b, 'file.export-settings')
    wait_dialog(b, 'Game export')
    text = b.js('return document.querySelector(arguments[0] + " .ex-proposals").textContent', TOP)
    assert '“Sky”' in text, text
    shot(b, artifacts, 'export-dialog', TOP)
    b.key('Escape')
    b.key('Control+s')
    wait_saved(b)
    saved, _ = tqsprite.parse(open(os.path.join(project, *SPRITE.split('/')), encoding='utf-8').read())
    assert saved.layers[0].proposal == {'visible': True, 'game': True}
    assert saved.layers[0].drawings[0].proposal.key()[:4] == (2, 1, 1, 1)
    w, _, rgba = png.decode(open(os.path.join(project, *SHEET.split('/')), 'rb').read())
    at = lambda x, y: rgba[(y * w + x) * 4:(y * w + x) * 4 + 4]  # noqa: E731
    assert at(2, 1) == colors[40] and at(3, 1) == colors[10], 'the proposal is flattened over its drawing'

    # 5. A reload brings it back as it was: the row, the mark, In game.
    ready(b, 'index.html?file=' + SPRITE)
    b.wait_for('!!document.querySelector(arguments[0])', PROPOSAL_ROW, message='the proposal row after a reload')
    assert marks(b) == [0, 1]
    assert editor(b, '[e.side, e.doc.layers[0].proposal.inGame]') == ['drawing', True]

    # 6. Clicking the layer's own row goes back to its drawing side.
    b.click_on('.tl-cell[data-l="0"][data-f="1"]:not(.tl-pcell)')
    assert editor(b, '[e.layer, e.side, e.frame]') == [0, 'drawing', 1]
    assert 'painting on proposal' not in flags(b)
    b.click_on('.tl-pcell[data-l="0"][data-f="1"]')
    assert editor(b, '[e.side, e.frame]') == ['proposal', 1]

    # 7. Merge into drawing (frame 2 shows drawing A too): one undo step.
    right_click(b, '.tl-pcell[data-l="0"][data-f="1"]')
    items = dict(menu_labels(b))
    assert {'Merge into drawing', 'Clear proposal in this drawing', 'Delete proposal layer'} <= set(items), items
    click_menu(b, 'Merge into drawing')
    assert drawing_px(b, 2, 1) == pen
    assert proposal_px(b, 2, 1) == 0
    assert marks(b) == []
    assert 'Merged 1 proposal pixel into drawing A' in status(b), status(b)
    b.key('Control+z')
    b.frames(2)
    assert [drawing_px(b, 2, 1), proposal_px(b, 2, 1)] == [sky_color, pen]
    assert marks(b) == [0, 1]
    assert editor(b, '[e.layer, e.side]') == [0, 'proposal'], 'undo shows the proposal side'

    # 8. Delete (no selection) on the proposal side clears the proposal, never the drawing.
    b.key('Delete')
    b.frames(2)
    assert proposal_px(b, 2, 1) == 0 and drawing_px(b, 2, 1) == sky_color
    assert editor(b, 'e.doc.layers[0].cels[1] !== null')
    b.key('Control+z')
    b.frames(2)
    assert proposal_px(b, 2, 1) == pen

    # 9. Merging layers is refused while one has proposal pixels.
    right_click(b, '.tl-lhead[data-l="1"]')
    click_menu(b, 'Merge down')
    assert 'proposal pixels cannot be merged' in status(b), status(b)
    assert editor(b, 'e.doc.layers.length') == 3

    # 10. Delete proposal layer, and Ctrl+Z brings it all back.
    right_click(b, PROPOSAL_ROW)
    click_menu(b, 'Delete proposal layer')
    assert not b.js('return !!document.querySelector(arguments[0])', PROPOSAL_ROW)
    assert editor(b, '[e.side, e.doc.layers[0].proposal, e.doc.layers[0].cels[0].proposal]') == ['drawing', None, None]
    b.key('Control+z')
    b.wait_for('!!document.querySelector(arguments[0])', PROPOSAL_ROW, message='the proposal row back')
    assert proposal_px(b, 2, 1) == pen
    shot(b, artifacts, 'timeline')
    no_errors(b)


def test_proposal_side_selection_paste_and_duplicate(browser, server, project, artifacts):
    b = browser
    colors = palette(project)
    rel = 'sprites/proposed-2.tqsprite'
    doc = sprite(colors)
    sky = doc.layers[0]
    sky.proposal = {'visible': True, 'game': False}
    sky.drawings[0].proposal = tqsprite.Drawing(0, 4, 2, 1, colors[40] * 2)
    status_code, body = server.request('PUT', '/api/sprite?path=' + rel, tqsprite.to_json(tqsprite.normalize(doc)))
    assert status_code == 200, body
    ready(b, 'index.html?file=' + rel)
    b.wait_for('!!document.querySelector(arguments[0])', PROPOSAL_ROW, message='the proposal row')
    pen = editor(b, 'e.palette.colors[40]')

    # Select all on the proposal side, then move: only the proposal pixels move.
    b.click_on('.tl-pcell[data-l="0"][data-f="0"]')
    b.key('Control+a')
    b.key('ArrowRight')
    assert editor(b, '!!e.selection.floating && e.selection.floating.side === "proposal"')
    b.key('Enter')
    b.frames(2)
    assert [proposal_px(b, 0, 4), proposal_px(b, 1, 4), proposal_px(b, 2, 4)] == [0, pen, pen]
    assert editor(b, 'e.doc.layers[0].cels[0].pixels.slice(0, 24).every((p) => p === e.palette.colors[10])'), 'Sky itself did not move'

    # Copy on the proposal side, paste on Top's drawing side: an ordinary paste there.
    b.key('Control+c')
    b.click_on('.tl-cell[data-l="1"][data-f="0"]')
    page(b, 'import("./js/shortcuts.js").then((m) => m.run("edit.paste"))')
    b.wait_for('!!window.__editor.selection?.floating', message='the pasted pixels')
    b.key('Enter')
    assert editor(b, 'e.doc.layers[1].cels[0].pixels[4 * 8 + 1]') == pen
    assert editor(b, 'e.doc.layers[1].proposal') is None

    # Duplicate Sky: the copy has its own proposal layer and proposal pixels.
    right_click(b, '.tl-lhead[data-l="0"]')
    click_menu(b, 'Duplicate layer')
    assert editor(b, '[e.doc.layers[1].name, e.doc.layers[1].proposal, e.doc.layers[1].cels[0].proposal.pixels[4 * 8 + 1]]') == \
        ['Sky copy', {'visible': True, 'inGame': False}, pen]
    assert b.js('return !!document.querySelector(\'.tl-phead[data-l="1"]\')')
    no_errors(b)
