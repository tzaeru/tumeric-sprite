"""Data integrity: saves racing edits and other saves, conflicts with the file on disk and the
recovery copies of unsaved work. Each scenario names the review finding or QA item it covers.
    python3 tests/run_browser_tests.py --e2e -k integrity
"""
import json
import os

TOP = '#dialog-root > .dlg-backdrop:last-child .dlg'
READY = ('!!(window.__editor && window.__editor.doc && window.__editor.palette'
         ' && window.__editor.palette.size > 200 && document.querySelector("#palette-panel .sw"))')
UNTITLED_KEY = 'untitled-recovery~.tqsprite'

DOC = {
    'format': 'tqsprite', 'version': 1, 'width': 16, 'height': 16, 'palette': 'tumeric-256.gpl',
    'frames': [{'duration': 100}],
    'layers': [{'name': 'A', 'visible': True, 'locked': False, 'export': True, 'reference': False,
                'opacity': 255, 'cels': [None], 'drawings': []}],
    'tags': [],
    'export': {'mode': 'sprite', 'name': 'integ', 'dir': 'sprites/export', 'scene': False, 'auto': False},
}

# Holds fetches the test picks (window.__hold = (url, method) => bool) until window.__release().
HOLD_FETCH = """
(() => {
  if (window.__heldFetch) return;
  const real = window.fetch.bind(window);
  window.__heldFetch = [];
  window.__hold = () => false;
  window.__requests = [];
  window.fetch = (url, opts = {}) => {
    const method = opts.method ?? 'GET';
    window.__requests.push(method + ' ' + String(url).replace(/^.*\\/api\\//, ''));
    if (!window.__hold(String(url), method)) return real(url, opts);
    return new Promise((resolve) => window.__heldFetch.push(() => resolve(real(url, opts))));
  };
  window.__release = () => { const list = window.__heldFetch.splice(0); list.forEach((f) => f()); return list.length; };
})();
"""


# ---------------------------------------------------------------- helpers

def run(b, body):
    """Runs an async function body in the page realm; imp('x.js') imports the app's own modules."""
    code = '(async () => { const imp = (p) => import("./js/" + p); const ed = window.__editor; %s })()' % body
    return b.js('return window.eval(arguments[0])', code)


def ready(b, url='index.html'):
    b.goto(url)
    b.wait_for(READY, timeout=20)
    b.frames(2)
    b.js(HOLD_FETCH)


def editor(b, expr):
    return b.js('const e = window.__editor; return ' + expr)


def wait_dialog(b, title, timeout=10):
    b.wait_for('const d = document.querySelector(arguments[0]); return !!d && d.querySelector("h2").textContent === arguments[1]',
               TOP, title, timeout=timeout, message='dialog "%s"' % title)
    b.frames(1)


def wait_no_dialog(b, timeout=10):
    b.wait_for('return !document.querySelector("#dialog-root > *")', timeout=timeout, message='all dialogs closed')


def click_button(b, value):
    sel = '%s button[data-value="%s"]' % (TOP, value)
    b.wait_for('const e = document.querySelector(arguments[0]); return !!e && !e.disabled', sel, message='enabled ' + sel)
    b.click_on(sel)


def pixel_xy(b, x, y):
    p = b.js('const p = window.__editor.view.toClient(arguments[0] + 0.5, arguments[1] + 0.5); return [p.x, p.y]', x, y)
    return int(round(p[0])), int(round(p[1]))


def paint(b, x, y):
    b.click(*pixel_xy(b, x, y))
    b.frames(1)


def pixel(b, x, y):
    return b.js('const e = window.__editor; const d = e.currentDrawing(); '
                'return d ? d.pixels[arguments[1] * e.doc.width + arguments[0]] : 0', x, y)


def status(b):
    return b.js('const m = document.querySelector(".sb-msg"); return [m.textContent, m.className]')


