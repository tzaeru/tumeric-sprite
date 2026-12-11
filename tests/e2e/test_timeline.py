"""Timeline (exposure sheet), layers, animations, playback and the preview panel, driven with real
pointer and key events. The frames.js rules and the timeline actions behind them are unit tests
in test-frames.js.

screen1.aseprite: 480x270, 7 frames x 250 ms, 9 layers (bottom first: Sky, Cloud1-3, Terrain,
Background trees, Tree Shadow, Big Tree, Blur Layer), one tag "CloudShift"; every layer except Big
Tree is locked after import. main-character.aseprite: 1 layer, frames 1500/150/150/1200 ms, one tag
"PingPong" over all four.

    python3 tests/run_browser_tests.py --e2e -k timeline [--artifacts DIR]
"""
import os
import time

SKY, TERRAIN, TREE_SHADOW, BIG_TREE, BLUR = 0, 4, 6, 7, 8


def open_sprite(b, path, ready):
    b.goto('index.html?file=' + path)
    b.wait_for('!!(window.__editor && window.__editor.doc && window.__editor.palette'
               ' && window.__editor.palette.size > 200 && %s)' % ready, timeout=20)
    b.frames(2)


def open_screen1(b):
    open_sprite(b, 'sprites/screen1.aseprite', 'document.querySelectorAll(".tl-cell").length === 63')


def open_character(b):
    open_sprite(b, 'sprites/main-character.aseprite', '!!document.querySelector(".tl-cell")')


def cell(layer, frame):
    return '.tl-cell[data-l="%d"][data-f="%d"]' % (layer, frame)


def cels(b, layer):
    """Drawing ids of a layer's cels (None = empty)."""
    return b.js('return __editor.doc.layers[arguments[0]].cels.map((d) => d ? d.id : null)', layer)


def ed(b, expr):
    return b.js('const ed = window.__editor; return (%s);' % expr)


def tags(b):
    return ed(b, 'ed.doc.tags.map((t) => [t.name, t.from, t.to])')


def status(b):
    return b.js('return document.querySelector(".sb-msg").textContent')


def preview_caption(b):
    return b.js('return document.querySelector(".pv-caption").textContent')


def no_errors(b):
    errors = b.errors()
    assert not errors, 'console errors:\n' + '\n'.join(errors)


def shot(b, artifacts, name, selector=None):
    if artifacts:
        b.frames(2)
        b.screenshot(os.path.join(artifacts, 'timeline', name + '.png'), selector=selector)


def center(b, selector):
    r = b.rect(selector, scroll=True)
    assert r, 'no element %s' % selector
    return int(r['x'] + r['width'] / 2), int(r['y'] + r['height'] / 2)


def menu_labels(b):
    return b.js('return [...document.querySelectorAll("#popup-root .menu-item .menu-label")].map((e) => e.textContent)')


def right_click(b, selector):
    x, y = center(b, selector)
    b.click(x, y, button=2)
    b.wait_for('!!document.querySelector("#popup-root .menu")')


def click_menu(b, label):
    i = b.js('return [...document.querySelectorAll("#popup-root .menu-item")].findIndex((x) => '
             'x.querySelector(".menu-label").textContent === arguments[0])', label)
    assert i >= 0, 'menu item %r not in %r' % (label, menu_labels(b))
    b.js('document.querySelectorAll("#popup-root .menu-item")[arguments[0]].id = "tl-mi"', i)
    b.click_on('#tl-mi')


def set_field(b, selector, value):
    b.js('const i = document.querySelector(arguments[0]); i.focus(); i.select();', selector)
    b.key('Control+a')
    b.type_text(str(value))


def wait_focus(b, cls):
    b.wait_for('document.activeElement && document.activeElement.classList.contains(arguments[0])', cls)


def preview_sum(b):
    return b.js('const c = document.querySelector(".pv-canvas"); const d = c.getContext("2d")'
                '.getImageData(0, 0, c.width, c.height).data; let n = 0;'
                'for (let i = 0; i < d.length; i += 4) n = (n * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) % 1000000007;'
                'return n')


# ---------------------------------------------------------------- what the timeline shows

