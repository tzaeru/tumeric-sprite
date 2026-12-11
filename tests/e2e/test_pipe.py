"""The editor-to-Godot pipeline, driven with real pointer and key events: the save details show
scene problems first, group the old files of earlier exports (and delete the unused ones), and
offer Regenerate for a file edited in Godot; the Game export dialog sets which room layers are in
front of the characters, lists where Godot uses the sprite and adds the room to a room scene; the
room overlay draws a room scene's exits and a stand-in player between the layers; a color
variant made in its dialog shows on the canvas and Save writes its files.

    python3 tests/run_browser_tests.py --e2e -k pipe [--artifacts DIR]

Every scene file is written here, into the test's own fixture project: a base scene and rooms that
inherit it, named as the fixture's settings (fixtures.SETTINGS) name them. With --artifacts,
screenshots go to <artifacts>/pipe/.
"""
import os
import sys

E2E_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, E2E_DIR)
sys.path.insert(0, os.path.dirname(E2E_DIR))  # tests/, for fixtures
sys.path.insert(0, os.path.dirname(os.path.dirname(E2E_DIR)))  # the editor's folder, for spritelib
from fixtures import SETTINGS  # noqa: E402
from spritelib import gpl, png, tqsprite  # noqa: E402
from test_dialogs import TOP, click_button, editor, ready, wait_dialog, wait_no_dialog, wait_saved  # noqa: E402

# How the fixture project's rooms are made (its tumeric-sprite.json): the scene they inherit, and
# the nodes in it that the room's art goes around.
BASE = SETTINGS['rooms']['base_scene'][len('res://'):]
PLAYER, GUI = SETTINGS['rooms']['player_node'], SETTINGS['rooms']['before_node']
EXIT = SETTINGS['rooms']['overlay']['exit']['property']  # a node with this property is an exit
MOODS = SETTINGS['moods']['dir']
RED = (200, 40, 40, 255)
SKY = (120, 170, 230, 255)
GREEN = (40, 120, 40, 255)
TRUNK = (90, 60, 30, 255)
POP = '.status-pop'


def view_rgba(b, x, y):
    """[r, g, b, a] the view canvas shows at the centre of art pixel (x, y)."""
    return b.js('const v = window.__editor.view; const s = v.scale; '
                'const d = v.ctx.getImageData(Math.floor(v.ox + (arguments[0] + 0.5) * s), Math.floor(v.oy + (arguments[1] + 0.5) * s), 1, 1).data; '
                'return [d[0], d[1], d[2], d[3]]', x, y)


def shot(b, artifacts, name, selector=None):
    if artifacts:
        b.frames(2)
        b.screenshot(os.path.join(artifacts, 'pipe', name + '.png'), selector=selector)


def path(project, rel):
    return os.path.join(project, *rel.split('/'))


def write(project, rel, text):
    full = path(project, rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, 'w', encoding='utf-8') as f:
        f.write(text)


def read_bytes(project, rel):
    with open(path(project, rel), 'rb') as f:
        return f.read()


def read(project, rel):
    with open(path(project, rel), encoding='utf-8') as f:
        return f.read()


def rect(x, y, w, h, color):
    return tqsprite.Drawing(x, y, w, h, bytes(color) * (w * h))


def put(server, rel, sprite):
    status, body = server.request('PUT', '/api/sprite?path=' + rel, tqsprite.to_json(tqsprite.normalize(sprite)))
    assert status == 200 and not body['export']['error'], (status, body)
    return body


def pop_text(b):
    return b.js('const p = document.querySelector(arguments[0]); return p ? p.textContent : ""', POP)


def change(b, label, code):
    """Run code (with e = the editor, d = its doc) as one undoable change."""
    b.js('const e = window.__editor, d = e.doc; e.history.change(arguments[0], () => { %s });' % code, label)


def save(b):
    b.key('Escape')  # close a popover that may have focus
    b.key('Control+s')
    wait_saved(b)


def scene_with_keeper(tres):
    return ('[gd_scene format=3]\n\n[ext_resource type="SpriteFrames" path="%s" id="1_h"]\n\n'
            '[node name="Inn" type="Node2D"]\n\n[node name="Keeper" type="AnimatedSprite2D" parent="."]\n'
            'sprite_frames = ExtResource("1_h")\nanimation = &"idle"\nautoplay = "idle"\n' % tres)


