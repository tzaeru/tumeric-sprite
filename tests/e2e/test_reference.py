"""Scale reference ("Compare with…"): the main character shown in the room being drawn and the whole
room around a character, sampled from the view canvas; it never reaches the document (eyedropper,
sample-merged fill, undo, saving), plays its animation, goes behind or in front, shows dimmed
outside the canvas, fits with the canvas ("Fit to reference"), moves with the chip's handle, the
arrow keys and by grabbing it outside the canvas, and comes back with the file after a reload.

    python3 tests/run_browser_tests.py --e2e -k reference [--artifacts DIR]

Screenshots go to <artifacts>/reference/.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
from spritelib import tqsprite  # noqa: E402
from browser import pointer_source, _move, _pause  # noqa: E402

TOP = '#dialog-root > .dlg-backdrop:last-child .dlg'
READY = ('!!(window.__editor && window.__editor.doc && window.__editor.palette'
         ' && window.__editor.palette.size > 200 && document.querySelector("#palette-panel .sw"))')
ROOM = 'sprites/screen1.aseprite'
HERO = 'sprites/main-character.aseprite'
STORE = 'tq-sprite.reference'


# ---------------------------------------------------------------- helpers

def page(b, code):
    """Evaluate code in the page's own realm (dynamic imports share its module instances)."""
    return b.js('return window.eval(arguments[0])', code)


def ready(b, url):
    b.goto(url)
    b.wait_for(READY, timeout=20)
    b.frames(2)


def ed(b, expr, *args):
    return b.js('const e = window.__editor; const r = e.reference; return (%s);' % expr, *args)


def shot(b, artifacts, name, selector=None):
    if artifacts:
        b.frames(2)
        b.screenshot(os.path.join(artifacts, 'reference', name + '.png'), selector=selector)


def no_errors(b):
    errors = b.errors()
    assert not errors, 'console errors:\n' + '\n'.join(errors)


def show_reference(b, path):
    """Pick `path` in the Compare with dialog, opened from the top-bar Reference button."""
    b.click_on('#topbar [data-action="view.reference"]')
    b.wait_for('const d = document.querySelector(arguments[0]); return !!d && d.querySelector("h2").textContent === "Compare with another sprite"',
               TOP, message='the Compare with dialog')
    row = '.rf-row[data-path="%s"]' % path
    b.wait_for('return !!document.querySelector(arguments[0])', row, message=row)
    b.click_on(row)
    b.wait_for('return !document.querySelector("#dialog-root > *") && window.__editor.reference?.path === arguments[0]',
               path, timeout=20, message='reference %s shown' % path)
    b.frames(2)


def set_anim(b, value):
    b.js('const s = document.querySelector(".ref-anim"); s.value = arguments[0]; s.dispatchEvent(new Event("change"))', value)
    b.wait_for('window.__editor.reference.anim === arguments[0]', value)
    b.frames(2)


def view_rgba(b, x, y):
    """[r, g, b, a] the view canvas shows at the centre of art pixel (x, y) (may be outside the canvas)."""
    return b.js('const v = window.__editor.view; const s = v.scale; '
                'const d = v.ctx.getImageData(Math.floor(v.ox + (arguments[0] + 0.5) * s), Math.floor(v.oy + (arguments[1] + 0.5) * s), 1, 1).data; '
                'return [d[0], d[1], d[2], d[3]]', x, y)


def doc_rgba(b, x, y):
    """[r, g, b, a] of the document's visible composite at (x, y) (what the eyedropper samples)."""
    return b.js('const p = window.__editor.view.sample(arguments[0], arguments[1]); '
                'return [p & 255, (p >>> 8) & 255, (p >>> 16) & 255, p >>> 24]', x, y)


def ref_rgba(b, x, y, frame=None):
    """[r, g, b, a] of the reference's composite (its own pixel coordinates) in a frame (default: the one shown)."""
    return b.js('const r = window.__editor.reference; const f = arguments[2] ?? r.frame; const c = r.cache.get(f); '
                'const p = c.data[arguments[1] * r.w + arguments[0]]; return [p & 255, (p >>> 8) & 255, (p >>> 16) & 255, p >>> 24]',
                x, y, frame)


def client_xy(b, x, y):
    p = b.js('const p = window.__editor.view.toClient(arguments[0] + 0.5, arguments[1] + 0.5); return [p.x, p.y]', x, y)
    return int(round(p[0])), int(round(p[1]))


