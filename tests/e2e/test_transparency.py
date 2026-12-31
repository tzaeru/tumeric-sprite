"""Half-transparent pixels with real pointer and key events: the opacity beside the colors, picking,
the Transparency tool and dialog, and the transparency view's red corners. (How they mix, merge and
are kept in files is unit tested: web/js/tests/test-transparency.js and the Python tests.)

    python3 tests/run_browser_tests.py --e2e -k test_transparency [--artifacts DIR]
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_tools import Canvas  # noqa: E402

# The canvas's own colors at an art pixel: its top left corner and its middle.
SEEN = """
const v = __editor.view; const p = v.toClient(arguments[0], arguments[1]); const r = v.canvas.getBoundingClientRect();
const [x, y] = [Math.round((p.x - r.left) * v.dpr), Math.round((p.y - r.top) * v.dpr)];
const s = v.scale; const gap = Math.max(1, Math.round(s / 16));
const at = (dx, dy) => [...v.canvas.getContext('2d').getImageData(x + dx, y + dy, 1, 1).data].slice(0, 3);
return [at(gap, gap), at(Math.round(s / 2), Math.round(s / 2))];"""


def alpha(p):
    return p >> 24 & 255


def test_paint_pick_and_change_opacity(browser, artifacts=None):
    c = Canvas(browser, artifacts, 24, 16)
    b = browser
    c.set_color('primary', 12)
    solid = c.color(12)
    c.drag([(2, 2), (8, 2)])
    # The slider beside the colors, by keyboard: two steps down from 100%.
    b.js('document.querySelector("#palette-panel .op-slider input").focus()')
    b.key('Home')
    assert c.js('return __editor.paintAlpha') == 13, '5%'
    b.js('__editor.setPaintAlpha(102)')
    assert b.js('return document.querySelector("#palette-panel .op-value").textContent') == '40%'
    b.js('document.activeElement.blur()')
    b.key('b')
    c.drag([(5, 2), (11, 2)])
    faint = c.px(11, 2)
    assert alpha(faint) == 102 and faint & 0xffffff == solid & 0xffffff
    assert c.px(5, 2) == faint, 'it replaces what was there, and passing twice does not add up'
    assert c.px(3, 2) == solid

    # The eyedropper takes the opacity along; the colors themselves stay solid.
    c.set_color('primary', 40)
    b.js('__editor.setPaintAlpha(255)')
    c.click(11, 2, modifiers='Alt')
    assert c.js('return [__editor.primary, __editor.paintAlpha]') == [solid, 102]
    c.click(3, 2, modifiers='Alt')
    assert c.js('return __editor.paintAlpha') == 255

    # The tool: left sets the opacity, right makes solid, empty pixels stay empty.
    b.js('__editor.setPaintAlpha(51)')
    b.key('a')
    c.drag([(2, 2), (4, 2), (4, 4)])
    assert [alpha(c.px(x, 2)) for x in (2, 3, 4)] == [51] * 3 and c.px(4, 4) == 0
    c.drag([(10, 2), (11, 2)], button=2)
    assert c.row(2, 10, 11) == [solid] * 2
    assert c.labels()[-2:] == ['Transparency'] * 2

    # Edit › Transparency… on the whole drawing: solid or empty.
    b.js('[...document.querySelectorAll("#topbar button")].find((x) => x.textContent.trim() === "Edit").click()')
    b.click_on('#popup-root [data-action="edit.opacity"]')
    b.wait_for('!!document.querySelector(".dlg-opacity")')
    b.click_on('.dlg-opacity .card[data-value="cut"]')
    b.click_on('.dlg-opacity button.primary')
    assert c.row(2, 2, 11) == [0] * 8 + [solid] * 2
    b.key('Control+z')
    assert alpha(c.px(2, 2)) == 51
    c.no_errors()


def test_transparency_view(browser, artifacts=None):
    """Red corners: none on a solid pixel, half strength on a nearly solid one, full on an empty one;
    also where a half-transparent pixel lies over a solid one."""
    c = Canvas(browser, artifacts, 12, 8, layers=2, setup="""
      draw(0, 0, (x, y) => (y < 3 ? C(251) : null));
      const faint = (i, a) => ((C(i) & 0xffffff) | (a << 24)) >>> 0;
      draw(1, 0, (x, y) => (y === 1 && x === 4 ? faint(251, 254) : y === 1 && x === 6 ? faint(251, 1) : y === 5 && x === 4 ? faint(251, 254) : null));""")
    b = browser
    c.js('__editor.grid.pixel = false; __editor.view.requestRender()')
    b.frames(2)
    before = [c.js(SEEN, x, y) for x, y in [(2, 1), (4, 1), (4, 5), (8, 6)]]
    b.key('Shift+A')
    b.frames(3)
    c.shot('transparency-view')
    red = [255, 32, 48]

    def strength(x, y, under):
        """How much of the corner is red, from how far its color moved to it."""
        got = c.js(SEEN, x, y)[0]
        k = max(range(3), key=lambda i: abs(red[i] - under[i]))
        return round((got[k] - under[k]) / (red[k] - under[k]), 2)
    solid, over, alone, empty = [p[0] for p in before]
    assert strength(2, 1, solid) == 0
    assert abs(strength(4, 1, over) - 0.5) < 0.03 and abs(strength(4, 5, alone) - 0.5) < 0.03
    assert abs(strength(6, 1, over) - 1) < 0.03 and strength(8, 6, empty) == 1
    assert [c.js(SEEN, x, y)[1] for x, y in [(2, 1), (4, 1), (4, 5), (8, 6)]] == [p[1] for p in before], 'only the corners change'
    # It follows a stroke, and goes away again.
    c.set_color('primary', 12)
    b.key('b')
    c.click(8, 6)
    b.frames(2)
    painted = c.js(SEEN, 8, 6)
    assert painted[0] == painted[1], 'painted solid: no corners'
    # Solid pixels that float over empty ones are solid there, and what they left is empty.
    b.key('m')
    c.drag([(8, 6), (9, 6)])
    b.key('ArrowRight', 'ArrowRight')
    b.frames(2)
    here, left = c.js(SEEN, 10, 6), c.js(SEEN, 8, 6)
    assert here == painted and left[0] == red, (here, left)
    b.key('Escape', 'Escape')
    b.key('Shift+A')
    b.frames(2)
    assert c.js(SEEN, 4, 5) == before[2]
    c.no_errors()