def test_save_details_show_scene_problems_old_files_and_regenerate(browser, server, project, artifacts):
    b = browser
    hero = tqsprite.Sprite(8, 8, frames=[200, 200], layers=[
        tqsprite.Layer('Body', [0, 1], [rect(2, 1, 4, 7, RED), rect(2, 0, 4, 8, RED)])],
        tags=[tqsprite.Tag('idle', 0, 1)], export={'mode': 'sprite', 'name': 'hero', 'dir': 'sprites/export'})
    put(server, 'sprites/hero.tqsprite', hero)
    write(project, 'scenes/inn.tscn', scene_with_keeper('res://sprites/export/hero.tres'))
    ready(b, 'index.html?file=sprites/hero.tqsprite')

    # 1. The animation the inn's keeper plays is renamed: the details open by themselves with the
    # problem at the top.
    change(b, 'Rename animation', 'd.tags[0].name = "stand";')
    save(b)
    b.wait_for('return !!document.querySelector(arguments[0] + " .gr-problems")', POP, message='the problems box')
    text = pop_text(b)
    assert 'A Godot scene needs a fix' in text, text
    assert 'scenes/inn.tscn › Keeper plays the animation “idle”, which hero.tres no longer has (it has: stand)' in text, text
    assert b.js('const p = document.querySelector(arguments[0]); return p.firstElementChild.nextElementSibling'
                '.classList.contains("gr-problems")', POP), 'problems come right after the title'
    status = b.js('return document.querySelector(".save-status .ss-text").textContent')
    assert status == 'Saved · exported 2 files · 1 problem in Godot', status
    shot(b, artifacts, 'save-problems')

    # 2. The export is renamed: the old files are one collapsed group; the scene still uses them.
    change(b, 'Export settings', 'd.tags[0].name = "idle"; d.exportSettings = {...d.exportSettings, name: "hero2"};')
    save(b)
    b.wait_for('return !!document.querySelector(arguments[0] + " .gr-stale")', POP, message='the old files group')
    assert b.js('return document.querySelector(arguments[0] + " .gr-stale summary").textContent', POP) == \
        '2 old files from earlier exports'
    assert not b.js('return document.querySelector(arguments[0] + " .gr-stale").open', POP)
    status = b.js('return document.querySelector(".save-status .ss-text").textContent')
    assert status == 'Saved · exported 2 files · 1 problem in Godot · 2 old files', status
    assert 'no longer exported' not in pop_text(b) and 'was exported earlier' not in pop_text(b)
    assert 'uses hero.tres, which this sprite no longer exports' in pop_text(b), pop_text(b)
    b.click_on(POP + ' .gr-stale summary')
    b.click_on(POP + ' .gr-delete')
    b.wait_for('return /still used by/.test(document.querySelector(arguments[0] + " .gr-stale").textContent)', POP,
               message='who uses the old files')
    text = b.js('return document.querySelector(arguments[0] + " .gr-stale").textContent', POP)
    assert 'sprites/export/hero.tres — still used by scenes/inn.tscn' in text, text
    assert 'sprites/export/hero.png — still used by sprites/export/hero.tres' in text, text
    assert os.path.isfile(path(project, 'sprites/export/hero.tres'))
    shot(b, artifacts, 'save-stale-kept')

    # The scene is pointed at the new file in Godot; now nothing uses the old ones.
    write(project, 'scenes/inn.tscn', scene_with_keeper('res://sprites/export/hero2.tres'))
    b.click_on(POP + ' .gr-delete')
    b.wait_for('return /Deleted hero.png, hero.tres/.test(document.querySelector(arguments[0] + " .gr-stale").textContent)',
               POP, message='the old files deleted')
    assert not os.path.exists(path(project, 'sprites/export/hero.tres'))
    assert not os.path.exists(path(project, 'sprites/export/hero.png'))
    assert os.path.isfile(path(project, 'sprites/export/hero2.tres'))
    assert not b.js('return !!document.querySelector(arguments[0] + " .gr-delete")', POP)
    assert not b.js('return !!document.querySelector(arguments[0] + " .gr-problems")', POP), 'fixed by the deletion'
    status = b.js('return document.querySelector(".save-status .ss-text").textContent')
    assert status == 'Saved · exported 2 files', status
    shot(b, artifacts, 'save-stale-deleted')

    # 3. hero2.tres is edited in Godot: the next save leaves it (and its sheet) as it is and offers
    # Regenerate, which overwrites it with the same uid.
    tres = read(project, 'sprites/export/hero2.tres')
    write(project, 'sprites/export/hero2.tres', tres.replace('"speed": 5.0', '"speed": 7.0'))
    change(b, 'Frame duration', 'd.frames[1].duration = 300;')
    save(b)
    b.click_on('#topbar .save-status')
    b.wait_for('return !!document.querySelector(arguments[0] + " .gr-regen")', POP, message='Regenerate')
    text = pop_text(b)
    assert 'hero2.tres was edited in Godot and was left as it is (so was hero2.png, to keep them matching).' in text, text
    status = b.js('return document.querySelector(".save-status .ss-text").textContent')
    assert status == 'Saved · exported 0 files · 1 kept (edited in Godot)', status
    shot(b, artifacts, 'save-edited')
    b.click_on(POP + ' .gr-regen[data-file="res://sprites/export/hero2.tres"]')
    b.wait_for('return /^Regenerated/.test(document.querySelector(arguments[0] + " .sp-title").textContent)', POP,
               message='the regenerated report')
    assert not b.js('return !!document.querySelector(arguments[0] + " .gr-edited")', POP)
    regenerated = read(project, 'sprites/export/hero2.tres')
    assert '"speed": 7.0' not in regenerated
    assert '"duration": 1.5' in regenerated, regenerated  # the new frame duration is in
    assert tqsprite.load(path(project, 'sprites/hero.tqsprite')).frames == [200, 300]
    status = b.js('return document.querySelector(".save-status .ss-text").textContent')
    assert status == 'Exported 2 files', status
    assert b.errors() == [], b.errors()