def pick_spot(b, opaque=True):
    """A pixel (canvas coordinates) where the shown reference frame is opaque (or transparent) and
    differs from the document's composite there."""
    spot = b.js('''
        const e = window.__editor; const r = e.reference; const data = r.cache.get(r.frame).data;
        const W = e.doc.width, H = e.doc.height;
        for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
          const cx = r.x + x, cy = r.y + y;
          if (cx < 0 || cy < 0 || cx >= W || cy >= H) continue;
          const p = data[y * r.w + x];
          if (arguments[0] ? (p >>> 24) !== 255 : p !== 0) continue;
          if (arguments[0] && p === e.view.sample(cx, cy)) continue;
          if (!arguments[0] && (e.view.sample(cx, cy) >>> 24) !== 255) continue;
          return [cx, cy];
        }
        return null''', opaque)
    assert spot, 'no %s reference pixel over the art' % ('opaque' if opaque else 'transparent')
    return spot


def under_rgba(b, x, y):
    """[r, g, b, a] the canvas under the view canvas (the reference outside the sprite's canvas,
    dimmed) shows at the centre of art pixel (x, y)."""
    return b.js('const v = window.__editor.view; const s = v.scale; '
                'const d = v.under.getContext("2d").getImageData(Math.floor(v.ox + (arguments[0] + 0.5) * s), Math.floor(v.oy + (arguments[1] + 0.5) * s), 1, 1).data; '
                'return [d[0], d[1], d[2], d[3]]', x, y)


def device_rgba(b, dx, dy):
    """[r, g, b, a] of the view canvas at device pixel (dx, dy) relative to art pixel (0, 0)'s corner."""
    return b.js('const v = window.__editor.view; const d = v.ctx.getImageData(v.ox + arguments[0], v.oy + arguments[1], 1, 1).data; '
                'return [d[0], d[1], d[2], d[3]]', dx, dy)


def fits_whole(b, w, h, x=0, y=0):
    """The art rect (x, y, w, h) is on screen at the view's (whole) zoom, and one zoom step more
    would not fit it with Fit's 32 px margins: what Fit chose."""
    return b.js('''const v = window.__editor.view; const [x, y, w, h] = arguments; const s = v.scale;
        const x0 = v.ox + x * s, y0 = v.oy + y * s;
        const inside = x0 >= 0 && y0 >= 0 && x0 + w * s <= v.canvas.width && y0 + h * s <= v.canvas.height;
        const pad = 64 * v.dpr, n = Math.round((v.zoom + 1) * v.dpr);
        return Number.isInteger(v.zoom) && inside && (w * n > v.canvas.width - pad || h * n > v.canvas.height - pad)''',
                x, y, w, h)


def new_layer(b):
    """Shift+L, and Enter for the new layer's name field when it opens one."""
    n = b.js('return window.__editor.doc.layers.length')
    b.key('Shift+L')
    b.wait_for('window.__editor.doc.layers.length === arguments[0]', n + 1)
    b.frames(1)
    if b.js('return document.activeElement?.tagName === "INPUT"'):
        b.key('Enter')


def fits_on_screen(b, w, h, x=0, y=0):
    """The art rect (x, y, w, h) is all on screen."""
    return b.js('const v = window.__editor.view; const [x, y, w, h] = arguments; const s = v.scale; '
                'const x0 = v.ox + x * s, y0 = v.oy + y * s; '
                'return x0 >= 0 && y0 >= 0 && x0 + w * s <= v.canvas.width && y0 + h * s <= v.canvas.height', x, y, w, h)


def stored(b):
    return b.js('return JSON.parse(localStorage.getItem(arguments[0]) || "{}")', STORE)


def near(a, b, tol=3):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


# ---------------------------------------------------------------- scenarios