def test_exposure_sheet_thumbnails_zoom_and_focus_mode(browser, artifacts):
    b = browser
    open_screen1(b)
    heads = b.js('return [...document.querySelectorAll(".tl-lhead .tl-lname")].map((e) => e.textContent)')
    assert heads == ['Blur Layer', 'Big Tree', 'Tree Shadow', 'Background trees', 'Terrain', 'Cloud1', 'Cloud2',
                     'Cloud3', 'Sky'], heads  # top layer first
    durs = b.js('return [...document.querySelectorAll(".tl-fdur")].map((e) => e.textContent)')
    assert durs == ['250'] * 7, durs
    # Sky: one drawing held across all 7 frames -> a letter, then continuation lines, then an end cap
    sky = b.js('return [...document.querySelectorAll(".tl-cell[data-l=\\"0\\"]")].map((e) => e.className)')
    assert 'start' in sky[0] and b.js('return document.querySelector(arguments[0]).textContent', cell(SKY, 0)) == 'A'
    assert all('hold' in c for c in sky[1:]), sky
    assert 'end' in sky[6] and 'end' not in sky[5], sky
    assert b.js('return document.querySelector(arguments[0]).textContent', cell(SKY, 3)) == ''
    # Big Tree has new drawings in most frames: letters, no holds except E held over frames 5-6
    letters = b.js('return [...document.querySelectorAll(".tl-cell[data-l=\\"7\\"]")].map((e) => e.textContent)')
    assert letters == ['A', 'B', 'C', 'D', 'E', '', 'F'], letters
    # locks are visible on every locked layer
    locked = ed(b, 'ed.doc.layers.map((l) => l.locked)')
    shown = b.js('return __editor.doc.layers.map((l, i) => !!document.querySelector(`.tl-lhead[data-l="${i}"] .tl-lock.on`))')
    assert locked == shown and sum(locked) >= 7, (locked, shown)
    # the animation bar spans its frames
    tag = b.rect('.tl-tag')
    first, last = b.rect('.tl-fhead[data-f="0"]'), b.rect('.tl-fhead[data-f="6"]')
    assert abs(tag['left'] - first['left']) < 4 and abs(tag['right'] - last['right']) < 4, (tag, first, last)
    assert 'CloudShift' in b.js('return document.querySelector(".tl-tag").textContent')
    # current cell outlined, same-drawing cells highlighted (Blur Layer A shows in 1-7)
    assert 'cur' in b.js('return document.querySelector(arguments[0]).className', cell(BLUR, 0))
    assert b.js('return document.querySelectorAll(".tl-cell.related").length') == 6
    # a room opens at 2x (1600x1000) with compact rows for its 9 layers
    assert ed(b, 'ed.view.zoom') == 2
    assert b.js('return document.querySelector("#timeline").classList.contains("compact")')
    shot(b, artifacts, 'screen1', '#timeline')

    # hovering a cell shows its drawing; an empty cell none; the menu has one per "Show drawing"
    b.move(*center(b, cell(BIG_TREE, 2)))
    b.wait_for('!!document.querySelector("#popup-root .tl-thumb canvas")', timeout=3)
    cap = b.js('return document.querySelector(".tl-thumb-cap").textContent')
    assert cap.startswith('Drawing C · Big Tree · frame 3'), cap
    lit = b.js('const c = document.querySelector(".tl-thumb canvas"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;'
               'let n = 0; for (let i = 3; i < d.length; i += 4) n += d[i] ? 1 : 0; return n')
    assert lit > 50, lit
    b.move(*center(b, cell(BIG_TREE, 5)))
    b.frames(2)
    assert 'frames 5-6 (linked)' in b.js('return document.querySelector(".tl-thumb-cap").textContent')
    b.move(*center(b, '.view-canvas'))
    b.frames(2)
    assert not b.js('return !!document.querySelector(".tl-thumb")')
    right_click(b, cell(BIG_TREE, 2))
    n = b.js('return [...document.querySelectorAll("#popup-root .menu-item")].filter((x) => '
             'x.querySelector(".menu-label").textContent.startsWith("Show drawing") && x.querySelector(".tl-mthumb canvas")).length')
    assert n == 6, n
    b.key('Escape')

    # H (focus mode) hides the panels and the timeline; its shortcuts still work
    b.key('h')
    b.wait_for('return getComputedStyle(document.querySelector("#side")).display === "none"')
    assert b.js('return getComputedStyle(document.querySelector("#timeline")).display') == 'none'
    assert 'H shows them again' in status(b)
    b.key('n')
    assert ed(b, 'ed.doc.frames.length') == 8
    b.click_on('.tl-focus-chip')
    b.wait_for('return getComputedStyle(document.querySelector("#timeline")).display !== "none"')
    no_errors(b)


# ---------------------------------------------------------------- cels