def room_sprite():
    return tqsprite.Sprite(48, 27, frames=[100], layers=[
        tqsprite.Layer('Sky', [0], [rect(0, 0, 48, 27, SKY)]),
        tqsprite.Layer('Hills', [0], [rect(0, 18, 48, 9, GREEN)]),
        tqsprite.Layer('Trunk', [0], [rect(30, 5, 4, 22, TRUNK)])],
        export={'mode': 'layers', 'name': 'glade', 'dir': 'sprites/export', 'scene': True})


# The scene the fixture project's rooms inherit, as Godot writes one: the player, then the GUI.
BASE_SCENE = '''[gd_scene format=3 uid="uid://fixturebase1"]

[node name="Root" type="Node2D" unique_id=1391488503]

[node name="%s" type="CharacterBody2D" parent="." unique_id=1725944142]
position = Vector2(17, 234)

[node name="%s" type="Control" parent="." unique_id=1137309439]
''' % (PLAYER, GUI)

# A room with no art of this editor yet: its own scenery first, and an exit after the inherited nodes.
WOODS = 'scenes/woods.tscn'
WOODS_SCENE = '''[gd_scene format=3 uid="uid://fixturewoods1"]

[ext_resource type="PackedScene" uid="uid://fixturebase1" path="res://%s" id="1_base"]

[sub_resource type="RectangleShape2D" id="RectangleShape2D_yard"]
size = Vector2(40, 270)

[node name="Root" unique_id=1391488503 instance=ExtResource("1_base")]

[node name="Environment" type="StaticBody2D" parent="." index="0" unique_id=1131856763]

[node name="Exit to Yard" type="Area2D" parent="." index="3" unique_id=1340167027]
%s = "res://scenes/yard.tscn"

[node name="CollisionShape2D" type="CollisionShape2D" parent="Exit to Yard" index="0" unique_id=1355216004]
position = Vector2(20, 124)
shape = SubResource("RectangleShape2D_yard")
''' % (BASE, EXIT)