def put_sprite(server, path, doc=None):
    status_code, body = server.request('PUT', '/api/sprite?path=' + path, doc or DOC)
    assert status_code == 200, (status_code, body)
    return body


def file_pixels(project, path):
    """{(x, y)} of the opaque pixels of layer 0 frame 0 in the saved file (its drawing boxes)."""
    with open(os.path.join(project, path), encoding='utf-8') as f:
        doc = json.load(f)
    return [(d['x'], d['y'], d['w'], d['h']) for d in doc['layers'][0]['drawings']]


def recovery_pixels(b, key):
    """Opaque pixel coordinates in layer 0 / frame 0 of the server's recovery copy, or None."""
    return run(b, """
        const api = await imp('api.js');
        const { docFromJson } = await imp('codec.js');
        let json;
        try { json = await api.getRecovery(%s); } catch { return null; }
        const doc = await docFromJson(json);
        const d = doc.layers[0].cels[0];
        const out = [];
        if (d) d.pixels.forEach((p, i) => { if (p) out.push([i %% doc.width, Math.floor(i / doc.width)]); });
        return out;""" % json.dumps(key))


def open_saved(b, server, path='sprites/integ.tqsprite', doc=None):
    put_sprite(server, path, doc)
    ready(b, 'index.html?file=' + path)
    assert editor(b, 'e.doc.path') == path


def title_dot(b):
    return b.js('return document.title.startsWith("●")')


# ---------------------------------------------------------------- saving

def test_save_race_keeps_later_edits_unsaved(browser, server, project):
    """Review 1 + 10: undo + another edit while the PUT runs must stay dirty; the file has the first edit."""
    b = browser
    open_saved(b, server)
    paint(b, 1, 1)
    b.js('window.__hold = (url, m) => m === "PUT"')
    run(b, 'const ff = await imp("ui/file-flow.js"); window.__saved = undefined; ff.save().then((r) => { window.__saved = !!r; });')
    b.wait_for('window.__heldFetch.length === 1', message='PUT held')
    b.key('Control+z')
    paint(b, 6, 6)
    assert b.js('return window.__release()') == 1
    b.wait_for('window.__saved !== undefined')
    assert editor(b, 'e.history.dirty'), 'the editor shows B, the file has A'
    assert title_dot(b)
    assert file_pixels(project, 'sprites/integ.tqsprite') == [(1, 1, 1, 1)]


def test_save_requested_during_a_save_saves_the_latest_state(browser, server, project):
    """Review 2: a second save (Ctrl+S, "Save changes?" Save, Save & export) waits and saves again."""
    b = browser
    open_saved(b, server)
    paint(b, 1, 1)
    b.js('window.__hold = (url, m) => m === "PUT"')
    run(b, """const ff = await imp('ui/file-flow.js');
        window.__first = ff.save();
        window.__res = [];""")
    b.wait_for('window.__heldFetch.length === 1')
    paint(b, 4, 4)
    run(b, """const ff = await imp('ui/file-flow.js');
        const a = ff.save(); const c = ff.save();
        window.__same = a === c;
        Promise.all([window.__first, a]).then((r) => { window.__res = r.map((x) => !!x); });""")
    assert b.js('return window.__same'), 'one follow-up save for all requests made meanwhile'
    b.js('window.__hold = () => false')
    b.js('window.__release()')
    b.wait_for('window.__res.length === 2', timeout=15)
    assert b.js('return window.__res') == [True, True]
    assert not editor(b, 'e.history.dirty')
    assert file_pixels(project, 'sprites/integ.tqsprite') == [(1, 1, 4, 4)], 'the follow-up saved the second stroke'
    assert b.js('return window.__requests.filter((r) => r.startsWith("PUT")).length') == 2