def test_cells_toggle_by_key_click_menu_and_drag(browser):
    b = browser
    open_screen1(b)
    before = cels(b, BIG_TREE)
    b.click_on(cell(BIG_TREE, 2))
    assert ed(b, '[ed.layer, ed.frame]') == [BIG_TREE, 2]
    b.key('.', 'ArrowDown')  # . and , step frames; arrows step layers (nothing selected)
    assert ed(b, '[ed.layer, ed.frame]') == [TREE_SHADOW, 3]
    b.key(',', 'ArrowUp')
    b.key('t')
    assert cels(b, BIG_TREE)[2] is None
    assert 'empty' in b.js('return document.querySelector(arguments[0]).className', cell(BIG_TREE, 2))
    b.key('t')  # a true toggle: the same drawing comes back
    assert cels(b, BIG_TREE) == before
    # double-click hides, double-click shows again
    b.double_click(*center(b, cell(BIG_TREE, 4)))
    assert cels(b, BIG_TREE)[4] is None
    b.double_click(*center(b, cell(BIG_TREE, 4)))
    assert cels(b, BIG_TREE) == before
    # context menu: Empty in this frame, then Show drawing A
    right_click(b, cell(BIG_TREE, 1))
    click_menu(b, 'Empty in this frame')
    assert cels(b, BIG_TREE)[1] is None
    right_click(b, cell(BIG_TREE, 1))
    click_menu(b, 'Show drawing A')
    assert cels(b, BIG_TREE)[1] == before[0]
    # toolbar button
    b.click_on('.tl-bar button[data-action="cel.toggle"]')
    assert cels(b, BIG_TREE)[1] is None
    # Delete with nothing selected empties the current cel; locked layers refuse
    b.key('Control+z')
    assert cels(b, BIG_TREE)[1] == before[0]
    b.key('Delete')
    assert cels(b, BIG_TREE)[1] is None
    b.click_on(cell(SKY, 3))
    b.key('t')
    assert cels(b, SKY)[3] is not None
    assert 'locked' in status(b)
    # undo / redo walk back through the 7 cel edits (the refused one on Sky recorded nothing)
    assert ed(b, 'ed.history.undoStack.length') == 7
    for _ in range(7):
        b.key('Control+z')
    assert cels(b, BIG_TREE) == before
    b.key('Control+Shift+z')
    assert cels(b, BIG_TREE)[2] is None
    # dragging along a row holds the first drawing over the cells passed
    a = before[0]
    x0, y = center(b, cell(BIG_TREE, 0))
    x3, _ = center(b, cell(BIG_TREE, 3))
    b.drag([(x0, y), (x0 + 20, y), (x3, y)])
    assert cels(b, BIG_TREE)[:4] == [a] * 4
    assert ed(b, 'ed.history.undoLabel') == 'Link drawing A'
    holds = b.js('return [1, 2, 3].map((f) => document.querySelector(`.tl-cell[data-l="7"][data-f="${f}"]`).className)')
    assert all('hold' in c for c in holds), holds
    b.key('Control+z')
    assert cels(b, BIG_TREE)[1] == before[1]
    no_errors(b)


# ---------------------------------------------------------------- frames and durations