def test_game_export_dialog_front_layers_usage_and_add_to_room(browser, server, project, artifacts):
    b = browser
    write(project, BASE, BASE_SCENE)
    write(project, WOODS, WOODS_SCENE)
    woods_before = read(project, WOODS)
    put(server, 'sprites/glade.tqsprite', room_sprite())
    ready(b, 'index.html?file=sprites/glade.tqsprite')

    button = '#topbar [data-action="file.export-settings"]'
    assert b.js('return document.querySelector(arguments[0]).textContent', button) == 'Game export…'
    assert b.js('return document.querySelector(arguments[0]).title', button).startswith(
        'Where Save writes the game files, and how to use them in Godot')
    b.click_on(button)
    wait_dialog(b, 'Game export')
    b.wait_for('return /Not used in any scene yet/.test(document.querySelector(arguments[0] + " .ex-usage").textContent)',
               TOP, message='the usage list')
    hint = b.js('return document.querySelector(arguments[0] + " .ex-hint").textContent', TOP)
    assert 'as the first child of the room scene (it draws behind the player)' in hint, hint
    assert 'Move the player node' not in hint
    assert 'One frame: you can also use the .png directly with a Sprite2D.' in hint, hint

    # Front layers: one checkbox per game layer, top first; ticking one adds glade-front.tscn.
    names = b.js('return [...document.querySelectorAll(arguments[0] + " .ex-front input")].map((i) => i.dataset.layer)', TOP)
    assert names == ['Trunk', 'Hills', 'Sky'], names
    b.click_on(TOP + ' .ex-front input[data-layer="Trunk"]')
    files = b.js('return document.querySelector(arguments[0] + " .ex-files").dataset.files', TOP).split('\n')
    assert files[-2:] == ['res://sprites/export/glade.tscn', 'res://sprites/export/glade-front.tscn'], files
    assert 'right after %s, before %s' % (PLAYER, GUI) in b.js(
        'return document.querySelector(arguments[0] + " .ex-hint").textContent', TOP)
    assert b.js('return document.querySelector(arguments[0] + " .ex-room-note").textContent', TOP) == 'Saves and exports first.'
    shot(b, artifacts, 'export-dialog')

    # Add to room scene: applies the settings, saves and exports, then asks which room.
    b.click_on(TOP + ' .ex-add-room')
    wait_dialog(b, 'Add to room scene', timeout=20)
    b.wait_for('return !!document.querySelector(arguments[0] + " .rm-row")', TOP, message='the room list')
    assert editor(b, '[e.doc.layers.map((l) => l.front), e.history.dirty]') == [[False, False, True], False]
    assert os.path.isfile(path(project, 'sprites/export/glade-front.tscn'))
    rooms = b.js('return [...document.querySelectorAll(arguments[0] + " .rm-row")].map((r) => r.dataset.path)', TOP)
    assert rooms == [WOODS], rooms
    assert 'Godot asks to reload it' in b.js('return document.querySelector(arguments[0]).textContent', TOP)
    what = b.js('return document.querySelector(arguments[0] + " .rm-what").textContent', TOP)
    assert what == ('Adds glade.tscn as the room’s first child, behind the player and everything else, and glade-front.tscn '
                    'right after the player (%s), so the player walks behind those layers. Nothing else in the '
                    'scene changes.' % PLAYER), what
    shot(b, artifacts, 'room-picker')
    b.click_on(TOP + ' .rm-row[data-path="%s"]' % WOODS)
    click_button(b, 'add')
    b.wait_for('return !document.querySelector(arguments[0] + " .rm-result").hidden', TOP, message='the result')
    result = b.js('return document.querySelector(arguments[0] + " .rm-result").textContent', TOP)
    assert 'Added to %s: glade (first child) and glade-front (after %s).' % (WOODS, PLAYER) in result, result
    assert 'glade → Environment → %s → glade-front → %s → Exit to Yard' % (PLAYER, GUI) in result, result
    shot(b, artifacts, 'room-added')
    after = read(project, WOODS)
    assert after.startswith(woods_before.split('\n[sub_resource')[0].rstrip('\n')), 'ext_resources come first, unchanged'
    assert '[node name="glade" parent="." index="0" unique_id=' in after
    assert '[node name="glade-front" parent="." index="3" unique_id=' in after
    assert all(line in after for line in woods_before.splitlines())
    b.key('Escape')
    b.wait_for('return document.querySelector(arguments[0] + " h2").textContent === "Game export"', TOP)

    # The dialog lists where Godot uses it now.
    b.wait_for('return /woods/.test(document.querySelector(arguments[0] + " .ex-usage").textContent)', TOP,
               message='the room in the usage list')
    rows = b.js('return [...document.querySelectorAll(arguments[0] + " .gr-usage li")].map((li) => li.textContent)', TOP)
    assert rows == [WOODS + ' › gladeinstance of glade.tscn', WOODS + ' › glade-frontinstance of glade-front.tscn'], rows
    shot(b, artifacts, 'export-dialog-used')
    b.key('Escape')
    wait_no_dialog(b)

    # Adding again: the room is marked as done and cannot be picked.
    b.click_on('#topbar .save-status')
    b.wait_for('return !!document.querySelector(".status-pop .sp-add-room")', message='Add to room scene in the details')
    b.click_on('.status-pop .sp-add-room')
    wait_dialog(b, 'Add to room scene', timeout=20)
    b.wait_for('return !!document.querySelector(arguments[0] + " .rm-row.done")', TOP, message='the room marked done')
    assert b.js('return document.querySelector(arguments[0] + " .rm-row input").disabled', TOP)
    assert b.js('return document.querySelector(arguments[0] + " button[data-value=add]").disabled', TOP)
    b.key('Escape')
    wait_no_dialog(b)
    assert read(project, WOODS) == after
    assert b.errors() == [], b.errors()


