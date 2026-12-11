"""Propose fill…, driven with real pointer and key events: no selection and a locked layer only
say what to do; on a striped synthetic sprite with a hole, Propose shows a preview, Keep puts
pixels that continue the stripes on the proposal row as one undo step, and Cancel or Esc (also
while the engine runs) leave the document as it was. The request building is unit tests in
test-propose-fill.js; the engine has its own in test-propose.js.

    python3 tests/run_browser_tests.py --e2e -k propose_fill [--artifacts DIR]

Only synthetic sprites are filled. With --artifacts, screenshots go to <artifacts>/propose/.
"""
import os
import sys

E2E_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, E2E_DIR)
sys.path.insert(0, os.path.dirname(os.path.dirname(E2E_DIR)))  # the editor's folder, for spritelib
from spritelib import gpl, tqsprite  # noqa: E402
from test_dialogs import TOP, editor, ready, run_action  # noqa: E402

SPRITE = 'sprites/stripes-fill.tqsprite'
W, H = 32, 16
HOLE = (12, 0, 8, 16)  # x, y, w, h: every row of columns 12-19 is empty


def shot(b, artifacts, name, selector=None):
    if artifacts:
        b.frames(2)
        b.screenshot(os.path.join(artifacts, 'propose', name + '.png'), selector=selector)


def no_errors(b):
    errors = b.errors()
    assert not errors, 'console errors:\n' + '\n'.join(errors)