def test_save_result_for_a_replaced_doc_is_ignored(browser, server, project):
    """Review 9: a save that finishes after another doc was opened leaves that doc alone."""
    b = browser
    open_saved(b, server)
    paint(b, 1, 1)
    b.js('window.__hold = (url, m) => m === "PUT"')
    run(b, 'window.__r = undefined; (await imp("ui/file-flow.js")).save().then((r) => { window.__r = r; });')
    b.wait_for('window.__heldFetch.length === 1')
    run(b, """const { untitledDoc } = await imp('docio.js'); const ff = await imp('ui/file-flow.js');
        ff.startDoc(untitledDoc());""")
    paint(b, 2, 2)
    b.js('window.__release()')
    b.wait_for('window.__r !== undefined')
    assert b.js('return window.__r.stale') is True
    assert editor(b, '[e.doc.path, e.history.dirty]') == [None, True], 'the new doc is not marked saved'
    assert 'file=' not in b.js('return location.search')
    assert file_pixels(project, 'sprites/integ.tqsprite') == [(1, 1, 1, 1)]


def test_conflict_overwrite_or_open_the_version_on_disk(browser, server, project):
    """409: the file changed on disk -> Overwrite / Open the version on disk (keeping a recovery copy)."""
    b = browser
    path = 'sprites/integ.tqsprite'
    open_saved(b, server, path)
    put_sprite(server, path, dict(DOC, frames=[{'duration': 250}]))  # another tab saves
    paint(b, 1, 1)
    b.key('Control+s')
    wait_dialog(b, 'The file changed on disk')
    assert editor(b, 'e.history.dirty')
    click_button(b, 'overwrite')
    wait_no_dialog(b)
    b.wait_for('!window.__editor.history.dirty', message='saved after overwriting')
    with open(os.path.join(project, path), encoding='utf-8') as f:
        on_disk = json.load(f)
    assert on_disk['frames'][0]['duration'] == 100 and on_disk['layers'][0]['drawings'], 'my version won'

    # A second change on disk: open that version, keeping mine as a recovery copy.
    put_sprite(server, path, dict(DOC, frames=[{'duration': 300}]))
    paint(b, 5, 5)
    b.key('Control+s')
    wait_dialog(b, 'The file changed on disk')
    click_button(b, 'disk')
    wait_dialog(b, 'Open the version on disk?')
    click_button(b, 'keep')
    wait_no_dialog(b)
    b.wait_for('window.__editor.doc.frames[0].duration === 300', message='the version on disk is open')
    assert not editor(b, 'e.history.dirty')
    assert sorted(map(tuple, recovery_pixels(b, path))) == [(1, 1), (5, 5)], 'my changes are kept'
    # Nothing is posted over the kept copy; opening the file again offers it.
    paint(b, 9, 9)
    run(b, 'await (await imp("ui/file-flow.js")).postRecovery();')
    assert sorted(map(tuple, recovery_pixels(b, path))) == [(1, 1), (5, 5)]
    run(b, '(await imp("ui/file-flow.js")).openFile(%s, { guard: false });' % json.dumps(path))
    wait_dialog(b, 'Restore unsaved work?')
    click_button(b, 'restore')
    wait_no_dialog(b)
    b.wait_for(lambda: pixel(b, 5, 5) != 0, message='restored')


# ---------------------------------------------------------------- recovery copies

def test_untitled_work_gets_a_recovery_copy_with_floating_pixels(browser, server, project):
    """Review 4 + 11: untitled docs get recovery copies; floating pixels are in them (not dropped)."""
    b = browser
    ready(b)
    assert editor(b, 'e.doc.path') is None
    paint(b, 2, 2)
    b.key('m')
    b.drag([pixel_xy(b, 1, 1), pixel_xy(b, 3, 3)])
    b.key('ArrowRight', 'ArrowRight')
    assert editor(b, '!!e.selection.floating')
    labels = editor(b, 'e.history.undoStack.map((x) => x.label)')
    run(b, 'await (await imp("ui/file-flow.js")).postRecovery();')
    assert editor(b, '!!e.selection.floating'), 'posting did not drop the floating pixels'
    assert editor(b, 'e.history.undoStack.map((x) => x.label)') == labels
    assert recovery_pixels(b, UNTITLED_KEY) == [[4, 2]]
    ready(b)
    wait_dialog(b, 'Restore unsaved work?')
    assert 'untitled' in b.js('return document.querySelector(arguments[0] + " .ask-msg").textContent', TOP)
    click_button(b, 'restore')
    wait_no_dialog(b)
    b.wait_for(lambda: pixel(b, 4, 2) != 0, message='restored untitled work')
    assert editor(b, '[e.doc.path, e.history.dirty]') == [None, True]