def test_room_overlay_shows_exits_and_a_stand_in_between_the_layers(browser, server, project, artifacts):
    """A synthetic base scene and room: the overlay labels the exit, draws the player's first frame at
    the room's spawn over the back layers and under the front one, and moving it is only view state."""
    b = browser
    put(server, 'sprites/player.tqsprite', tqsprite.Sprite(4, 8, frames=[100], layers=[
        tqsprite.Layer('Body', [0], [rect(0, 0, 4, 8, RED)])], export={'mode': 'sprite', 'name': 'player', 'dir': 'sprites/export'}))
    sprite = room_sprite()
    sprite.layers[2].front = True  # Trunk, at x 30..33
    put(server, 'sprites/glade.tqsprite', sprite)
    write(project, BASE, '\n'.join([
        '[gd_scene format=3]', '', '[ext_resource type="SpriteFrames" path="res://sprites/export/player.tres" id="1_p"]', '',
        '[node name="Base" type="Node2D"]', '', '[node name="%s" type="CharacterBody2D" parent="."]' % PLAYER,
        'position = Vector2(17, 234)', '', '[node name="AnimatedSprite2D" type="AnimatedSprite2D" parent="%s"]' % PLAYER,
        'sprite_frames = ExtResource("1_p")', '']))
    write(project, 'scenes/meadow.tscn', '\n'.join([
        '[gd_scene format=3]', '', '[ext_resource type="PackedScene" path="res://%s" id="1_b"]' % BASE,
        '[ext_resource type="PackedScene" path="res://sprites/export/glade.tscn" id="2_g"]',
        '[ext_resource type="PackedScene" path="res://sprites/export/glade-front.tscn" id="3_f"]', '',
        '[sub_resource type="RectangleShape2D" id="R"]', 'size = Vector2(6, 10)', '',
        '[node name="Meadow" instance=ExtResource("1_b")]', '', '[node name="glade" parent="." index="0" instance=ExtResource("2_g")]', '',
        '[node name="%s" parent="."]' % PLAYER, 'position = Vector2(20, 15)', '',
        '[node name="glade-front" parent="." instance=ExtResource("3_f")]', '',
        '[node name="Exit to Yard" type="Area2D" parent="."]', '%s = "res://scenes/yard.tscn"' % EXIT, '',
        '[node name="CollisionShape2D" type="CollisionShape2D" parent="Exit to Yard"]', 'position = Vector2(44, 20)',
        'shape = SubResource("R")', '']))
    before = read(project, 'scenes/meadow.tscn')
    ready(b, 'index.html?file=sprites/glade.tqsprite')

    b.key('r')
    b.wait_for('!!window.__editor.roomOverlay', message='the room overlay')
    b.frames(2)
    o = editor(b, '[e.roomOverlay.scene, e.roomOverlay.x, e.roomOverlay.y, e.roomOverlay.labels, e.view.standIn && '
                  '[e.view.standIn.x, e.view.standIn.y, e.view.standIn.w, e.view.standIn.h]]')
    assert o[:3] == ['scenes/meadow.tscn', 20, 15], o
    assert {'kind': 'exit', 'text': '→ yard'} in o[3], o[3]
    assert o[4] == [18, 11, 4, 8], 'the player frame, centred on the spawn'
    assert view_rgba(b, 19, 14)[:3] == list(RED[:3]), 'the stand-in over the sky'
    assert b.js('return document.querySelector(".room-name").textContent') == 'meadow'
    shot(b, artifacts, 'room-overlay')

    # Dragged behind the trunk (a front layer), it is covered; nothing is recorded or saved.
    grip = b.rect('.room-grip')
    gx, gy = int(grip['x'] + 10), int(grip['y'] + grip['height'] / 2)
    scale = editor(b, 'e.view.scale / e.view.dpr')
    b.drag([(gx, gy), (gx + round(6 * scale), gy), (gx + round(12 * scale), gy)])
    b.frames(2)
    assert editor(b, '[e.roomOverlay.x, e.history.canUndo, e.history.dirty]') == [32, False, False]
    assert view_rgba(b, 31, 14)[:3] == list(TRUNK[:3]), 'the front layer covers the stand-in'
    assert view_rgba(b, 34, 14)[:3] == list(SKY[:3])

    # It comes back with the file, where it was left; R turns it off. The scene is never written.
    b.reload()
    b.wait_for('window.__editor.roomOverlay?.x === 32', timeout=20, message='the overlay after a reload')
    b.key('r')
    b.wait_for('!window.__editor.roomOverlay && !window.__editor.view.standIn')
    assert read(project, 'scenes/meadow.tscn') == before
    assert b.errors() == [], b.errors()