def test_frames_add_copy_delete_move_and_durations(browser):
    b = browser
    open_screen1(b)
    b.click_on(cell(BIG_TREE, 6))  # last frame of CloudShift
    b.key('n')
    assert ed(b, '[ed.doc.frames.length, ed.frame]') == [8, 7]
    assert ed(b, 'ed.doc.layers[7].cels[7] === ed.doc.layers[7].cels[6]'), 'hold'
    assert tags(b) == [['CloudShift', 0, 7]], 'N after the last frame still builds the animation'
    assert b.js('return document.querySelectorAll(".tl-fhead").length') == 8
    b.key('Shift+N')
    assert ed(b, 'ed.doc.frames.length') == 9
    assert ed(b, 'ed.doc.layers[7].cels[8] !== ed.doc.layers[7].cels[7]'), 'copy'
    assert ed(b, 'ed.doc.layers[7].cels[8].pixels.every((p, i) => p === ed.doc.layers[7].cels[7].pixels[i])')
    b.click_on('.tl-bar button[data-action="frame.delete"]')
    assert ed(b, 'ed.doc.frames.length') == 8
    assert not b.js('return !!document.querySelector(\'.tl-bar [data-action="frame.move-left"]\')'), 'only in the frame menu'
    right_click(b, '.tl-fhead[data-f="7"]')
    click_menu(b, 'Move left')
    assert ed(b, 'ed.frame') == 6
    b.key('Control+z', 'Control+z')
    assert ed(b, 'ed.doc.frames.length') == 9
    b.key('Control+z', 'Control+z')
    assert ed(b, 'ed.doc.frames.length') == 7
    assert tags(b) == [['CloudShift', 0, 6]]
    b.key('Control+Shift+z')
    assert ed(b, 'ed.doc.frames.length') == 8

    # dragging across frame numbers selects a range (and scrubs the canvas along)
    a, z = center(b, '.tl-fhead[data-f="1"] .tl-fnum'), center(b, '.tl-fhead[data-f="5"] .tl-fnum')
    b.drag([a, (a[0] + 20, a[1]), z])
    assert ed(b, '[ed.frameSel.from, ed.frameSel.to, ed.frame]') == [1, 5, 5]
    assert b.js('return document.querySelectorAll(".tl-fhead.sel").length') == 5
    b.click_on('.tl-fhead[data-f="2"] .tl-fnum')
    b.click_on('.tl-fhead[data-f="4"] .tl-fdur', modifiers='Shift')  # the ms selects too
    assert ed(b, '[ed.frameSel.from, ed.frameSel.to, ed.frame]') == [2, 4, 4]
    assert not b.js('return !!document.querySelector(".popover")'), 'a click never opens the editor'
    # a double-click right after the Shift+click keeps the selection and edits all of it
    b.double_click(*center(b, '.tl-fhead[data-f="4"]'))
    wait_focus(b, 'tl-num')
    assert 'frames 3-5' in b.js('return document.querySelector(".popover .tl-pop-sub").textContent')
    b.key('Control+a')
    b.type_text('120\n')
    assert ed(b, 'ed.doc.frames.map((f) => f.duration)') == [250, 250, 120, 120, 120, 250, 250, 250]
    assert b.js('return document.querySelector(\'.tl-fhead[data-f="4"] .tl-fdur\').textContent') == '120'
    # the toolbar's Duration field: "mixed" for a mixed selection, Enter applies and leaves the field
    field = '.tl-bar .tl-dur-input'
    b.click_on('.tl-fhead[data-f="1"]')
    b.click_on('.tl-fhead[data-f="3"]', modifiers='Shift')
    assert b.js('return [document.querySelector(arguments[0]).value, document.querySelector(arguments[0]).placeholder]', field) == ['', 'mixed']
    assert 'frames 2-4' in b.js('return document.querySelector(".tl-dur-what").textContent')
    set_field(b, field, 90)
    b.key('Enter')
    assert ed(b, 'ed.doc.frames.map((f) => f.duration)') == [250, 90, 90, 90, 120, 250, 250, 250]
    assert ed(b, 'ed.history.undoLabel') == 'Frame durations'
    assert b.js('return document.activeElement === document.querySelector(arguments[0])', field) is False
    b.key('Control+z', 'Control+z')
    assert ed(b, 'ed.doc.frames.map((f) => f.duration)') == [250] * 8
    no_errors(b)


# ---------------------------------------------------------------- layers

