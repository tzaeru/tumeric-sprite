"""Layout and keyboard, driven with real pointer and key events: nothing hides at 1280x800 (the
import note never covers the canvas), focused controls keep Enter / Space, and Ctrl+S / Ctrl+O work
while typing.

    python3 tests/run_browser_tests.py --e2e -k ui_fixes [--artifacts DIR]

Layout screenshots (three window sizes x three sprites) go to <artifacts>/ui-fixes/.
"""
import os
import time

TOP = '#dialog-root > .dlg-backdrop:last-child .dlg'
READY = ('!!(window.__editor && window.__editor.doc && window.__editor.palette'
         ' && window.__editor.palette.size > 200 && document.querySelector("#palette-panel .sw"))')
SIZES = [(1280, 800), (1600, 1000), (1920, 1080)]
DEFAULT_SIZE = (1600, 1000)


# ---------------------------------------------------------------- helpers

def ready(b, url='index.html'):
    b.goto(url)
    b.wait_for(READY, timeout=20)
    b.frames(2)


def ed(b, expr):
    return b.js('const ed = window.__editor; return (%s);' % expr)


def center(b, selector):
    r = b.rect(selector)
    return int(r['x'] + r['width'] / 2), int(r['y'] + r['height'] / 2)


def wait_dialog(b, title, timeout=10):
    b.wait_for('const d = document.querySelector(arguments[0]); return !!d && d.querySelector("h2").textContent === arguments[1]',
               TOP, title, timeout=timeout, message='dialog "%s"' % title)
    b.frames(1)


def focused(b):
    return b.js('const a = document.activeElement; return a ? a.tagName + "." + a.className : null')


def no_errors(b):
    errors = b.errors()
    assert not errors, 'console errors:\n' + '\n'.join(errors)


def shot(b, artifacts, name, selector=None):
    if artifacts:
        b.frames(2)
        b.screenshot(os.path.join(artifacts, 'ui-fixes', name + '.png'), selector=selector)


def big_doc(layers=12, frames=30):
    return {
        'format': 'tqsprite', 'version': 1, 'width': 480, 'height': 270, 'palette': 'tumeric-256.gpl',
        'frames': [{'duration': 100}] * frames,
        'layers': [{'name': 'Layer %d' % (i + 1), 'visible': True, 'locked': False, 'export': True, 'reference': False,
                    'opacity': 255, 'cels': [None] * frames, 'drawings': []} for i in range(layers)],
        'tags': [],
        'export': {'mode': 'layers', 'name': 'big', 'dir': 'sprites/export', 'scene': False, 'auto': False},
    }


def put_sprite(server, path, doc):
    status, body = server.request('PUT', '/api/sprite?path=' + path, doc)
    assert status == 200, (status, body)


def inside(inner, outer, slack=0.5):
    return (inner['left'] >= outer['left'] - slack and inner['right'] <= outer['right'] + slack
            and inner['top'] >= outer['top'] - slack and inner['bottom'] <= outer['bottom'] + slack)


# ---------------------------------------------------------------- scenarios

def test_layout_fits_every_window_size(browser, server, artifacts):
    """Nothing hides at 1280x800: every tool, the whole side column (palette and preview), the
    timeline caps its height, and the import note sits under the canvas instead of on it."""
    b = browser
    put_sprite(server, 'sprites/big.tqsprite', big_doc())
    try:
        for w, h in SIZES:
            b.set_viewport(w, h)
            for name, url in [('screen1', 'sprites/screen1.aseprite'), ('character', 'sprites/main-character.aseprite'),
                              ('12-layers', 'sprites/big.tqsprite')]:
                ready(b, 'index.html?file=' + url)
                b.wait_for('return !!document.querySelector(".pv-canvas") && document.querySelector(".pv-canvas").height > 0')
                time.sleep(0.2)
                b.frames(3)
                where = '%dx%d %s' % (w, h, name)
                shot(b, artifacts, '%dx%d-%s' % (w, h, name))
                bar = b.rect('#toolbar')
                tools = b.js('return [...document.querySelectorAll("#toolbar .tool-btn")].map((t) => { const r = t.getBoundingClientRect(); '
                             'return {left: r.left, right: r.right, top: r.top, bottom: r.bottom, id: t.dataset.tool}; })')
                assert len(tools) == 12, tools  # no Hand (Space / middle drag pan), Lasso is Select's Freehand
                hidden = [t['id'] for t in tools if not inside(t, bar)]
                assert not hidden, '%s: tools out of sight: %s' % (where, hidden)
                assert b.js('const t = document.querySelector("#toolbar"); return t.scrollHeight <= t.clientHeight'), where
                side = b.js('const s = document.querySelector("#side"); return [s.scrollHeight, s.clientHeight]')
                assert side[0] <= side[1], '%s: the side column scrolls %s' % (where, side)
                stage = b.rect('.pv-stage')
                assert stage['height'] >= 60 and inside(stage, b.rect('#side')), (where, stage)
                canvas_h = b.rect('.view-canvas')['height']
                assert canvas_h >= 0.45 * (h - 112), '%s: the canvas got only %d px' % (where, canvas_h)
                banner = b.rect('.import-banner')
                if banner:
                    assert banner['top'] >= b.rect('.view-canvas')['bottom'] - 0.5, '%s: the import note covers the canvas' % where
                # the timeline's last row stays clear of its scrollbar when scrolled to the end
                b.js('const s = document.querySelector(".tl-scroll"); s.scrollTop = s.scrollHeight;')
                b.frames(2)
                last = b.js('const heads = [...document.querySelectorAll(".tl-lhead")]; const r = heads.at(-1).getBoundingClientRect(); '
                            'const s = document.querySelector(".tl-scroll"); const sr = s.getBoundingClientRect(); '
                            'return [r.bottom, sr.top + s.clientHeight]')
                assert last[0] <= last[1] + 0.5, '%s: last row under the scrollbar %s' % (where, last)
                if (w, h) == (1280, 800) and name == 'screen1':
                    # K8: the tool hint and "Linked: A in frames 1-7" are not cut short
                    assert b.js('const s = document.querySelector(".tl-info span"); return s.scrollHeight <= s.clientHeight + 1'), where
                    assert b.js('const s = document.querySelector(".opts-hint"); return s.scrollHeight <= s.clientHeight + 1'), where
        no_errors(b)
    finally:
        b.set_viewport(*DEFAULT_SIZE)