def test_color_variant_previews_and_exports(browser, server, project, artifacts):
    """Sprite › Color variants…: a new variant, Scarlet's ramp swapped for Ocean Blue's with a click
    on each; Done shows it on the canvas (the drawing keeps its colors); Save writes door@blue.*."""
    b = browser
    colors = [tuple(c) + (255,) for c in gpl.load_gpl(path(project, 'tumeric-256.gpl')).colors]
    scarlet, light, ocean, ocean_light = colors[57], colors[56], colors[167], colors[166]
    put(server, 'sprites/door.tqsprite', tqsprite.Sprite(4, 6, frames=[100], layers=[tqsprite.Layer('Door', [0], [
        tqsprite.Drawing(0, 0, 4, 6, b''.join(bytes(light if x == 0 else scarlet) for _ in range(6) for x in range(4)))])],
        export={'mode': 'sprite', 'name': 'door', 'dir': 'sprites/export', 'scene': True, 'auto': True}))
    ready(b, 'index.html?file=sprites/door.tqsprite')

    b.click_on('#topbar .menu-btn[title^="Sprite"]')
    b.wait_for('!!document.querySelector("#popup-root .menu-item[data-action=\'sprite.variants\']")', message='the Sprite menu')
    b.click_on('#popup-root .menu-item[data-action="sprite.variants"]')
    wait_dialog(b, 'Color variants')
    b.click_on(TOP + ' .va-add')
    b.key('Control+a')
    b.type_text('blue')
    b.click_on(TOP + ' .va-row[data-i="57"]')  # Scarlet (the Whole ramp box is ticked)
    b.click_on(TOP + ' .va-grid .sw[data-i="167"]')  # Ocean Blue
    rows = b.js('return [...document.querySelectorAll(arguments[0] + " .va-row")].map((r) => [r.dataset.i, r.dataset.to])', TOP)
    assert rows == [['56', '166'], ['57', '167']], rows
    shot(b, artifacts, 'variants-dialog')
    click_button(b, 'done')
    wait_no_dialog(b)

    assert editor(b, '[e.variant?.name, e.doc.variants.length, e.history.dirty]') == ['blue', 1, True]
    b.frames(2)
    assert view_rgba(b, 1, 1) == list(ocean) and view_rgba(b, 0, 1) == list(ocean_light), 'the canvas shows the variant'
    assert editor(b, 'e.doc.layers[0].cels[0].pixels[6] === e.palette.colors[57]'), 'the drawing keeps its colors'
    assert b.js('return document.querySelector(".va-chip .va-pick").selectedOptions[0].textContent') == 'blue'
    shot(b, artifacts, 'variant-shown')

    save(b)
    sheet = png.decode(read_bytes(project, 'sprites/export/door@blue.png'))[2]
    assert sheet[4:8] == bytes(ocean) and sheet[:4] == bytes(ocean_light), sheet[:8]
    assert png.decode(read_bytes(project, 'sprites/export/door.png'))[2][4:8] == bytes(scarlet)
    assert 'res://sprites/export/door@blue.tres' in read(project, 'sprites/export/door@blue.tscn')
    assert tqsprite.load(path(project, 'sprites/door.tqsprite')).variants == [
        {'name': 'blue', 'map': {55: 165, 56: 166, 57: 167, 58: 168, 59: 169}}]

    # K steps back to the drawing's own colors.
    b.key('k')
    b.wait_for('window.__editor.variant === null && document.querySelector(".va-chip").hidden')
    b.frames(2)
    assert view_rgba(b, 1, 1) == list(scarlet)
    assert b.errors() == [], b.errors()


