"""Tool scenarios: shapes, fill, gradient, shade, eyedropper, selections, move, clipboard and transforms.

Every gesture is a real pointer or key event sent through the harness; results are read back from
the editor state (window.__editor). Run with
    python3 tests/run_browser_tests.py --e2e -k tools --artifacts DIR
With --artifacts, screenshots of tools in use are saved there too (tools-*.png).
"""
import json
import os
import time

PAGE_MODULE = (
    "window.__modDone = false;"
    "const s = document.createElement('script'); s.type = 'module';"
    "s.textContent = arguments[0] + '\\nwindow.__modDone = true;';"
    "document.body.append(s);"
)

# Module code that replaces the document. Placeholders: W, H, FRAMES, LAYERS, SETUP.
# In SETUP: doc, ed, C(i) = palette color i, draw(layer, frame, (x, y) => color | null).
NEW_DOC = """
import * as D from './js/doc.js';
import { editor as ed } from './js/editor.js';
const W = %(w)d, H = %(h)d;
const doc = D.createDoc(W, H, { frames: %(frames)d, layers: %(layers)d });
const C = (i) => ed.palette.colors[i];
const draw = (layer, frame, fn) => {
  const l = doc.layers[layer];
  const d = l.cels[frame] ?? D.newDrawing(doc, l);
  l.cels[frame] = d;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const c = fn(x, y); if (c != null) d.pixels[y * W + x] = c; }
  return d;
};
%(setup)s
ed.setDoc(doc);
ed.setLayer(%(layer)d);
"""


def pointer(actions):
    return {'type': 'pointer', 'id': 'mouse', 'parameters': {'pointerType': 'mouse'}, 'actions': actions}


class Canvas:
    """A fresh document in the editor plus helpers to aim at art pixels and read them back."""

    def __init__(self, b, artifacts=None, w=32, h=24, frames=1, layers=1, layer=None, setup=''):
        self.b = b
        self.artifacts = artifacts
        self.w = w
        self.h = h
        b.goto('index.html')
        b.wait_for('!!(window.__editor && window.__editor.doc && window.__editor.palette && window.__editor.view.comp)', timeout=15)
        self.module(NEW_DOC % dict(w=w, h=h, frames=frames, layers=layers, setup=setup,
                                   layer=layers - 1 if layer is None else layer))
        b.wait_for('__editor.doc.width === %d && __editor.view.zoom > 1' % w)
        b.frames(3)
        self.remap()

    def module(self, code):
        self.b.js(PAGE_MODULE, code)
        self.b.wait_for('window.__modDone === true', timeout=5)

    def remap(self):
        self.ox, self.oy, self.z = self.b.js(
            'const p = __editor.view.toClient(0, 0); return [p.x, p.y, __editor.view.scale / __editor.view.dpr]')

    def pt(self, x, y):
        return (int(self.ox + (x + 0.5) * self.z), int(self.oy + (y + 0.5) * self.z))

    def js(self, script, *args):
        return self.b.js(script, *args)

    def color(self, i):
        return self.js('return __editor.palette.colors[arguments[0]]', i)

    def px(self, x, y, layer=None, frame=None):
        return self.js("""
            const ed = __editor; const l = ed.doc.layers[arguments[2] ?? ed.layer];
            const d = l.cels[arguments[3] ?? ed.frame];
            return d ? d.pixels[arguments[1] * ed.doc.width + arguments[0]] : 0;""", x, y, layer, frame)

    def row(self, y, x0, x1, layer=None):
        return [self.px(x, y, layer) for x in range(x0, x1 + 1)]

    def opaque(self, layer=None, frame=None):
        return self.js("""
            const ed = __editor; const d = ed.doc.layers[arguments[0] ?? ed.layer].cels[arguments[1] ?? ed.frame];
            return d ? d.pixels.reduce((n, p) => n + (p ? 1 : 0), 0) : 0;""", layer, frame)

    def tool(self):
        return self.js('return __editor.tool')

    def sel(self):
        return self.js("""
            const s = __editor.selection; if (!s) return null;
            const f = s.floating;
            return {bounds: s.bounds, floating: f && {x: f.x, y: f.y, w: f.w, h: f.h, pasted: f.pasted}};""")

    def labels(self):
        return self.js('return __editor.history.undoStack.map((e) => e.label)')

    def status(self):
        return self.js("return document.querySelector('.sb-msg').textContent")

    def set_color(self, which, i):
        self.js('__editor.setColor(arguments[0], arguments[1] < 0 ? 0 : __editor.palette.colors[arguments[1]])', which, i)

    def click(self, x, y, button=0, modifiers=None):
        self.b.click(*self.pt(x, y), button=button, modifiers=modifiers)

    def drag(self, pts, button=0, modifiers=None):
        self.b.drag([self.pt(x, y) for x, y in pts], button=button, modifiers=modifiers)

    def press(self, x, y, button=0):
        px, py = self.pt(x, y)
        self.b.perform(pointer([{'type': 'pointerMove', 'x': px, 'y': py}, {'type': 'pointerDown', 'button': button}]))

    def move_to(self, x, y):
        px, py = self.pt(x, y)
        self.b.perform(pointer([{'type': 'pointerMove', 'x': px, 'y': py, 'duration': 16}]))

    def release(self, button=0):
        self.b.perform(pointer([{'type': 'pointerUp', 'button': button}]))

    def click_option(self, text):
        r = self.js("""
            const el = [...document.querySelectorAll('#tool-options .chip, #tool-options button')]
              .find((e) => (e.textContent.trim() === arguments[0] || e.getAttribute('aria-label') === arguments[0]) && !e.hidden);
            if (!el) return null; const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2];""", text)
        assert r, 'no option %r in the tool options bar' % text
        self.b.click(int(r[0]), int(r[1]))

    def shot(self, name):
        if not self.artifacts:
            return
        self.b.frames(3)
        self.b.screenshot(os.path.join(self.artifacts, 'tools-%s.png' % name))

    def no_errors(self):
        errors = self.b.errors()
        assert not errors, 'console errors:\n' + '\n'.join(errors)