def test_not_now_keeps_the_recovery_copy(browser, server, project):
    """QA B3: after "Not now" new edits never overwrite the copy; saving asks before deleting it."""
    b = browser
    path = 'sprites/integ.tqsprite'
    open_saved(b, server, path)
    paint(b, 2, 2)
    run(b, 'await (await imp("ui/file-flow.js")).postRecovery();')
    ready(b, 'index.html?file=' + path)
    wait_dialog(b, 'Restore unsaved work?')
    click_button(b, '')  # Not now
    wait_no_dialog(b)
    paint(b, 7, 7)
    run(b, 'await (await imp("ui/file-flow.js")).postRecovery();')
    assert recovery_pixels(b, path) == [[2, 2]], 'the older copy is kept'
    b.key('Control+s')
    wait_dialog(b, 'Delete the older unsaved copy?')
    b.key('Escape')
    wait_no_dialog(b)
    assert editor(b, 'e.history.dirty') and recovery_pixels(b, path) == [[2, 2]]
    b.key('Control+s')
    wait_dialog(b, 'Delete the older unsaved copy?')
    click_button(b, 'save')
    wait_no_dialog(b)
    b.wait_for('!window.__editor.history.dirty')
    assert recovery_pixels(b, path) is None
    assert file_pixels(project, path) == [(7, 7, 1, 1)]


def test_never_saved_new_sprite_reloads_quietly_and_restores_unsaved_work(browser, server, project):
    """QA W10: reloading a New sprite that was never saved starts it again, without an error; its
    unsaved work comes back from the recovery copy although the file does not exist yet."""
    b = browser
    ready(b)
    b.click_on('#topbar [data-action="file.new"]')
    wait_dialog(b, 'New sprite')
    b.type_text('ghosty')
    b.click_on(TOP + ' .card[data-value="character"]')
    click_button(b, 'create')
    wait_no_dialog(b)
    size = editor(b, '[e.doc.path, e.doc.width, e.doc.height, e.doc.layers.map((l) => l.name)]')
    assert size[0] == 'sprites/ghosty.tqsprite'
    b.reload()
    b.wait_for(READY, timeout=20)
    b.wait_for('window.__editor.doc.path === "sprites/ghosty.tqsprite"', message='the new sprite again')
    assert editor(b, '[e.doc.path, e.doc.width, e.doc.height, e.doc.layers.map((l) => l.name)]') == size
    text, cls = status(b)
    assert 'error' not in cls, (text, cls)
    assert 'not saved yet' in text, text
    assert not b.js('return !!document.querySelector("#dialog-root > *")')

    paint(b, 4, 4)
    run(b, 'await (await imp("ui/file-flow.js")).postRecovery();')
    ready(b, 'index.html?file=sprites/ghosty.tqsprite')
    wait_dialog(b, 'Restore unsaved work?')
    click_button(b, 'restore')
    wait_no_dialog(b)
    b.wait_for(lambda: pixel(b, 4, 4) != 0, message='restored pixels')  # restoring fetches after the dialog closes
    assert editor(b, '[e.doc.path, e.doc.width, e.history.dirty]') == ['sprites/ghosty.tqsprite', 70, True]
    b.key('Control+s')
    b.wait_for('!window.__editor.history.dirty && /^Saved/.test(document.querySelector(".save-status").textContent)')
    assert os.path.exists(os.path.join(project, 'sprites', 'ghosty.tqsprite'))