def test_layers_new_rename_duplicate_delete_and_merge_down(browser):
    b = browser
    open_screen1(b)
    b.click_on('.tl-lhead[data-l="7"] .tl-lname')
    b.key('Shift+L')
    assert ed(b, '[ed.doc.layers.length, ed.layer]') == [10, 8]
    assert b.js('return document.querySelectorAll(".tl-lhead").length') == 10
    # a new layer opens its name field; the name is part of the same undo step
    wait_focus(b, 'tl-rename')
    assert b.js('return document.activeElement.value') == 'Layer 10'
    b.key('Control+a')
    b.type_text('Eyes\n')
    assert ed(b, '[ed.doc.layers[8].name, ed.history.undoStack.length, ed.history.undoLabel]') == ['Eyes', 1, 'New layer']
    # double-click renames (typing is no shortcut); Esc cancels
    b.double_click(*center(b, '.tl-lhead[data-l="8"] .tl-lname'))
    wait_focus(b, 'tl-rename')
    b.key('Control+a')
    b.type_text('Oak\n')
    assert ed(b, '[ed.doc.layers[8].name, ed.tool]') == ['Oak', 'pencil']
    assert b.js('return document.querySelector(\'.tl-lhead[data-l="8"] .tl-lname\').textContent') == 'Oak'
    b.key('Control+z')
    assert ed(b, 'ed.doc.layers[8].name') == 'Eyes'
    b.double_click(*center(b, '.tl-lhead[data-l="8"] .tl-lname'))
    wait_focus(b, 'tl-rename')
    b.type_text('zzz')
    b.key('Escape')
    assert ed(b, 'ed.doc.layers[8].name') == 'Eyes'
    # duplicate, delete twice, and undo it all
    b.click_on('.tl-bar button[data-action="layer.duplicate"]')
    assert ed(b, 'ed.doc.layers.map((l) => l.name).slice(8, 10)') == ['Eyes', 'Eyes copy']
    b.click_on('.tl-bar button[data-action="layer.delete"]')
    b.click_on('.tl-bar button[data-action="layer.delete"]')
    assert ed(b, 'ed.doc.layers.length') == 9
    for _ in range(4):
        b.key('Control+z')
    assert ed(b, 'ed.doc.layers.length') == 9
    assert 'Eyes' not in ed(b, 'ed.doc.layers.map((l) => l.name)')
    b.key('Control+Shift+z')
    assert ed(b, '[ed.doc.layers.length, ed.doc.layers[8].name]') == [10, 'Eyes']

    # merge down is in the layer menu only; onto a locked layer it says to unlock first
    assert not b.js('return !!document.querySelector(\'.tl-bar [data-action="layer.merge-down"]\')')
    right_click(b, '.tl-lhead[data-l="7"] .tl-lname')  # Big Tree, above the locked Tree Shadow
    click_menu(b, 'Merge down')
    assert ed(b, 'ed.doc.layers.length') == 10
    assert 'Unlock' in status(b)
    b.click_on('.tl-lhead[data-l="6"] .tl-lock')
    shadow, tree = cels(b, TREE_SHADOW), cels(b, BIG_TREE)
    right_click(b, '.tl-lhead[data-l="7"] .tl-lname')
    click_menu(b, 'Merge down')
    assert ed(b, '[ed.doc.layers.length, ed.doc.layers[6].name]') == [9, 'Tree Shadow']
    b.key('Control+z')
    assert ed(b, 'ed.doc.layers.length') == 10
    assert cels(b, TREE_SHADOW) == shadow and cels(b, BIG_TREE) == tree
    no_errors(b)