# -- shapes and fill ---------------------------------------------------------------------------

def test_line_rect_ellipse_and_fill(browser, artifacts=None):
    c = Canvas(browser, artifacts, 40, 30)
    b = browser
    c.set_color('primary', 12)
    C12 = c.color(12)

    b.key('l')
    assert c.tool() == 'line'
    c.press(2, 2)
    c.move_to(8, 2)
    c.move_to(12, 2)
    assert c.js('return !!__editor.view.previewRect'), 'the line previews while dragging'
    assert c.opaque() == 0, 'nothing is painted before release'
    c.shot('line-preview')
    c.release()
    assert c.row(2, 2, 12) == [C12] * 11
    assert c.labels() == ['Line'] or c.labels()[-1] == 'Line'
    assert not c.js('return !!__editor.view.previewRect'), 'preview cleared'

    # Shift snaps a shallow line to horizontal.
    c.drag([(2, 5), (8, 6), (12, 7)], modifiers='Shift')
    assert c.px(12, 5) == C12 and c.px(12, 7) == 0 and c.px(7, 6) == 0

    # Rectangle outline, then filled through the options bar.
    b.key('u')
    assert c.tool() == 'rect'
    c.drag([(14, 2), (17, 5), (20, 8)])
    assert all(c.px(x, y) == C12 for x, y in [(14, 2), (20, 2), (14, 8), (20, 8), (17, 2), (14, 5)])
    assert c.px(17, 5) == 0, 'outline only'
    c.click_option('Filled')
    assert c.js('return __editor.toolOpts.filled') is True
    c.drag([(22, 2), (24, 4), (26, 6)])
    assert c.px(24, 4) == C12
    c.click_option('Filled')

    # Alt pressed after the drag started: from the centre (and not the eyedropper).
    c.press(31, 12)
    c.move_to(32, 13)
    b.key_down('Alt')
    c.move_to(33, 14)
    c.shot('rect-preview-from-centre')
    c.release()
    b.key_up('Alt')
    assert c.tool() == 'rect'
    assert c.px(29, 10) == C12 and c.px(33, 14) == C12 and c.px(31, 12) == 0

    # Ellipse with Shift = circle.
    b.key('Shift+U')
    assert c.tool() == 'ellipse'
    c.drag([(2, 12), (6, 15), (12, 20)], modifiers='Shift')
    assert c.px(2, 17) == C12 and c.px(12, 17) == C12 and c.px(7, 12) == C12 and c.px(7, 22) == C12
    assert c.px(7, 17) == 0, 'outline only'

    # Fill inside the rectangle outline; the outline bounds it.
    b.key('g')
    c.set_color('primary', 30)
    C30 = c.color(30)
    c.click(17, 5)
    assert c.px(17, 5) == C30 and c.px(15, 3) == C30 and c.px(19, 7) == C30
    assert c.px(14, 5) == C12 and c.px(13, 5) == 0, 'stops at the outline'
    c.shot('fill')
    b.key('Control+z')
    assert c.px(17, 5) == 0, 'undo removes the fill'
    # Right button fills with the secondary color; Contiguous off replaces a color everywhere.
    c.set_color('secondary', 31)
    c.click_option('Contiguous')
    c.click(2, 2, button=2)
    C31 = c.color(31)
    assert c.px(2, 2) == C31 and c.px(20, 8) == C31 and c.px(7, 12) == C31, 'every C12 pixel'
    assert c.px(0, 0) == 0
    c.no_errors()


