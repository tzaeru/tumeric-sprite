"""Palette panel: left/right click colors, the hover line, swap/reset, search dimming, the
used-colors strip and Ctrl+wheel over the palette.

    python3 tests/run_browser_tests.py --e2e -k palette
"""
import os

READY = ('!!(window.__editor && window.__editor.doc && window.__editor.palette'
         ' && window.__editor.palette.size > 200 && document.querySelector("#palette-panel .sw"))')


def editor(b, expr):
    return b.js('const e = window.__editor; return ' + expr)


def swatch(i):
    return '#palette-panel .pp-grid .sw[data-i="%d"]' % i


def _center(b, sel):
    r = b.rect(sel)
    return int(r['x'] + r['width'] / 2), int(r['y'] + r['height'] / 2)


def test_palette_panel(browser, server, artifacts):
    b = browser
    b.goto('index.html?nostart')
    b.wait_for(READY, timeout=20)
    b.frames(2)
    names = editor(b, 'e.palette.names')
    b.click_on(swatch(12))
    b.click_on(swatch(40), button=2)
    assert editor(b, '[e.primary === e.palette.colors[12], e.secondary === e.palette.colors[40]]') == [True, True]
    marks = b.js('return [document.querySelector(".pp-grid .sw.is-primary").dataset.i, document.querySelector(".pp-grid .sw.is-secondary").dataset.i]')
    assert marks == ['12', '40'], marks
    shown = b.js('return [...document.querySelectorAll("#palette-panel .pp-cname")].map((n) => n.textContent)')
    assert shown == [names[12], names[40]], shown

    # The transparent swatch, the hover line and its tooltip.
    b.click_on('#palette-panel .sw.transparent', button=2)
    assert editor(b, 'e.secondary') == 0
    b.move(*_center(b, swatch(7)))
    info = b.js('return document.querySelector(".pp-info").textContent')
    assert names[7] in info and 'null' not in info, info
    assert 'ramp: ' in b.js('return document.querySelector(".pp-info").title')
    title = b.js('return document.querySelector(arguments[0]).title', swatch(7))
    assert '#' in title and 'ramp: ' in title, title

    # Swap (X) and reset.
    b.click_on('#palette-panel .pp-search')
    b.key('Escape')  # leave the search box so X reaches the shortcut
    b.key('x')
    assert editor(b, '[e.primary, e.secondary === e.palette.colors[12]]') == [0, True]
    b.click_on('#palette-panel .pp-reset')
    assert editor(b, '[e.primary === e.palette.defaultPrimary(), e.secondary]') == [True, 0]
    if artifacts:
        b.screenshot(os.path.join(artifacts, 'dialogs', 'palette.png'), selector='#palette-panel')

    # Search dims the colors that do not match; Enter picks the first match, Esc clears it.
    b.click_on('#palette-panel .pp-search')
    b.type_text('skin')
    b.wait_for('return document.querySelector(".pp-grid").classList.contains("searching")')
    lit = b.js('return [...document.querySelectorAll(".pp-grid .sw:not(.dim)")].map((s) => +s.dataset.i)')
    assert len(lit) >= 5 and all('skin' in names[i].lower() for i in lit), [names[i] for i in lit]
    assert b.js('return document.querySelectorAll(".pp-grid .sw.dim").length') > 200
    if artifacts:
        b.screenshot(os.path.join(artifacts, 'dialogs', 'palette-search.png'), selector='#palette-panel')
    b.key('Enter')
    assert editor(b, 'e.primary === e.palette.colors[%d]' % lit[0])
    b.key('Escape')
    assert b.js('return document.querySelectorAll(".pp-grid .sw.dim").length') == 0

    # The used-colors strip: the painted colors in palette order; click and right-click pick them.
    assert b.js('return document.querySelectorAll(".pp-used-strip .sw").length') == 0
    for color, x, y in [(17, 2, 5), (17, 3, 5), (23, 9, 9)]:
        b.click_on(swatch(color))
        p = b.js('const p = window.__editor.view.toClient(arguments[0] + .5, arguments[1] + .5); return [p.x, p.y]', x, y)
        b.click(int(p[0]), int(p[1]))
    b.wait_for('return document.querySelectorAll(".pp-used-strip .sw").length === 2')
    used = b.js('return [...document.querySelectorAll(".pp-used-strip .sw")].map((s) => +s.dataset.i)')
    assert used == [17, 23], used
    assert b.js('return document.querySelector(".pp-used-count").textContent') == '2'
    b.click_on('.pp-used-strip .sw[data-i="17"]')
    b.click_on('.pp-used-strip .sw[data-i="23"]', button=2)
    assert editor(b, '[e.primary === e.palette.colors[17], e.secondary === e.palette.colors[23]]') == [True, True]
    b.move(*_center(b, '.pp-used-strip .sw[data-i="17"]'))
    b.frames(2)
    info = b.js('return document.querySelector(".pp-info").textContent')
    assert info.startswith(names[17]) and 'null' not in info, info

    # Ctrl+wheel over the palette steps the primary color; the page never zooms.
    page_zoom = b.js('return [window.innerWidth, window.devicePixelRatio]')
    b.wheel(*_center(b, swatch(100)), -120, modifiers='Control')
    assert editor(b, 'e.palette.indexOf(e.primary)') == 16
    assert b.js('return document.querySelector("#statusbar .sb-msg-text").textContent') == 'Primary color: ' + names[16]
    assert b.js('return [window.innerWidth, window.devicePixelRatio]') == page_zoom
    assert not b.errors(), b.errors()
