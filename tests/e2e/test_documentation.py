"""The user documentation at /documentation/: it loads without console errors, every screenshot
loads, every link within the page has a target, the keys table is built from the editor's own key
map and marks the rows of optional features, the example settings are ones the editor takes without
a warning, and a screenshot opens at full size.

    python3 tests/run_browser_tests.py --e2e -k documentation
"""
import json
import os
import sys

EDITOR_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, EDITOR_DIR)  # for spritelib
from spritelib import project as settings  # noqa: E402

DOCS = 'documentation/'
IMG_DIR = os.path.join(EDITOR_DIR, 'web', 'documentation', 'img')
README_IMAGES = {'readme-editor.png', 'readme-everything.png'}  # made with the others, shown in the README


def page(b, code):
    """Evaluate code in the page's own realm (dynamic imports share its module instances)."""
    return b.js('return window.eval(arguments[0])', code)


def no_errors(b):
    errors = b.errors()
    assert not errors, 'console errors:\n' + '\n'.join(errors)


def open_docs(b):
    b.goto(DOCS)
    b.wait_for('return document.querySelectorAll("#keys-table .keys-group").length > 0', message='keys table')
    b.wait_for('return [...document.images].every((i) => i.complete)', timeout=20, message='images loaded')
    b.frames(2)


def test_documentation_page(browser, server):
    b = browser
    open_docs(b)
    no_errors(b)

    # Every screenshot has loaded, and the page shows every image in the folder but the README's two.
    images = b.js('return [...document.images].map((i) => [i.getAttribute("src"), i.naturalWidth])')
    assert len(images) >= 8, images
    broken = [src for src, width in images if not width]
    assert not broken, 'images that did not load: %s' % broken
    unused = set(os.listdir(IMG_DIR)) - {src.rsplit('/', 1)[-1] for src, _ in images}
    assert unused == README_IMAGES, sorted(unused)

    # The keys table: one section per group of the key map, in its order, and a row for every
    # entry that has keys (or a written-out display), whatever the project. A row of a feature that
    # only some projects have says so.
    want = page(b, 'import("../js/shortcuts.js").then((m) => { const rows = m.SHORTCUTS.filter((s) => s.keys.length || s.display); '
                   'return {groups: m.GROUPS, ids: rows.map((s) => s.id), '
                   'optional: rows.filter((s) => s.feature).map((s) => [s.id, s.feature])}; })')
    got = b.js('return [...document.querySelectorAll("#keys-table .keys-group")].map((g) => '
               '({group: g.dataset.group, ids: [...g.querySelectorAll("tr[data-id]")].map((r) => r.dataset.id)}))')
    assert [g['group'] for g in got] == want['groups'], got
    assert all(g['ids'] for g in got), 'a group without rows: %s' % got
    assert sorted(i for g in got for i in g['ids']) == sorted(want['ids'])
    assert b.js('return document.querySelector("#keys-table tr[data-id=\'file.save\'] kbd").textContent') in ('Ctrl', '⌘')
    marked = b.js('return [...document.querySelectorAll("#keys-table tr")].filter((r) => r.querySelector(".key-optional"))'
                  '.map((r) => [r.dataset.id, r.dataset.feature])')
    assert want['optional'] and sorted(marked) == sorted(want['optional']), marked
    assert b.js('return document.querySelector("#keys-table tr[data-id=\'view.room\'] .key-optional").textContent') == 'only with rooms'

    # The example settings: the editor takes every key as written, and they turn rooms and moods on.
    example = settings.Settings('/project', json.loads(b.js('return document.getElementById("settings-example").textContent')),
                                settings.CONFIG)
    assert not example.warnings, example.warnings
    assert example.rooms and example.moods and example.ramps and all(example.rooms['overlay'].values()), example.to_json()
    example = settings.Settings('/project', json.loads(b.js('return document.getElementById("settings-strips-example").textContent')),
                                settings.CONFIG)
    assert not example.warnings and example.strips and not example.godot, example.warnings

    # Every link within the page has a target, and the section in view is marked.
    links = b.js('return [...document.querySelectorAll("a[href^=\'#\']")].map((a) => a.hash.slice(1))')
    assert len(links) > 30, links
    missing = b.js('return arguments[0].filter((id) => !document.getElementById(id))', links)
    assert not missing, missing
    b.js('document.getElementById("godot").scrollIntoView()')
    b.wait_for('return document.querySelector(".toc a[aria-current]")?.hash === "#godot"', message='#godot marked')

    # A screenshot opens at full size and Esc closes it.
    b.js('document.querySelector("#screen figure.shot").scrollIntoView({block: "center"})')
    b.frames(2)
    b.click_on('#screen figure.shot img')
    b.wait_for('const d = document.querySelector("dialog.lightbox"); const i = d.querySelector("img"); '
               'return d.open && !!i && i.complete && i.naturalWidth === 1440 && i.width === 1440',
               message='editor.png at full size')
    b.key('Escape')
    b.wait_for('return !document.querySelector("dialog.lightbox").open')
    no_errors(b)