def test_gradient_inside_a_selection(browser, artifacts=None):
    c = Canvas(browser, artifacts, 24, 16, setup='draw(0, 0, (x, y) => C(x % 4 < 2 ? 60 : 61));')  # stripes
    b = browser
    pixels = 'return Array.from(__editor.currentDrawing().pixels)'
    before = c.js(pixels)
    b.key('m')
    c.drag([(4, 2), (19, 9)])
    b.key('Shift+G')
    assert c.tool() == 'gradient' and c.js('return __editor.toolOpts.gradDither') == 'bayer4'
    c.set_color('primary', 12)
    c.set_color('secondary', 14)
    A, B = c.color(12), c.color(14)
    n = len(c.labels())

    # Esc mid-drag: nothing painted, nothing to undo.
    c.press(4, 5)
    c.move_to(12, 5)
    assert c.js('return !!__editor.view.previewRect'), 'the gradient previews while dragging'
    b.key('Escape')
    c.release()
    assert c.js(pixels) == before and len(c.labels()) == n

    c.press(4, 5)
    c.move_to(10, 5)
    c.move_to(19, 5)
    assert c.js(pixels) == before, 'nothing is painted before release'
    c.shot('gradient-preview')
    c.release()
    after = c.js(pixels)
    inside = [(x, y) for y in range(2, 10) for x in range(4, 20)]
    assert all(after[y * 24 + x] in (A, B) for x, y in inside), 'only the two colors in the selection'
    assert [after[y * 24 + 4] for y in range(2, 10)] == [A] * 8 and [after[y * 24 + 19] for y in range(2, 10)] == [B] * 8
    assert {after[y * 24 + 11] for y in range(2, 10)} == {A, B}, 'dithered in between'
    assert all(after[i] == before[i] for i in range(24 * 16) if (i % 24, i // 24) not in inside), 'nothing outside'
    assert c.labels()[n:] == ['Gradient'], c.labels()
    b.key('Control+z')
    assert c.js(pixels) == before
    c.no_errors()


# -- selection, move, undo ---------------------------------------------------------------------

BLOCK = 'draw(0, 0, (x, y) => (x >= 3 && x < 7 && y >= 3 && y < 6 ? C(10 + x - 3) : null));'


def test_select_move_nudge_undo_redo(browser, artifacts=None):
    c = Canvas(browser, artifacts, 32, 24, frames=2, setup=BLOCK)
    b = browser
    orig = c.row(3, 3, 6)
    b.key('m')
    c.drag([(3, 3), (5, 4), (6, 5)])
    assert c.sel() == {'bounds': {'x': 3, 'y': 3, 'w': 4, 'h': 3}, 'floating': None}
    c.shot('marching-ants')

    b.key('v')
    assert c.tool() == 'move'
    c.drag([(4, 4), (7, 6), (10, 9)])
    s = c.sel()
    assert s['floating'] == {'x': 9, 'y': 8, 'w': 4, 'h': 3, 'pasted': False}, s
    assert c.px(3, 3) == 0, 'lifted pixels leave the drawing'
    c.shot('floating-move')
    b.key('Enter')
    assert c.sel()['floating'] is None and c.sel()['bounds'] == {'x': 9, 'y': 8, 'w': 4, 'h': 3}
    assert c.row(8, 9, 12) == orig
    assert c.labels() == ['Select', 'Move'], c.labels()

    b.key('Control+z')
    assert c.row(3, 3, 6) == orig and c.px(9, 8) == 0
    assert c.sel()['bounds'] == {'x': 3, 'y': 3, 'w': 4, 'h': 3}
    b.key('Control+Shift+z')
    assert c.row(8, 9, 12) == orig and c.px(3, 3) == 0

    # Arrows nudge the selection (not the frame); Esc puts the pixels back.
    b.key('ArrowRight', 'ArrowRight', 'Shift+ArrowDown')
    assert c.js('return __editor.frame') == 0
    assert c.sel()['floating'] == {'x': 11, 'y': 18, 'w': 4, 'h': 3, 'pasted': False}
    b.key('Escape')
    assert c.sel()['floating'] is None and c.row(8, 9, 12) == orig and c.px(11, 18) == 0
    # Esc again deselects; then arrows step frames again.
    b.key('Escape')
    assert c.sel() is None
    b.key('ArrowRight')
    assert c.js('return __editor.frame') == 1
    b.key('ArrowLeft')

    # Nothing selected: Move drags the whole drawing and drops it on release (one undo step).
    n = len(c.labels())
    c.drag([(10, 9), (11, 9), (12, 10)])
    assert c.sel() is None
    assert c.row(9, 11, 14) == orig and c.px(9, 8) == 0
    assert len(c.labels()) == n + 1
    b.key('Control+z')
    assert c.row(8, 9, 12) == orig

    # Shift keeps the drag on one axis.
    b.key('m')
    c.drag([(9, 8), (12, 10)])
    b.key('v')
    c.drag([(10, 9), (13, 9), (15, 11)], modifiers='Shift')
    assert c.sel()['floating']['x'] == 14 and c.sel()['floating']['y'] == 8
    # Choosing a paint tool drops floating pixels; so does saving.
    b.key('b')
    assert c.sel()['floating'] is None and c.row(8, 14, 17) == orig
    b.key('v', 'ArrowDown')
    assert c.sel()['floating'] is not None
    c.js("__editor.emit('before-save')")
    assert c.sel()['floating'] is None and c.row(9, 14, 17) == orig
    c.no_errors()


# -- clipboard ---------------------------------------------------------------------------------

def test_copy_cut_delete_and_paste(browser, artifacts=None):
    c = Canvas(browser, artifacts, 32, 24, frames=2, layers=2, layer=0, setup=BLOCK)
    b = browser
    floating = '__editor.selection && __editor.selection.floating'
    orig = c.row(3, 3, 6, layer=0)
    b.key('m')
    c.drag([(3, 3), (6, 5)])
    b.key('Control+c')
    assert 'Copied 4×3' in c.status()

    c.js('__editor.setLayer(1)')
    b.key('Control+v')
    b.wait_for(floating)
    assert c.sel()['floating'] == {'x': 3, 'y': 3, 'w': 4, 'h': 3, 'pasted': True}
    c.shot('floating-paste')
    b.key('Enter')
    assert c.row(3, 3, 6, layer=1) == orig and c.row(5, 3, 6, layer=1) == c.row(5, 3, 6, layer=0)

    # Esc cancels a fresh paste completely (also the drawing it created in an empty cel).
    c.js('__editor.setFrame(1)')
    b.key('Control+v')
    b.wait_for(floating)
    assert c.js('return !!__editor.doc.layers[1].cels[1]')
    b.key('Escape')
    assert c.sel() is None or c.sel()['floating'] is None
    assert c.js('return __editor.doc.layers[1].cels[1]') is None

    # Cut, then Delete (the selection stays); Delete or Backspace on floating pixels discards them.
    c.js('__editor.setFrame(0); __editor.setLayer(0)')
    c.drag([(3, 3), (4, 4)])
    b.key('Control+x')
    assert c.px(3, 3) == 0 and c.px(4, 4) == 0 and c.px(5, 3) == orig[2]
    assert 'Cut 2×2' in c.status()
    b.key('Control+v')
    b.wait_for(floating)
    b.key('Enter')
    assert c.row(3, 3, 6) == orig
    c.drag([(5, 3), (6, 4)])
    b.key('Delete')
    assert c.px(5, 3) == 0 and c.px(6, 4) == 0 and c.px(4, 3) == orig[1]
    assert c.sel()['bounds'] == {'x': 5, 'y': 3, 'w': 2, 'h': 2}, 'the selection stays'
    b.key('Control+z')
    assert c.row(3, 3, 6) == orig
    b.key('Control+v')
    b.wait_for(floating)
    b.key('Backspace')
    assert c.sel()['floating'] is None
    assert c.row(3, 3, 6) == orig

    # Firefox on Linux fires 'paste' on a middle click: panning must not paste the clipboard.
    b.key('Escape')
    labels = c.labels()
    c.click(20, 20, button=1)
    b.frames(2)
    assert c.sel() is None and c.labels() == labels, (c.sel(), c.labels())

    # Another tab (same origin) pastes from localStorage: a reload stands in for it.
    b.wait_for("!!localStorage.getItem('tq-sprite-clipboard')")
    b.reload()
    b.wait_for('!!(window.__editor && window.__editor.doc && window.__editor.palette && window.__editor.view.comp)', timeout=15)
    b.frames(2)
    c.remap()
    b.key('Control+v')
    b.wait_for(floating)
    assert c.sel()['floating']['x'] == 3 and c.sel()['floating']['w'] == 2
    b.key('Enter')
    assert c.row(3, 3, 4) == orig[:2]
    c.no_errors()


# Firefox drops the data of a script-made ClipboardEvent, so these hand a real DataTransfer to
# clipboard.pasteFrom(), which is what the 'paste' listener calls (Ctrl+V's event is covered above).
PASTE_IMAGE = """
import { pasteFrom } from './js/clipboard.js';
const [w, h, fill, own] = %s;
const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
const g = cv.getContext('2d');
if (own) {
  const ed = window.__editor, d = ed.currentDrawing(), W = ed.doc.width;
  const img = g.createImageData(w, h); const px = new Uint32Array(img.data.buffer);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = d.pixels[(own[1] + y) * W + own[0] + x];
  g.putImageData(img, 0, 0);
} else {
  g.fillStyle = fill; g.fillRect(0, 0, w, h);
  g.clearRect(0, 0, 2, 1);
  g.fillStyle = 'rgba(0, 0, 255, 0.2)'; g.fillRect(1, 0, 1, 1);
}
const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
const dt = new DataTransfer();
dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
window.__pasted = await pasteFrom(dt);
"""


def paste_image(c, w, h, fill='', own=None):
    c.module(PASTE_IMAGE % json.dumps([w, h, fill, own]))
    return c.js('return window.__pasted')


def test_paste_images_from_other_apps_and_our_own_png(browser, artifacts=None):
    c = Canvas(browser, artifacts, 32, 24, setup=BLOCK)
    b = browser
    # Our PNG coming back from the system clipboard is recognised and keeps its position.
    b.key('m')
    c.drag([(3, 3), (6, 5)])
    b.key('Control+c')
    b.key('Control+d')
    assert paste_image(c, 4, 3, own=[3, 3]) == 'own'
    f = c.sel()['floating']
    assert (f['x'], f['y'], f['w'], f['h']) == (3, 3, 4, 3), f
    b.key('Escape')

    # A 6x4 image from another app: off-palette red, one empty and one faint pixel.
    assert paste_image(c, 6, 4, 'rgb(250, 12, 9)') == 'image'
    f = c.sel()['floating']
    assert (f['w'], f['h']) == (6, 4)
    assert 0 <= f['x'] <= 26 and 0 <= f['y'] <= 20
    info = c.js("""
        const f = __editor.selection.floating, pal = __editor.palette;
        return [f.pixels[0], f.pixels[1] >>> 24, pal.indexOf(f.pixels[1]), pal.indexOf(f.pixels[2])];""")
    assert info[0] == 0 and 0 < info[1] < 255 and info[2] >= 0 and info[3] >= 0, 'faint pixels stay faint, colors snap to the palette'
    assert 'snapped to the palette' in c.status()
    c.shot('pasted-image')
    b.key('Enter')

    # Larger than the canvas: pasted anyway at the top-left, clipped when dropped.
    assert paste_image(c, 40, 30, 'rgb(20, 120, 40)') == 'image'
    assert c.sel()['floating']['x'] == 0 and c.sel()['floating']['y'] == 0
    assert c.sel()['floating']['w'] == 40
    assert 'larger than the canvas' in c.status()
    b.key('Enter')
    assert c.opaque() == 32 * 24 - 1, 'all but the empty pixel; the faint one counts'
    c.no_errors()


# -- transforms --------------------------------------------------------------------------------

def test_flip_and_rotate(browser, artifacts=None):
    setup = 'draw(0, 0, (x, y) => (x === 1 && y === 1 ? C(20) : x === 2 && y === 1 ? C(21) : x === 1 && y === 2 ? C(22) : null));'
    c = Canvas(browser, artifacts, 12, 12, setup=setup)
    b = browser
    A, B, D = c.color(20), c.color(21), c.color(22)
    n = len(c.labels())
    b.key('Shift+H')
    assert c.px(10, 1) == A and c.px(9, 1) == B and c.px(1, 1) == 0, 'mirrored across the canvas centre'
    assert len(c.labels()) == n + 1 and c.sel() is None
    b.key('Shift+V')
    assert c.px(10, 10) == A and c.px(10, 9) == D
    b.key('Control+z', 'Control+z')
    assert c.px(1, 1) == A and c.px(2, 1) == B

    c.js('window.__marker = 42')
    b.key('Control+r')
    time.sleep(0.3)
    assert c.js('return window.__marker') == 42, 'Ctrl+R must not reload the page'
    # Clockwise around the centre of a square canvas: (x, y) -> (11 - y, x).
    assert c.px(10, 1) == A and c.px(10, 2) == B and c.px(9, 1) == D
    b.key('Control+z')

    # With a selection: the options bar's flip turns the selected pixels, floating until Drop.
    b.key('m')
    c.drag([(0, 0), (3, 3)])
    c.click_option('Flip horizontal (selection or drawing)')
    assert c.sel()['floating'] == {'x': 0, 'y': 0, 'w': 4, 'h': 4, 'pasted': False}
    c.shot('floating-flip')
    c.click_option('Drop')
    assert c.sel()['floating'] is None
    assert c.px(2, 1) == A and c.px(1, 1) == B and c.px(2, 2) == D
    c.no_errors()


def test_rotating_the_sprite_turns_a_select_all_with_it(browser, artifacts=None):
    c = Canvas(browser, artifacts, 6, 2, setup='draw(0, 0, () => C(20));')
    b = browser
    b.key('Control+a')
    assert c.sel()['bounds'] == {'x': 0, 'y': 0, 'w': 6, 'h': 2}
    c.js('return window.eval(arguments[0])', 'import("./js/shortcuts.js").then((m) => m.run("sprite.rotate-cw", {}))')
    assert c.js('return [__editor.doc.width, __editor.doc.height]') == [2, 6]
    assert c.sel()['bounds'] == {'x': 0, 'y': 0, 'w': 2, 'h': 6}, 'the selection is the turned canvas'
    b.key('Control+z')
    assert c.js('return [__editor.doc.width, __editor.doc.height]') == [6, 2]
    assert c.sel()['bounds'] == {'x': 0, 'y': 0, 'w': 6, 'h': 2}
    c.no_errors()


# -- shade, eyedropper, snapped lines, wand, lasso, painting in a selection ------------------------

def test_shade_steps_once_per_stroke(browser, artifacts=None):
    setup = 'draw(0, 0, (x, y) => (y !== 3 ? null : x >= 2 && x <= 8 ? C(12) : x === 9 ? C(252) : x === 10 ? C(10) : null));'
    c = Canvas(browser, artifacts, 16, 8, setup=setup)
    b = browser
    b.key('d')
    assert c.tool() == 'shade'
    c.drag([(1, 3), (11, 3), (1, 3), (11, 3)])
    assert c.row(3, 2, 8) == [c.color(11)] * 7, 'one step lighter, however often the stroke passes'
    assert c.px(9, 3) == c.color(252), 'colors outside a ramp stay'
    assert c.px(10, 3) == c.color(10), 'the brightest step stays'
    assert c.px(1, 3) == 0, 'transparent stays'
    c.drag([(1, 3), (11, 3)], button=2)
    assert c.row(3, 2, 8) == [c.color(12)] * 7, 'right button darkens'
    assert c.px(10, 3) == c.color(11)
    c.no_errors()


def test_eyedropper_alt_pick_and_shift_alt_snapped_lines(browser, artifacts=None):
    setup = ('draw(0, 0, (x, y) => (x === 5 && y === 5 ? C(50) : null));'
             'draw(1, 0, (x, y) => (x === 3 && y === 3 ? C(40) : null));')
    c = Canvas(browser, artifacts, 32, 24, layers=2, setup=setup)
    b = browser
    W = c.w
    C40 = c.color(40)
    b.key('i')
    assert c.tool() == 'eyedropper'
    assert c.js('return __editor.view.canvas.style.cursor').startswith('url('), 'a pipette cursor'
    c.click(3, 3)
    assert c.js('return __editor.primary') == C40
    assert c.js('return __editor.palette.nameOf(arguments[0])', C40) in c.status()
    c.click(10, 10, button=2)
    assert c.js('return __editor.secondary') == 0, 'transparent picks transparent'
    c.click(5, 5)
    assert c.js('return __editor.primary') == c.color(50), 'picks from all visible layers'
    c.click_option('Current layer only')
    c.click(5, 5)
    assert c.js('return __editor.primary') == 0, 'the current layer is empty there'
    c.click_option('Current layer only')

    # Alt with a paint tool picks without switching tools or painting.
    b.key('b')
    c.set_color('primary', 1)
    n = len(c.labels())
    c.click(3, 3, modifiers='Alt')
    assert c.tool() == 'pencil' and c.js('return __editor.primary') == C40
    assert len(c.labels()) == n and c.opaque() == 1

    # Shift+Alt previews a line snapped to 15° steps, with its angle; the cursor stays the pencil's.
    c.set_color('primary', 1)
    C1 = c.color(1)
    c.click(2, 10)
    b.key_down('Shift')
    b.key_down('Alt')
    c.move_to(12, 5)
    b.frames(2)
    assert not c.js('return __editor.view.canvas.style.cursor').startswith('url('), 'not the eyedropper'
    assert c.js('return __editor.view.preview[arguments[0]]', 4 * W + 12) == C1, 'previews the end at 30°'
    assert c.js('return __editor.view.preview[arguments[0]]', 5 * W + 12) == 0
    assert 'Line at 30°' in c.status()
    b.key_up('Alt')
    b.key_up('Shift')

    # 26.6° from the last point snaps to 30°: the line ends at (12, 4), not under the pointer.
    n = len(c.labels())
    c.click(12, 5, modifiers='Shift+Alt')
    assert c.tool() == 'pencil' and c.js('return __editor.primary') == C1, 'painted, not picked'
    assert c.px(12, 4) == C1 and c.px(12, 5) == 0
    assert c.opaque() == 1 + 11 and len(c.labels()) == n + 1
    # The snapped end is the next line's start: almost level snaps to 0°.
    c.click(22, 5, modifiers='Shift+Alt')
    assert c.row(4, 12, 22) == [C1] * 11 and c.px(22, 5) == 0
    # Moving during a snapped click does not join the line to the pointer.
    c.drag([(23, 14), (25, 16)], modifiers='Shift+Alt')
    assert c.px(22, 14) == C1 and c.px(23, 14) == 0 and c.px(25, 16) == 0
    assert c.opaque() == 1 + 31

    # The Eraser snaps too.
    b.key('e')
    c.click(12, 4)
    c.click(20, 5, modifiers='Shift+Alt')
    assert c.row(4, 12, 20) == [0] * 9 and c.row(4, 21, 22) == [C1] * 2
    c.no_errors()


def test_wand_lasso_and_painting_inside_a_selection(browser, artifacts=None):
    setup = 'draw(0, 0, (x, y) => (x === 13 && y === 1 ? C(20) : x < 8 ? C(20) : C(60)));'
    c = Canvas(browser, artifacts, 16, 10, setup=setup)
    b = browser
    count = 'const m = __editor.selection && __editor.selection.mask; return m ? m.reduce((a, v) => a + v, 0) : 0'
    b.key('w')
    assert c.tool() == 'wand'
    c.click(2, 2)
    assert c.sel()['bounds'] == {'x': 0, 'y': 0, 'w': 8, 'h': 10} and c.js(count) == 80
    c.click(10, 5, modifiers='Shift')
    assert c.js(count) == 159, 'Shift adds (the right half minus its odd pixel)'
    c.shot('wand-add')
    c.click(2, 2, modifiers='Alt')
    assert c.js(count) == 79 and c.sel()['bounds']['x'] == 8, 'Alt subtracts'
    c.click(2, 2, modifiers='Control')
    assert c.js(count) == 81, 'Ctrl+click: that color everywhere'

    # Rectangles: Ctrl+I inverts, Shift+Alt intersects, Ctrl+D deselects, Ctrl+A selects all.
    b.key('m')
    assert c.tool() == 'select' and c.js('return __editor.toolOpts.selShape') == 'rect'
    c.drag([(0, 0), (4, 1)])
    b.key('Control+i')
    assert c.js(count) == 160 - 10
    c.drag([(2, 0), (9, 3)], modifiers='Shift+Alt')
    assert c.js(count) == 8 * 4 - 3 * 2, 'the rectangle minus the inverted-away corner'
    b.key('Control+d')
    assert c.sel() is None
    b.key('Control+a')
    assert c.js(count) == 160
    assert c.labels()[-3:] == ['Select', 'Deselect', 'Select all'], c.labels()

    # Freehand is a shape of the Select tool: Q picks it (the options bar's Shape too); a click deselects.
    b.key('q')
    assert c.tool() == 'select' and c.js('return __editor.toolOpts.selShape') == 'freehand'
    c.drag([(2, 2), (8, 2), (12, 2), (12, 8), (8, 8), (2, 8), (2, 5)])
    assert c.sel()['bounds'] == {'x': 2, 'y': 2, 'w': 11, 'h': 7}
    assert c.js('return __editor.selection.mask[5 * 16 + 6]') == 1
    c.shot('lasso')
    c.click(15, 9)
    assert c.sel() is None, 'a click deselects'
    c.click_option('Rectangle')
    assert c.js('return __editor.toolOpts.selShape') == 'rect'

    # Painting stays inside the selection: pencil, fill and rectangle.
    b.key('w')
    c.click(2, 2)
    right = 'return Array.from(__editor.currentDrawing().pixels).filter((p, i) => i % 16 >= 8)'
    outside = c.js(right)
    b.key('b')
    c.set_color('primary', 33)
    c.drag([(0, 5), (8, 5), (15, 5)])
    assert c.row(5, 0, 7) == [c.color(33)] * 8
    b.key('g')
    c.set_color('primary', 34)
    c.click(2, 2)
    assert c.px(2, 2) == c.color(34) and c.px(2, 7) == c.color(20), 'the fill stops at the line'
    b.key('u')
    c.set_color('primary', 35)
    c.drag([(5, 7), (11, 9)])
    assert c.px(5, 7) == c.color(35)
    assert c.js(right) == outside, 'nothing outside the selection changed'
    c.no_errors()
