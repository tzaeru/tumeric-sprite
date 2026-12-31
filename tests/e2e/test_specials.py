"""Special values with real pointer and key events: a pixel gets one that the project does not know,
then the project learns it; the list, repeating, removing, undo, and what the files hold. (Moving with
their pixels is unit tested in web/js/tests/test-transparency.js, the formats in tests/test_specials.py.)

    python3 tests/run_browser_tests.py --e2e -k test_specials [--artifacts DIR]
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_tools import Canvas  # noqa: E402

VALUES = 'return __editor.doc.layers[__editor.layer].cels[__editor.frame]?.specials.map((e) => e.filter((v) => v != null).join(" ")) ?? null'


def test_specials(browser, server, project, artifacts=None):
    b = browser
    config = os.path.join(project, 'tumeric-sprite.json')
    with open(config, encoding='utf-8') as f:
        settings = f.read()
    try:
        c = Canvas(b, artifacts, 24, 16, setup='draw(0, 0, (x, y) => (x > 3 && x < 12 && y > 3 ? C(40) : null));')
        assert not b.rect('.sv-button') or not b.rect('.sv-button')['width'], 'nothing in the way before there is one'
        b.key('s')
        c.click(5, 6)
        b.wait_for('!!document.querySelector(".sv-pop")')
        b.click_on('.sv-key')
        b.type_text('door')
        b.key('Enter')  # added, and its value has the focus
        b.type_text('cellar')
        b.key('Enter')
        b.wait_for('!document.querySelector(".sv-pop")')
        assert c.js(VALUES) == ['5 6 door cellar']

        # The project learns it: one line in its settings, the rest of the file as it was.
        c.click(5, 6)
        b.click_on('.sv-row[data-key="door"] button.link')
        b.wait_for('__editor.project.specials.length === 1')
        with open(config, encoding='utf-8') as f:
            now = f.read()
        assert json.loads(now)['specials'] == [{'key': 'door', 'value': 'text'}]
        assert {**json.loads(now), 'specials': None} == {**json.loads(settings), 'specials': None}
        b.key('Escape')

        # On another pixel it is a click away; closing keeps what was typed.
        c.click(9, 9)
        b.click_on('.sv-chip[data-key="door"]')
        b.type_text('attic')
        c.click(1, 1)
        b.wait_for('!document.querySelector(".sv-pop") || document.querySelector(".sv-pop").getAttribute("aria-label").includes("1, 1")')
        b.key('Escape')
        assert c.js(VALUES) == ['5 6 door cellar', '9 9 door attic']
        # A drag repeats it, the right button takes it away; the pixels are not touched.
        before = c.opaque()
        c.drag([(14, 2), (16, 2)])
        assert c.js(VALUES)[:3] == ['14 2 door attic', '15 2 door attic', '16 2 door attic']
        c.drag([(14, 2), (15, 2)], button=2)
        assert c.js(VALUES) == ['16 2 door attic', '5 6 door cellar', '9 9 door attic'] and c.opaque() == before
        n = len(c.labels())
        b.key('Control+z')
        assert len(c.js(VALUES)) == 5 and len(c.labels()) == n - 1, 'the stroke is one step'
        b.key('Control+Shift+z')

        # The list goes to a pixel; the status bar tells what the one under the pointer holds.
        b.click_on('.sv-button')
        items = b.js('return [...document.querySelectorAll(".sv-item")].map((e) => e.textContent)')
        assert len(items) == 3 and 'door = cellar' in items[1], items
        b.key('Escape')
        b.move(*c.pt(5, 6))
        b.frames(2)
        assert b.js('return document.querySelector(".sb-special").textContent') == 'door = cellar'
        c.shot('specials')
        c.no_errors()
    finally:
        with open(config, 'w', encoding='utf-8') as f:
            f.write(settings)