def stripe_index(y):
    return 30 if (y // 2) % 2 else 32


def sprite(colors):
    """Stripes: horizontal bands two pixels high in two palette colours, with HOLE empty. Lid, on
    top: one pixel, locked."""
    hx, _, hw, _ = HOLE
    rows = b''.join(b''.join(b'\0\0\0\0' if hx <= x < hx + hw else colors[stripe_index(y)] for x in range(W)) for y in range(H))
    return tqsprite.Sprite(W, H, frames=[100], layers=[
        tqsprite.Layer('Stripes', [0], [tqsprite.Drawing(0, 0, W, H, rows)]),
        tqsprite.Layer('Lid', [0], [tqsprite.Drawing(0, 0, 1, 1, colors[5])], locked=True),
    ], export={'mode': 'sprite', 'name': 'stripes-fill', 'dir': 'sprites/export', 'auto': False})


def to_client(b, x, y):
    p = b.js('const p = window.__editor.view.toClient(arguments[0] + 0.5, arguments[1] + 0.5); return [p.x, p.y]', x, y)
    return int(round(p[0])), int(round(p[1]))


def status(b):
    return b.js('return document.querySelector(".sb-msg").textContent')


def dialog_open(b):
    return b.js('return !!document.querySelector(arguments[0] + ".dlg-propose")', TOP)


def button(b, value):
    return TOP + ' button[data-value="%s"]' % value


def visible_enabled(b, value):
    return b.js('const e = document.querySelector(arguments[0]); return !!e && !e.hidden && !e.disabled', button(b, value))


def state(b):
    """The document as a string (pixels of drawings and proposals hashed) and the history position."""
    return editor(b, '''(() => {
      const h = (px) => { let x = 0; for (let i = 0; i < px.length; i++) x = (Math.imul(x, 31) + px[i]) >>> 0; return x; };
      return JSON.stringify([e.history.position, e.doc.layers.map((l) => [l.name, l.proposal,
        l.cels.map((d) => d && [h(d.pixels), d.proposal ? h(d.proposal.pixels) : null])])]);
    })()''')


def open_dialog_from_layer_menu(b, layer):
    b.click_on('.tl-lhead[data-l="%d"] .tl-lname' % layer, button=2)
    b.wait_for('!!document.querySelector("#popup-root .menu-item[data-action=\'proposal.fill\']")', message='Propose fill… in the layer menu')
    b.click_on('#popup-root .menu-item[data-action="proposal.fill"]')
    b.wait_for('!!document.querySelector(arguments[0] + ".dlg-propose")', TOP, message='the Propose fill dialog')
    # The other sprites' layers are looked up first; then Propose is enabled.
    b.wait_for('!document.querySelector(arguments[0] + " .pf-loading")', TOP, timeout=20, message='the sources loaded')


def propose(b, value='propose'):
    b.wait_for('const e = document.querySelector(arguments[0]); return !!e && !e.hidden && !e.disabled', button(b, value), message='%s enabled' % value)
    b.click_on(button(b, value))
    b.wait_for('const k = document.querySelector(arguments[0]); return !!k && !k.hidden && !k.disabled', button(b, 'keep'),
               timeout=30, message='a proposal (Keep enabled)')


def test_propose_fill_keep_undo_cancel(browser, server, project, artifacts):
    b = browser
    colors = [bytes(c) + b'\xff' for c in gpl.load_gpl(os.path.join(project, 'tumeric-256.gpl')).colors]
    code, body = server.request('PUT', '/api/sprite?path=' + SPRITE, tqsprite.to_json(tqsprite.normalize(sprite(colors))))
    assert code == 200, body
    ready(b, 'index.html?file=' + SPRITE)
    want = {y: editor(b, 'e.palette.colors[%d]' % stripe_index(y)) for y in range(H)}

    # 1. Without a selection the status bar says what to do, from the Edit menu too.
    b.click_on('.tl-cell[data-l="0"][data-f="0"]')
    assert editor(b, 'e.currentLayer().name') == 'Stripes'
    b.click_on('#topbar .menu-btn[title^="Edit"]')
    b.wait_for('!!document.querySelector("#popup-root .menu-item[data-action=\'proposal.fill\']")', message='Propose fill… in the Edit menu')
    b.click_on('#popup-root .menu-item[data-action="proposal.fill"]')
    b.frames(2)
    assert not dialog_open(b)
    assert 'Select the area to fill first' in status(b), status(b)

    # 2. Select the hole with the rectangle tool; on the locked layer, it says so.
    b.key('m')
    hx, hy, hw, hh = HOLE
    b.drag([to_client(b, hx, hy), to_client(b, hx + 3, hy + 5), to_client(b, hx + hw - 1, hy + hh - 1)])
    assert editor(b, 'e.selection.bounds') == {'x': hx, 'y': hy, 'w': hw, 'h': hh}
    b.click_on('.tl-cell[data-l="1"][data-f="0"]')
    assert editor(b, 'e.currentLayer().name') == 'Lid'
    run_action(b, 'proposal.fill')
    b.frames(2)
    assert not dialog_open(b)
    assert 'locked' in status(b), status(b)
    before = state(b)

    # 3. On Stripes (from its layer menu): the dialog; only "This layer" is a source.
    b.click_on('.tl-cell[data-l="0"][data-f="0"]')
    open_dialog_from_layer_menu(b, 0)
    summary = b.js('return document.querySelector(arguments[0] + " .pf-summary").textContent', TOP)
    assert summary.startswith('128 pixels of “Stripes”'), summary
    assert b.js('return [...document.querySelectorAll(arguments[0] + " .pf-sources input:checked")].map((i) => i.dataset.source)', TOP) == ['self']
    assert b.js('return document.querySelector(arguments[0] + " .pf-only-empty").checked', TOP)
    assert not visible_enabled(b, 'keep') and not visible_enabled(b, 'another')
    assert state(b) == before, 'opening the dialog changes nothing'

    # 4. Propose: a preview; nothing changes yet. Another reruns with a new seed.
    propose(b)
    assert b.js('const c = document.querySelector(arguments[0] + " .pf-canvas"); return !c.hidden && c.width > 0 && +c.dataset.zoom >= 1', TOP)
    assert state(b) == before, 'proposing changes nothing'
    seed = b.js('return document.querySelector(arguments[0] + \' input[data-param="seed"]\').value', TOP)
    b.click_on(button(b, 'another'))
    b.wait_for('const k = document.querySelector(arguments[0]); return !!k && !k.hidden && !k.disabled', button(b, 'keep'), timeout=30)
    assert b.js('return document.querySelector(arguments[0] + \' input[data-param="seed"]\').value', TOP) != seed
    b.click_on(TOP + ' .pf-flip [data-value="without"]')
    shot(b, artifacts, 'dialog', TOP)
    assert state(b) == before

    # 5. Keep: one undo step; the proposal continues the stripes; the hand-drawn pixels stay empty.
    b.click_on(button(b, 'keep'))
    b.wait_for('!document.querySelector("#dialog-root > *")', message='the dialog closing')
    got = editor(b, 'Array.from(e.doc.layers[0].cels[0].proposal.pixels)')
    drawn = editor(b, 'Array.from(e.doc.layers[0].cels[0].pixels)')
    for y in range(hy, hy + hh):
        for x in range(hx, hx + hw):
            assert got[y * W + x] == want[y], 'proposal at (%d, %d): %r, want the stripe %r' % (x, y, got[y * W + x], want[y])
            assert drawn[y * W + x] == 0, 'the hand-drawn pixel at (%d, %d) changed' % (x, y)
    assert got[0] == 0, 'nothing proposed outside the selection'
    assert editor(b, '[e.history.undoLabel, e.side, e.layer, !!e.selection?.mask]') == ['Propose fill', 'proposal', 0, True]
    assert 'Proposed 128 pixels' in status(b), status(b)
    assert b.js('return document.querySelector(\'.tl-pcell[data-l="0"][data-f="0"]\').classList.contains("has")')
    shot(b, artifacts, 'kept')
    b.key('Control+z')
    b.frames(2)
    assert state(b) == before, 'one undo takes it all back'

    # 6. Cancel after a proposal, and Esc while the engine runs: the document stays as it was.
    open_dialog_from_layer_menu(b, 0)
    propose(b)
    b.click_on(button(b, ''))
    b.wait_for('!document.querySelector("#dialog-root > *")', message='Cancel closing the dialog')
    assert state(b) == before
    open_dialog_from_layer_menu(b, 0)
    b.click_on(button(b, 'propose'))
    b.key('Escape')
    b.wait_for('!document.querySelector("#dialog-root > *")', message='Esc closing the dialog')
    b.frames(4)
    assert state(b) == before

    # 7. A hidden proposal, with everything on the layer selected: "only where empty" proposes
    # nothing over the stripes, and Keep shows the proposal again (in the same undo step).
    b.js('return window.eval(arguments[0])', 'import("./js/ui/timeline-actions.js").then((A) => { A.addProposalLayer(0); A.setProposalProp(0, "visible", false); })')
    b.wait_for('return window.__editor.doc.layers[0].proposal?.visible === false')
    b.key('Control+a')
    hidden = state(b)
    open_dialog_from_layer_menu(b, 0)
    summary = b.js('return document.querySelector(arguments[0] + " .pf-summary").textContent', TOP)
    assert summary.startswith('128 pixels') and '384 hand-drawn pixels of the selection left as they are' in summary, summary
    propose(b)
    b.click_on(button(b, 'keep'))
    b.wait_for('!document.querySelector("#dialog-root > *")')
    assert editor(b, '[e.doc.layers[0].proposal.visible, e.history.undoLabel]') == [True, 'Propose fill']
    assert 'was hidden and is shown now' in status(b), status(b)
    b.key('Control+z')
    b.frames(2)
    assert state(b) == hidden

    # 8. The dialog is generic: with a second engine there is a picker, its own params and, for
    # an engine that takes text, a prompt field. Esc while that engine works cancels it.
    b.js('return window.eval(arguments[0])', SLOW_ENGINE)
    b.wait_for('return window.__slow === "registered"')
    open_dialog_from_layer_menu(b, 0)
    assert b.js('return !!document.querySelector(arguments[0] + " .pf-engine")', TOP)
    assert b.js('return document.querySelector(arguments[0] + " .pf-prompt").closest(".fld").hidden', TOP), 'no prompt for the patch engine'
    b.js('const s = document.querySelector(arguments[0] + " .pf-engine"); s.value = "slow"; s.dispatchEvent(new Event("change"));', TOP)
    assert not b.js('return document.querySelector(arguments[0] + " .pf-prompt").closest(".fld").hidden', TOP)
    assert b.js('return [...document.querySelectorAll(arguments[0] + " .pf-params [data-param]")].map((i) => i.dataset.param)', TOP) == ['level']
    b.click_on(TOP + ' .pf-prompt')
    b.type_text('stars')
    b.click_on(button(b, 'propose'))
    b.wait_for('return window.__slow === "running" && !document.querySelector(arguments[0] + " .pf-progress").hidden', TOP,
               message='the slow engine running, with a progress bar')
    assert b.js('return window.__slowRequest') == ['stars', 3]
    b.key('Escape')
    b.wait_for('!document.querySelector("#dialog-root > *")', message='Esc closing the dialog')
    b.wait_for('return window.__slow === "aborted"', message='the engine told to stop')
    assert state(b) == hidden
    no_errors(b)


# A main-thread engine that takes a prompt and works until it is cancelled.
SLOW_ENGINE = '''import("./js/propose/engine.js").then((m) => {
  m.unregisterEngine("slow");
  m.registerEngine({
    id: "slow", label: "Slow test engine", about: "Waits until it is cancelled.", usesPrompt: true, worker: false,
    params: [{ id: "level", label: "Level", type: "int", min: 1, max: 5, default: 3 }],
    async run(request, hooks) {
      window.__slow = "running";
      window.__slowRequest = [request.prompt, request.params.level];
      hooks.progress(0.3);
      while (!hooks.signal.aborted) await new Promise((r) => setTimeout(r, 20));
      window.__slow = "aborted";
      throw new DOMException("stopped", "AbortError");
    },
  });
  window.__slow = "registered";
})'''