def test_mood_previews_with_its_light_and_saves_the_game_file(browser, server, project, artifacts):
    """Moods… (Shift+M) on a fixture project: a new mood, "night", Scarlet's ramp to Ocean Blue's; Done
    writes night.json into its moods folder and shows it on the canvas, lit where the hidden Light layer (made
    one from a guide's menu) is drawn; Save writes the room's light.png."""
    from test_timeline import click_menu, right_click
    b = browser
    colors = [tuple(c) + (255,) for c in gpl.load_gpl(path(project, 'tumeric-256.gpl')).colors]
    scarlet, ocean = colors[57], colors[167]
    put(server, 'sprites/den.tqsprite', tqsprite.Sprite(8, 4, frames=[100], layers=[
        tqsprite.Layer('Wall', [0], [rect(0, 0, 8, 4, scarlet)]),
        tqsprite.Layer('Glow', [0], [rect(0, 0, 2, 4, (255, 255, 255, 255))], reference=True, visible=False)],
        export={'mode': 'layers', 'name': 'den', 'dir': 'sprites/export', 'scene': False, 'auto': True}))
    assert not os.path.exists(path(project, MOODS))
    ready(b, 'index.html?file=sprites/den.tqsprite')
    right_click(b, '.tl-lhead[data-l="1"] .tl-lname')
    click_menu(b, 'Light layer (lit in a mood)')
    assert editor(b, '[e.doc.layers[1].light, e.doc.layers[1].visible]') == [True, False]

    b.key('Shift+M')
    wait_dialog(b, 'Moods')
    b.wait_for('!document.querySelector(arguments[0] + " .va-list").textContent.includes("Reading")', TOP)
    b.click_on(TOP + ' .va-add')  # "night", the first free name
    b.click_on(TOP + ' .va-row[data-i="57"]')  # Scarlet (the Whole ramp box is ticked)
    b.click_on(TOP + ' .va-grid .sw[data-i="167"]')  # Ocean Blue
    shot(b, artifacts, 'moods-dialog')
    click_button(b, 'done')
    wait_no_dialog(b)

    hexes = ['#%02x%02x%02x' % c[:3] for c in colors]
    assert read(project, MOODS + '/night.json') == '{\n "map": {\n%s\n }\n}\n' % ',\n'.join(
        '  "%s": "%s"' % (hexes[i], hexes[i + 110]) for i in range(55, 60))
    assert editor(b, 'e.mood?.name') == 'night'
    b.frames(2)
    assert view_rgba(b, 4, 1) == list(ocean), 'the canvas shows the mood'
    assert view_rgba(b, 1, 1) == list(scarlet), 'lit where the Light layer is drawn, though it is hidden'
    assert b.js('return document.querySelector(".mo-chip .va-pick").value') == 'night'
    shot(b, artifacts, 'mood-shown')

    save(b)
    w, h, mask = png.decode(read_bytes(project, 'sprites/export/den/light.png'))
    assert (w, h, mask[3], mask[(1 * 8 + 4) * 4 + 3]) == (8, 4, 255, 0), 'lit at (0, 0), not at (4, 1)'
    assert not os.path.exists(path(project, 'sprites/export/den/den-glow.png'))
    b.click_on('.mo-chip .mo-close')
    b.wait_for('window.__editor.mood === null')
    b.frames(2)
    assert view_rgba(b, 4, 1) == list(scarlet)
    assert b.errors() == [], b.errors()