def test_reference_in_a_room_is_never_part_of_the_document(browser, server, project, artifacts):
    b = browser
    ready(b, 'index.html?file=' + ROOM)
    assert ed(b, '[e.doc.width, e.doc.height, e.history.canUndo, e.history.dirty]') == [480, 270, False, False]
    show_reference(b, HERO)
    # A character in a room: bottom centre, in front, its first animation, full opacity.
    assert ed(b, '[r.w, r.h, r.x, r.y, r.mode, r.opacity, r.anim, r.name]') == \
        [70, 70, 205, 200, 'front', 100, 'tag:PingPong', 'main-character']
    assert b.js('return document.querySelector(".ref-chip").hidden') is False
    assert b.js('return document.querySelector(".ref-name").textContent') == 'main-character'
    assert b.js('return document.querySelector(".ref-pos").textContent') == '205, 200'
    shot(b, artifacts, 'room-with-character')
    shot(b, artifacts, 'chip', '.ref-chip')

    # It plays its animation (PingPong: frame 3 comes after 1.8 s) and the view shows that frame.
    b.wait_for('window.__editor.reference.frame === 3', timeout=6, message='the animation plays')
    lx, ly = b.js('''const r = window.__editor.reference; const d0 = r.cache.get(0).data; const d = r.cache.get(3).data;
        for (let i = 0; i < d.length; i++) if (d[i] !== d0[i] && (d[i] >>> 24) === 255) return [i % r.w, Math.floor(i / r.w)];''')
    b.frames(2)
    assert view_rgba(b, 205 + lx, 200 + ly) == ref_rgba(b, lx, ly, 3) != ref_rgba(b, lx, ly, 0)

    set_anim(b, 'still:0')
    assert ed(b, 'r.frame') == 0
    x, y = pick_spot(b)
    ref_px = ref_rgba(b, x - 205, y - 200)
    doc_px = doc_rgba(b, x, y)
    assert ref_px != doc_px
    assert view_rgba(b, x, y) == ref_px, 'the view shows the reference pixel at its canvas position'
    tx, ty = pick_spot(b, opaque=False)
    assert view_rgba(b, tx, ty) == doc_rgba(b, tx, ty), 'transparent reference pixels show the room'
    assert view_rgba(b, 204, 230) == doc_rgba(b, 204, 230), 'left of the reference: the room'

    # Behind the room's opaque sky it disappears; in front it is back; opacity blends.
    b.click_on('.ref-mode [data-value="behind"]')
    b.frames(2)
    assert view_rgba(b, x, y) == doc_px, 'behind an opaque room the reference is hidden'
    b.click_on('.ref-mode [data-value="front"]')
    set_opacity = 'const o = document.querySelector(".ref-opacity input"); o.value = arguments[0]; o.dispatchEvent(new Event("input")); o.dispatchEvent(new Event("change"))'
    b.js(set_opacity, '50')
    b.frames(2)
    want = [round((p + q) / 2) for p, q in zip(ref_px, doc_px)]
    assert near(view_rgba(b, x, y)[:3], want[:3], 3), (view_rgba(b, x, y), want)
    b.js(set_opacity, '100')
    b.frames(2)
    assert view_rgba(b, x, y) == ref_px

    # The eyedropper picks the room, not the reference on top of it.
    b.key('I')
    b.wait_for('window.__editor.tool === "eyedropper"')
    b.click(*client_xy(b, x, y))
    b.frames(1)
    primary = ed(b, '[e.primary & 255, (e.primary >>> 8) & 255, (e.primary >>> 16) & 255, e.primary >>> 24]')
    assert primary == doc_px and primary != ref_px, (primary, doc_px, ref_px)

    # Neither moving nor restyling it records anything or dirties the file.
    grip = b.rect('.ref-grip')
    gx, gy = int(grip['x'] + 10), int(grip['y'] + grip['height'] / 2)
    b.drag([(gx, gy), (gx + 20, gy), (gx + 40, gy)])
    b.key('ArrowLeft')
    assert ed(b, '[e.history.canUndo, e.history.dirty]') == [False, False]

    # A sample-merged fill finds its region in the document only.
    rx, ry = ed(b, '[r.x, r.y]')
    assert (rx, ry) != (205, 200)
    x, y = x + rx - 205, y + ry - 200  # the same reference pixel, where it is now
    b.frames(2)
    assert view_rgba(b, x, y) == ref_px, 'the drawn reference moved with it'
    doc_px = doc_rgba(b, x, y)
    new_layer(b)
    b.key('G')
    b.js('const e = window.__editor; e.setToolOpt("sampleMerged", true); e.setToolOpt("contiguous", true); '
         'e.setColor("primary", e.palette.colors[42])')
    expected = page(b, '''Promise.all([import("./js/pixels.js"), import("./js/doc.js")]).then(([P, D]) => {
        const e = window.__editor; const W = e.doc.width, H = e.doc.height;
        const region = P.floodFill(D.compositeFrame(e.doc, e.frame, { mode: "view" }), W, H, %d, %d, { contiguous: true });
        return region.reduce((n, v) => n + (v ? 1 : 0), 0);
    })''' % (x, y))
    b.click(*client_xy(b, x, y))
    b.frames(1)
    filled = ed(b, 'e.currentDrawing().pixels.reduce((n, p) => n + (p ? 1 : 0), 0)')
    assert filled == expected and filled > 0, (filled, expected)
    b.key('Control+z', 'Control+z')
    b.wait_for('window.__editor.doc.layers.length === 9 && !window.__editor.history.canUndo')

    # Saving writes the room alone.
    b.key('Control+s')
    b.wait_for('!!document.querySelector(".save-status") && /^Saved/.test(document.querySelector(".save-status").textContent)',
               timeout=30, message='saved')
    saved = tqsprite.load(os.path.join(project, 'sprites', 'screen1.tqsprite'))
    assert [l.name for l in saved.layers] == ['Sky', 'Cloud3', 'Cloud2', 'Cloud1', 'Terrain', 'Background trees',
                                              'Tree Shadow', 'Big Tree', 'Blur Layer']
    img = tqsprite.frame_image(saved, 0, layers=[i for i, l in enumerate(saved.layers) if l.visible])
    i = (y * saved.width + x) * 4
    assert list(img[i:i + 4]) == doc_px, 'the saved frame has the room pixel under the reference'
    with open(os.path.join(project, 'sprites', 'screen1.tqsprite'), encoding='utf-8') as f:
        assert 'main-character' not in f.read()
    no_errors(b)

    # A reference whose file disappeared is dropped quietly.
    assert stored(b)['sprites/screen1.tqsprite']['path'] == HERO
    os.remove(os.path.join(project, *HERO.split('/')))
    ready(b, 'index.html?file=sprites/screen1.tqsprite')
    b.wait_for('return !(arguments[0] in JSON.parse(localStorage.getItem(arguments[1]) || "{}"))',
               'sprites/screen1.tqsprite', STORE, timeout=20, message='the stale reference forgotten')
    assert ed(b, 'r') is None and b.js('return document.querySelector(".ref-chip").hidden')
    assert 'Could not' not in b.js('return document.querySelector(".sb-msg-text").textContent')
    no_errors(b)