def test_keyboard_reaches_focused_controls_and_text_fields(browser, server):
    """B2, W2, W3: a focused button, checkbox or dropdown keeps Enter / Space (a dropdown its arrows),
    letters stay shortcuts; Ctrl+S and Ctrl+O work while typing, a layer rename is committed first."""
    b = browser
    ready(b, 'index.html?file=sprites/screen1.aseprite')
    # Tab to a top bar button and press Enter: the button acts, playback does not start
    b.js('document.activeElement && document.activeElement.blur()')
    b.js('document.querySelector(\'#topbar [data-action="file.new"]\').focus()')
    b.key('Enter')
    wait_dialog(b, 'New sprite')
    assert not ed(b, 'ed.playing')
    b.key('Escape')
    b.wait_for('return !document.querySelector("#dialog-root > *")')
    # Space on the focused onion button toggles onion skin (and does not pan or play)
    b.js('document.querySelector(\'.tl-bar [data-action="onion.toggle"]\').focus()')
    b.key(' ')
    assert ed(b, 'ed.onion.on')
    b.key('Enter')
    assert not ed(b, 'ed.onion.on') and not ed(b, 'ed.playing')
    # a focused tool button: Enter picks it; letters and arrows are still shortcuts
    b.js('document.querySelector(\'.tool-btn[data-tool="fill"]\').focus()')
    b.key('Enter')
    assert ed(b, 'ed.tool') == 'fill'
    b.key('b')
    assert ed(b, 'ed.tool') == 'pencil'
    b.key('.')
    assert ed(b, 'ed.frame') == 1
    # W3: the preview's dropdown keeps its arrows but not the shortcut letters
    b.js('document.querySelector(".pv-anim").focus()')
    b.key('e')
    assert ed(b, 'ed.tool') == 'eraser'
    layer = ed(b, 'ed.layer')
    b.key('ArrowUp')
    assert ed(b, 'ed.layer') == layer, 'the arrow went to the dropdown'
    # a mouse click leaves no focus behind on a button
    b.click_on('.tl-bar [data-action="onion.toggle"]')
    assert focused(b).startswith('BODY'), focused(b)

    # Ctrl+S and Ctrl+O while typing
    put_sprite(server, 'sprites/big.tqsprite', big_doc(layers=3, frames=2))
    ready(b, 'index.html?file=sprites/big.tqsprite')
    b.js('window.__prevented = []; window.addEventListener("keydown", (e) => { '
         'if (e.ctrlKey && e.key.length === 1) __prevented.push(e.key + ":" + e.defaultPrevented); });')
    # palette search: Ctrl+S saves (the browser's Save Page never opens)
    b.click_on('.pp-search')
    b.type_text('moss')
    b.key('Control+s')
    b.wait_for('return /^Saved/.test(document.querySelector(".save-status .ss-text").textContent)', timeout=15)
    assert b.js('return __prevented') == ['s:true'], b.js('return __prevented')
    # layer rename: Ctrl+S commits the name, then saves it
    b.double_click(*center(b, '.tl-lhead[data-l="2"] .tl-lname'))
    b.wait_for('document.activeElement && document.activeElement.classList.contains("tl-rename")')
    b.key('Control+a')
    b.type_text('Clouds')
    b.key('Control+s')
    b.wait_for('return !__editor.history.dirty && __editor.doc.layers[2].name === "Clouds"', timeout=15)
    status, body = server.request('GET', '/api/open?path=sprites/big.tqsprite')
    assert [l['name'] for l in body['doc']['layers']][2] == 'Clouds'
    # Ctrl+O from a text field opens the Open dialog
    b.click_on('.pp-search')
    b.key('Control+o')
    wait_dialog(b, 'Open sprite')
    assert b.js('return __prevented.at(-1)') == 'o:true'
    b.key('Escape')
    no_errors(b)