def test_layer_header_eye_solo_guide_and_drag_reorder(browser):
    b = browser
    open_screen1(b)
    eye = '.tl-lhead[data-l="%d"] .tl-eye'
    b.click_on(eye % BIG_TREE)
    assert not ed(b, 'ed.doc.layers[7].visible')
    assert 'l-hidden' in b.js('return document.querySelector(arguments[0]).className', cell(BIG_TREE, 0))
    assert 'still in the game' in b.js('return document.querySelector(arguments[0]).title', eye % BIG_TREE)
    b.key('Control+z')
    assert ed(b, 'ed.doc.layers[7].visible')
    # Alt+click on an eye shows only that layer; again brings the others back
    before = ed(b, 'ed.doc.layers.map((l) => l.visible)')
    b.click_on(eye % TERRAIN, modifiers='Alt')
    assert ed(b, 'ed.doc.layers.map((l) => l.visible)') == [i == TERRAIN for i in range(9)]
    b.click_on(eye % TERRAIN, modifiers='Alt')
    assert ed(b, 'ed.doc.layers.map((l) => l.visible)') == before
    # one Guide toggle: on = a faded reference layer with an opacity slider; off = in the game again
    b.click_on('.tl-lhead[data-l="7"] .tl-lname')
    b.click_on('.tl-lhead[data-l="7"] .tl-guide')
    assert ed(b, '[ed.doc.layers[7].reference, ed.doc.layers[7].opacity, ed.history.undoLabel]') == [True, 128, 'Make guide layer']
    assert b.js('return !!document.querySelector(\'.tl-lhead[data-l="7"] .tl-opacity\')')
    assert 'never in the game' in b.js('return document.querySelector(arguments[0]).title', eye % BIG_TREE)
    b.click_on('.tl-lhead[data-l="7"] .tl-guide')
    assert ed(b, '[ed.doc.layers[7].reference, ed.doc.layers[7].exported]') == [False, True]
    # drag Big Tree's header below Terrain (display order: Blur, Big Tree, Tree Shadow, Bg trees, Terrain...)
    src = center(b, '.tl-lhead[data-l="7"] .tl-lname')
    terrain = b.rect('.tl-lhead[data-l="4"]')
    dst = (src[0], int(terrain['bottom'] - 3))
    b.drag([src, (src[0], src[1] + 10), (src[0], (src[1] + dst[1]) // 2), dst])
    names = ed(b, 'ed.doc.layers.map((l) => l.name)')
    assert names.index('Big Tree') == 4 and names.index('Terrain') == 5, names
    assert ed(b, 'ed.doc.layers[ed.layer].name') == 'Big Tree'
    b.key('Control+z')
    assert ed(b, 'ed.doc.layers[7].name') == 'Big Tree'
    no_errors(b)


# ---------------------------------------------------------------- animations

def new_animation_popover(b, mode=None):
    b.click_on('.tl-bar button[data-action="anim.new"]')
    wait_focus(b, 'tl-name-input')
    if mode:
        b.click_on('.tl-anim-mode .seg-btn[data-value="%s"]' % mode)


def test_new_animation_at_the_end_or_from_selected_frames(browser, artifacts):
    b = browser
    open_character(b)
    b.click_on(cell(0, 1))
    new_animation_popover(b)
    assert b.js('return document.querySelector(\'.tl-anim-mode .seg-btn[data-value="new"]\').classList.contains("active")'), \
        'one frame selected: new frames by default'
    assert b.js('return document.querySelector(".popover .tl-num-s").value') == '2'
    shot(b, artifacts, 'new-animation-popover')
    set_field(b, '.popover .tl-name-input', 'blink')
    set_field(b, '.popover .tl-num-m', 150)
    b.key('Enter')
    assert not b.js('return !!document.querySelector(".popover")')
    assert tags(b) == [['PingPong', 0, 3], ['blink', 4, 5]]
    assert ed(b, 'ed.doc.frames.map((f) => f.duration)') == [1500, 150, 150, 1200, 150, 150]
    assert ed(b, 'ed.doc.layers[0].cels[4] === ed.doc.layers[0].cels[3] && ed.doc.layers[0].cels[5] === ed.doc.layers[0].cels[3]'), \
        'linked to the last frame'
    assert ed(b, '[ed.frame, ed.frameSel.from, ed.frameSel.to]') == [4, 4, 5], 'the new frames are selected'
    assert ed(b, '[ed.history.undoStack.length, ed.history.undoLabel]') == [1, 'New animation']
    # the preview follows the animation made, picked or played
    b.wait_for('return document.querySelector(".pv-caption").textContent.startsWith("blink")')
    b.click_on('.tl-tag[data-tag="0"] .tl-tag-name')
    b.wait_for('return document.querySelector(".pv-caption").textContent.startsWith("PingPong")')
    b.click_on(cell(0, 5))
    b.key('Enter')
    assert ed(b, 'ed.playing')
    b.wait_for('return document.querySelector(".pv-caption").textContent.startsWith("blink")')
    b.key('Enter')
    # problems show inline and change nothing
    new_animation_popover(b, 'new')
    set_field(b, '.popover .tl-name-input', 'blink')
    b.key('Enter')
    assert 'already' in b.js('return document.querySelector(".popover .tl-pop-error").textContent')
    set_field(b, '.popover .tl-name-input', 'talk')
    set_field(b, '.popover .tl-num-s', 0)
    b.key('Enter')
    assert 'number of frames' in b.js('return document.querySelector(".popover .tl-pop-error").textContent')
    assert b.js('return document.querySelector(".popover .tl-num-s").classList.contains("invalid")')
    b.key('Escape')
    assert not b.js('return !!document.querySelector(".popover")')
    assert ed(b, 'ed.doc.frames.length') == 6
    # "from the selected frames", from the frame menu; overlapping animations take another lane
    b.click_on('.tl-fhead[data-f="1"]')
    b.click_on('.tl-fhead[data-f="2"]', modifiers='Shift')
    right_click(b, '.tl-fhead[data-f="2"]')
    assert 'New animation (new frames at the end)…' in menu_labels(b)
    click_menu(b, 'New animation from frames 2-3…')
    wait_focus(b, 'tl-name-input')
    assert b.js('return document.querySelector(\'.tl-anim-mode .seg-btn[data-value="selected"]\').classList.contains("active")')
    set_field(b, '.popover .tl-name-input', 'wave')
    b.key('Enter')
    assert tags(b) == [['PingPong', 0, 3], ['blink', 4, 5], ['wave', 1, 2]]
    lanes = b.js('return [0, 2].map((i) => document.querySelector(`.tl-tag[data-tag="${i}"]`).getBoundingClientRect().top)')
    assert lanes[0] != lanes[1], lanes
    b.key('Control+z', 'Control+z')
    assert ed(b, '[ed.doc.frames.length, ed.doc.tags.length]') == [4, 1]
    no_errors(b)


def test_edit_an_animation_in_its_popover_by_its_ends_and_menu(browser, artifacts):
    b = browser
    open_screen1(b)
    # the editor: From/To counted from 1, direction and loop apply live; Esc puts it all back
    b.double_click(*center(b, '.tl-tag[data-tag="0"]'))
    b.wait_for('!!document.querySelector(".popover .tl-range")')
    labels = b.js('return [...document.querySelectorAll(".popover .tl-range input")].map((i) => [i.getAttribute("aria-label"), i.value])')
    assert labels == [['First frame', '1'], ['Last frame', '7']], labels
    set_field(b, '.popover .tl-range input[aria-label="First frame"]', 2)
    b.key('Tab')
    assert tags(b) == [['CloudShift', 1, 6]]
    set_field(b, '.popover .tl-range input[aria-label="Last frame"]', 9)
    b.key('Tab')
    assert 'from 1 to 7' in b.js('return document.querySelector(".popover .tl-pop-error").textContent')
    assert tags(b) == [['CloudShift', 1, 6]]
    b.click_on('.tl-dir .seg-btn[data-value="pingpong"]')
    assert ed(b, 'ed.doc.tags[0].direction') == 'pingpong'
    b.key('Escape')
    assert not b.js('return !!document.querySelector(".popover")')
    assert tags(b) == [['CloudShift', 0, 6]] and ed(b, '[ed.doc.tags[0].direction, ed.history.canUndo]') == ['forward', False]
    # again, with several changes, closed with Done: one undo step
    b.double_click(*center(b, '.tl-tag[data-tag="0"]'))
    b.wait_for('!!document.querySelector(".popover .tl-range")')
    set_field(b, '.popover .tl-range input[aria-label="Last frame"]', 5)
    b.key('Tab')
    b.click_on('.tl-dir .seg-btn[data-value="pingpong"]')
    b.click_on('.popover .tl-check input')
    b.click_on('.popover .tl-pop-actions button.primary')
    assert not b.js('return !!document.querySelector(".popover")')
    assert tags(b) == [['CloudShift', 0, 4]]
    assert ed(b, '[ed.doc.tags[0].direction, ed.doc.tags[0].loop, ed.history.undoStack.length]') == ['pingpong', False, 1]
    b.key('Control+z')
    assert tags(b) == [['CloudShift', 0, 6]] and ed(b, 'ed.doc.tags[0].direction') == 'forward'

    # dragging the ends of the bar: one undo step per drag; the start cannot pass the end
    end = b.rect('.tl-tag[data-tag="0"] .tl-tag-end.to')
    y = int(end['y'] + end['height'] / 2)
    x0 = int(end['x'] + end['width'] / 2)
    x2, x4, x6 = (center(b, '.tl-fhead[data-f="%d"]' % f)[0] for f in (2, 4, 6))
    b.drag([(x0, y), (x0 - 10, y), ((x0 + x4) // 2, y), (x4, y)])
    assert tags(b) == [['CloudShift', 0, 4]]
    assert ed(b, '[ed.history.undoLabel, ed.history.undoStack.length]') == ['Animation frames', 1]
    start = b.rect('.tl-tag[data-tag="0"] .tl-tag-end.from')
    xs = int(start['x'] + start['width'] / 2)
    b.drag([(xs, y), (xs + 10, y), (x2, y)])
    assert tags(b) == [['CloudShift', 2, 4]]
    start = b.rect('.tl-tag[data-tag="0"] .tl-tag-end.from')
    xs = int(start['x'] + start['width'] / 2)
    b.drag([(xs, y), (xs + 10, y), (x6, y)])
    assert tags(b) == [['CloudShift', 4, 4]], 'stops at the last frame'
    # Esc during a drag puts the bar back and records nothing
    n = ed(b, 'ed.history.undoStack.length')
    end = b.rect('.tl-tag[data-tag="0"] .tl-tag-end.to')
    xe = int(end['x'] + end['width'] / 2)
    b.move(xe, y)
    from browser import _move, _pause, pointer_source, key_source, key_value
    b.perform(pointer_source([_move(xe, y), {'type': 'pointerDown', 'button': 0}, _pause(30), _move(xe + 20, y), _pause(30),
                              _move(x6, y), _pause(30), _pause(30), {'type': 'pointerUp', 'button': 0}]),
              key_source([_pause(0), _pause(0), _pause(0), _pause(0), _pause(0), _pause(0),
                          {'type': 'keyDown', 'value': key_value('Escape')}, {'type': 'keyUp', 'value': key_value('Escape')}, _pause(0)]))
    assert tags(b) == [['CloudShift', 4, 4]]
    assert ed(b, 'ed.history.undoStack.length') == n
    b.key('Control+z', 'Control+z', 'Control+z')
    assert tags(b) == [['CloudShift', 0, 6]]
    shot(b, artifacts, 'tag-ends', '#timeline')

    # the bar's menu takes the selected frames
    b.click_on('.tl-fhead[data-f="4"] .tl-fnum')
    b.click_on('.tl-fhead[data-f="6"] .tl-fnum', modifiers='Shift')
    right_click(b, '.tl-tag[data-tag="0"]')
    click_menu(b, 'Use frames 5-7 (the selection)')
    assert tags(b) == [['CloudShift', 4, 6]]
    assert ed(b, 'ed.history.undoLabel') == 'Animation frames'
    no_errors(b)


# ---------------------------------------------------------------- playback and the preview

def test_play_and_the_preview_panel(browser, artifacts):
    b = browser
    open_screen1(b)
    # the preview plays the animation by itself, fitted to the panel, independent of the canvas
    b.wait_for('!!document.querySelector("#preview-panel canvas")')
    shown = set()
    t0 = time.monotonic()
    while time.monotonic() - t0 < 1.5:
        shown.add(b.js('return document.querySelector(".pv-canvas").dataset.frame'))
        time.sleep(0.08)
    assert len(shown) >= 4, shown
    assert not ed(b, 'ed.playing'), 'independent of the canvas'
    assert 'CloudShift' in preview_caption(b)
    cw, ch = b.js('const c = document.querySelector(".pv-canvas"); return [c.clientWidth, c.clientHeight]')
    assert ch <= 200 and abs(cw / ch - 480 / 270) < 0.15, (cw, ch)

    # Enter plays the canvas; Enter stops on a frame the canvas shows; pressing the canvas stops too
    b.key('Enter')
    assert ed(b, 'ed.playing')
    seen = set()
    t0 = time.monotonic()
    while time.monotonic() - t0 < 1.6:
        seen.add(ed(b, 'ed.frame'))
        time.sleep(0.07)
    assert len(seen) >= 4, seen
    assert b.js('return document.querySelector(".tl-play").classList.contains("active")')
    b.key('Enter')
    assert not ed(b, 'ed.playing')
    f = ed(b, 'ed.frame')
    time.sleep(0.4)
    assert ed(b, 'ed.frame') == f, 'stopped'
    b.frames(2)
    assert ed(b, 'ed.view.shownFrame') == f, 'the canvas shows the stopped frame'
    b.click_on('.tl-bar button[data-action="anim.play"]')
    assert ed(b, 'ed.playing')
    r = b.rect('.view-canvas')  # the canvas itself (the import note sits under it)
    b.click(int(r['x'] + 30), int(r['y'] + r['height'] - 30))
    assert not ed(b, 'ed.playing')

    # live while painting: pause the preview, paint on the frame it shows, the picture changes
    b.click_on('.pv-stage')
    assert 'paused' in preview_caption(b)
    f = int(b.js('return document.querySelector(".pv-canvas").dataset.frame'))
    before = preview_sum(b)
    b.click_on(cell(BIG_TREE, f))
    b.js('__editor.setToolOpt("size", 16); __editor.setColor("primary", __editor.palette.colors[250])')
    y = int(r['y'] + r['height'] / 2)
    b.drag([(int(r['x'] + r['width'] * 0.3), y), (int(r['x'] + r['width'] * 0.5), y), (int(r['x'] + r['width'] * 0.7), y)])
    assert ed(b, 'ed.history.undoLabel'), 'painted'
    b.frames(3)
    assert int(b.js('return document.querySelector(".pv-canvas").dataset.frame')) == f, 'still paused'
    assert preview_sum(b) != before, 'the preview follows the paint'
    b.click_on('.pv-stage')
    # "All frames", scale 2x, dark background
    b.js('const s = document.querySelector(".pv-anim"); s.value = ""; s.dispatchEvent(new Event("change"))')
    assert 'All frames' in preview_caption(b)
    b.click_on('.pv-scale .seg-btn[data-value="2"]')
    b.click_on('.pv-bg .seg-btn[data-value="dark"]')
    assert b.js('return document.querySelector(\'.pv-scale .seg-btn[data-value="2"]\').classList.contains("active")')
    shot(b, artifacts, 'preview', '#preview-panel')
    no_errors(b)