def test_reference_room_around_a_character(browser, server, project, artifacts):
    """A 70x70 character with the whole room around it: dimmed outside the canvas, Fit shows the
    whole room at a whole zoom, the canvas edge stays clear, the eyedropper, fill and saving ignore
    it, and grabbing it outside the canvas moves it while inside the canvas the pencil paints."""
    b = browser
    ready(b, 'index.html?file=' + HERO)
    char_zoom = ed(b, 'e.view.zoom')
    assert fits_whole(b, 70, 70), 'the character alone fits'
    show_reference(b, ROOM)
    # The character stands at the room's bottom centre; Fit to reference is on for a room.
    assert ed(b, '[r.x, r.y, r.mode, r.fit]') == [-205, -200, 'behind', True]
    assert b.js('return document.querySelector(".ref-fit input").checked') is True
    assert b.js('return document.querySelector(".ref-label").textContent') == 'Comparing with'
    set_anim(b, 'still:0')
    zoom = ed(b, 'e.view.zoom')
    assert zoom < char_zoom and fits_whole(b, 480, 270, -205, -200), 'the whole room at a whole zoom'
    assert ed(b, 'e.view.fitted') is True
    shot(b, artifacts, 'character-in-whole-room')

    # Outside the canvas the room is dimmed (half opacity over the canvas-area grey, on the canvas
    # under the view's), inside it is as it is; the canvas border stays.
    for x, y in [(-100, -50), (100, 30), (20, -120), (75, 40)]:
        room = ref_rgba(b, x + 205, y + 200)
        assert room[3] == 255
        shown = under_rgba(b, x, y)
        assert 120 <= shown[3] <= 135 and near(shown[:3], room[:3], 4), ((x, y), shown, room)
        assert view_rgba(b, x, y)[3] == 0, 'the view canvas itself stays clear around the art'
    assert under_rgba(b, 10, 10)[3] == 0, 'nothing under the canvas itself'
    tx, ty = ed(b, '''(() => { const d = e.currentDrawing()?.pixels; for (let i = 0; i < d.length; i++) if (!d[i]) return [i % e.doc.width, Math.floor(i / e.doc.width)]; })()''')
    assert view_rgba(b, tx, ty) == ref_rgba(b, tx + 205, ty + 200), 'inside: full strength'
    scale = ed(b, 'e.view.scale')
    for dx, dy in [(-1, 10), (70 * scale, 10), (10, -1), (10, 70 * scale)]:
        assert device_rgba(b, dx, dy) == [0x15, 0x15, 0x17, 255], ('canvas border', dx, dy)

    # The eyedropper picks the character's transparent pixel, not the room behind it.
    b.key('I')
    b.wait_for('window.__editor.tool === "eyedropper"')
    b.js('const e = window.__editor; e.setColor("primary", e.palette.colors[42])')
    b.click(*client_xy(b, tx, ty))
    b.frames(1)
    assert ed(b, 'e.primary') == 0

    # A sample-merged fill finds its region in the character only.
    b.key('G')
    b.wait_for('window.__editor.tool === "fill"')
    b.js('const e = window.__editor; e.setToolOpt("sampleMerged", true); e.setToolOpt("contiguous", true); '
         'e.setColor("primary", e.palette.colors[42])')
    expected = page(b, '''Promise.all([import("./js/pixels.js"), import("./js/doc.js")]).then(([P, D]) => {
        const e = window.__editor; const W = e.doc.width, H = e.doc.height;
        const region = P.floodFill(D.compositeFrame(e.doc, e.frame, { mode: "view" }), W, H, %d, %d, { contiguous: true });
        return region.reduce((n, v) => n + (v ? 1 : 0), 0);
    })''' % (tx, ty))
    before = ed(b, 'e.currentDrawing().pixels.reduce((n, p) => n + (p ? 1 : 0), 0)')
    b.click(*client_xy(b, tx, ty))
    b.frames(1)
    filled = ed(b, 'e.currentDrawing().pixels.reduce((n, p) => n + (p ? 1 : 0), 0)') - before
    assert filled == expected and filled > 0, (filled, expected)
    b.key('Control+z')
    b.wait_for('!window.__editor.history.canUndo')

    # Hovering the room outside the canvas offers to grab it (and outlines it); inside, the tool.
    b.key('B')
    b.wait_for('window.__editor.tool === "pencil"')
    b.move(*client_xy(b, -100, -50))
    b.wait_for('window.__editor.view.canvas.style.cursor === "grab" && window.__editor.view.overlay.outline')
    assert ed(b, 'e.view.brushCursor === null || e.view.cursorOverride === "grab"')
    b.move(*client_xy(b, 30, 30))
    b.wait_for('window.__editor.view.canvas.style.cursor !== "grab" && !window.__editor.view.overlay.outline')

    # Dragging the room outside the canvas moves it by whole art pixels; nothing is recorded and
    # the view stays where it is.
    view_before = ed(b, '[e.view.zoom, e.view.ox, e.view.oy]')
    gx, gy = client_xy(b, -100, -50)
    b.drag([(gx, gy), (gx + 6 * scale, gy - 3 * scale), (gx + 12 * scale, gy - 7 * scale)])
    assert ed(b, '[r.x, r.y]') == [-193, -207]
    assert b.js('return document.querySelector(".ref-pos").textContent') == '-193, -207'
    assert ed(b, '[e.history.canUndo, e.history.dirty]') == [False, False]
    assert ed(b, '[e.view.zoom, e.view.ox, e.view.oy]') == view_before
    assert near(under_rgba(b, -100 + 12, -50 - 7)[:3], ref_rgba(b, 105, 150)[:3], 4), 'the room moved with the pointer'
    # Then the arrow keys nudge it (as after using the handle).
    assert b.js('return document.activeElement === document.querySelector(".ref-grip")')
    b.key('ArrowLeft', 'Shift+ArrowDown')
    assert ed(b, '[r.x, r.y, e.frame]') == [-194, -197, 0]

    # Esc during a drag puts it back.
    gx, gy = client_xy(b, -100, -50)
    b.perform(pointer_source([_move(gx, gy), {'type': 'pointerDown', 'button': 0}, _pause(16), _move(gx + 40, gy + 40), _pause(16)]))
    b.wait_for('window.__editor.reference.x !== -194')
    b.key('Escape')
    b.perform(pointer_source([{'type': 'pointerUp', 'button': 0}]))
    b.release()
    assert ed(b, '[r.x, r.y]') == [-194, -197]

    # Inside the canvas the pencil paints, even over the room; painting never redraws the room
    # around the canvas.
    b.frames(2)
    under = b.js('window.__under = window.__editor.view.underState; return !!window.__under')
    assert under
    cx, cy = client_xy(b, 5, 5)
    b.drag([(cx, cy), (cx + 3 * scale, cy), (cx + 6 * scale, cy)])
    b.frames(2)
    assert ed(b, '[r.x, r.y, e.history.canUndo]') == [-194, -197, True]
    assert b.js('return window.__editor.view.underState === window.__under')
    b.key('Control+z')
    b.wait_for('!window.__editor.history.canUndo')

    # Space + drag outside pans the view instead.
    b.key_down('space')
    b.drag([(gx, gy), (gx + 20, gy + 10), (gx + 40, gy + 20)])
    b.key_up('space')
    assert ed(b, '[r.x, r.y]') == [-194, -197]
    assert ed(b, '[e.view.ox, e.view.oy]') != view_before[1:]

    # Fit to reference off: Fit shows the canvas only; on again: the whole room.
    b.click_on('.ref-fit')
    b.wait_for('window.__editor.reference.fit === false')
    assert ed(b, 'e.view.zoom') == char_zoom and fits_whole(b, 70, 70)
    assert 'only the canvas' in b.js('return document.querySelector(".sb-msg-text").textContent')
    shot(b, artifacts, 'character-fit-canvas-room-dimmed')
    b.click_on('.ref-fit')
    b.wait_for('window.__editor.reference.fit === true')
    assert ed(b, 'e.view.zoom') == zoom and fits_whole(b, 480, 270, -194, -197)
    # Zooming in with the buttons from there keeps the character in view.
    b.js('window.__editor.view.zoomIn(); window.__editor.view.zoomIn()')
    assert ed(b, 'e.view.zoom') == zoom + 2 and fits_on_screen(b, 70, 70)
    # Zoomed in, Ctrl+0 fits the room and the character again.
    b.js('window.__editor.view.setZoom(8)')
    assert fits_on_screen(b, 70, 70)
    b.key('Control+0')
    b.wait_for('window.__editor.view.fitted')
    assert ed(b, 'e.view.zoom') == zoom and fits_whole(b, 480, 270, -194, -197)

    # Saving writes the character alone.
    b.key('Control+s')
    b.wait_for('!!document.querySelector(".save-status") && /^Saved/.test(document.querySelector(".save-status").textContent)',
               timeout=30, message='saved')
    saved = tqsprite.load(os.path.join(project, 'sprites', 'main-character.tqsprite'))
    assert (saved.width, saved.height, len(saved.layers)) == (70, 70, 1)
    with open(os.path.join(project, 'sprites', 'main-character.tqsprite'), encoding='utf-8') as f:
        assert 'screen1' not in f.read()

    # Reopening brings it back where it was, fitted around the canvas again.
    want = {'path': ROOM, 'anim': 'still:0', 'x': -194, 'y': -197, 'mode': 'behind', 'opacity': 100, 'fit': True}
    assert stored(b) == {'sprites/main-character.tqsprite': want}
    ready(b, 'index.html?file=sprites/main-character.tqsprite')
    b.wait_for('window.__editor.reference?.path === arguments[0]', ROOM, timeout=20)
    b.frames(2)
    assert ed(b, '[r.x, r.y, r.fit, e.view.zoom]') == [-194, -197, True, zoom]
    assert fits_whole(b, 480, 270, -194, -197)
    assert near(under_rgba(b, -100, -50)[:3], ref_rgba(b, 94, 147)[:3], 4)

    # Hiding it fits the canvas again and nothing is drawn outside.
    b.click_on('.ref-close')
    assert ed(b, '[r, e.view.zoom]') == [None, char_zoom]
    b.frames(2)
    assert view_rgba(b, -10, 10)[3] == 0 and under_rgba(b, -10, 10)[3] == 0
    no_errors(b)
