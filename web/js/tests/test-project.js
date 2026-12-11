// Pure logic behind the project features: the project's settings (project.js) and what follows
// from them, groups and previews in the Open dialog and the "copy res:// path" buttons.
import { describe, it, assert } from './runner.js';
import { project, setProject } from '../project.js';
import { untitledDoc, exportPlan } from '../docio.js';
import { openGroups, IMAGES_GROUP } from '../ui/dialog-open.js';
import { presetInfo } from '../ui/dialog-new.js';
import { suggestAsepritePath } from '../ui/dialog-aseprite.js';
import { cheatSheet } from '../ui/dialog-shortcuts.js';
import { groupByFolder } from '../ui/file-list.js';
import { thumbFit } from '../util.js';
import { copyText } from '../ui/copy.js';

// Runs fn with the page's project settings swapped for the ones the server answers as json.
export function withProject(json, fn) {
  const before = project;
  setProject(json);
  try { return fn(); } finally { setProject(before); }
}

describe('project', () => {
  it('the project’s settings give the presets, the untitled size, the folders and the palette of new sprites', () => {
    withProject({
      palette: 'art/pal.gpl', sprites_dir: 'art', export_dir: 'art/out', untitled: { w: 48, h: 24 }, default_preset: 'tile',
      presets: [
        { id: 'tile', title: 'Tile', w: 16, h: 16, text: 'One tile.', export: { mode: 'sprite' }, hint: 'A map tile' },
        { id: 'scene', w: 320, h: 180, export: { mode: 'layers', scene: true }, layer: 'Sky' },
        { id: 'custom', title: 'Mine', w: 1, h: 1 }, { id: 'broken', w: 0, h: 16 }, 'junk',
      ],
    }, () => {
      assert.deepEqual(project.presets.map((p) => p.id), ['tile', 'scene'], 'whole presets only');
      assert.deepEqual([presetInfo('scene').title, presetInfo('scene').export.mode, presetInfo('scene').layer], ['scene', 'layers', 'Sky']);
      assert.equal(presetInfo('custom').title, 'Custom', 'Custom is the page’s own, after the project’s');
      assert.equal(presetInfo('room'), null);
      const doc = untitledDoc();
      assert.deepEqual([doc.width, doc.height, doc.palettePath, doc.exportSettings.dir], [48, 24, 'art/pal.gpl', 'art/out']);
      assert.equal(exportPlan(doc, 'art/hero.tqsprite').files[0], 'res://art/out/untitled.png');
      assert.equal(suggestAsepritePath(doc), 'art/untitled.aseprite');
      assert.deepEqual(groupByFolder([{ path: 'a/x.tqsprite' }, { path: 'art/y.tqsprite' }]).map((g) => g.folder), ['art', 'a']);
    });
    // An answer with parts missing keeps the page working: no rooms, no moods, no presets but Custom.
    withProject({ untitled: { w: 0 }, presets: 'none', rooms: 'yes' }, () => {
      assert.deepEqual([project.rooms, project.moods, project.ramps, project.presets, project.untitled], [null, null, null, [], { w: 32, h: 32 }]);
      assert.deepEqual(project.warnings, [], 'what the server ignored in the settings file: nothing said, nothing shown');
      assert.equal(untitledDoc().exportSettings.dir, 'sprites/export');
    });
  });
  it('shortcuts of a feature the project does not have are not listed', () => {
    const ids = (p) => cheatSheet('', p).flatMap((g) => g.items.map((i) => i.id));
    const without = ids({ rooms: null, moods: null, ramps: null });
    for (const id of ['view.room', 'view.moods', 'tool.shade']) assert.ok(!without.includes(id), id);
    assert.ok(without.includes('tool.pencil') && without.includes('view.grid'));
    const all = ids({ rooms: { base_scene: 'res://base.tscn' }, moods: { dir: 'moods' }, ramps: { size: 5, count: 50 } });
    assert.deepEqual(all.filter((id) => !without.includes(id)).sort(), ['tool.shade', 'view.moods', 'view.room']);
    assert.deepEqual(ids({ rooms: null, moods: { dir: 'moods' }, ramps: null }).filter((id) => !without.includes(id)), ['view.moods']);
  });
  it('the Open dialog lists sprites by folder, sprites/ first, then every PNG in one images group', () => {
    const files = [
      { path: 'sprites/placeholders/placeholder-tree.png', kind: 'png' },
      { path: 'rooms/x.aseprite', kind: 'aseprite' },
      { path: 'sprites/hero.tqsprite', kind: 'tqsprite' },
      { path: 'scans/a.png', kind: 'png' },
      { path: 'top.tqsprite', kind: 'tqsprite' },
    ];
    const g = openGroups(files);
    assert.deepEqual(g.map((x) => x.title), ['sprites/', 'rooms/', 'Project root', IMAGES_GROUP]);
    assert.deepEqual(g.at(-1).files.map((f) => f.path), ['scans/a.png', 'sprites/placeholders/placeholder-tree.png']);
    assert.deepEqual(openGroups(files.filter((f) => f.kind !== 'png')).map((x) => x.images), [false, false, false]);
  });
  it('previews fit at whole zooms, or scale big ones down', () => {
    assert.deepEqual(thumbFit(16, 16, 64, 44), { width: 32, height: 32 });
    assert.deepEqual(thumbFit(21, 10, 64, 44), { width: 63, height: 30 });
    assert.deepEqual(thumbFit(64, 44, 64, 44), { width: 64, height: 44 });
    assert.deepEqual(thumbFit(96, 54, 64, 44), { width: 64, height: 36 });
    assert.deepEqual(thumbFit(70, 70, 64, 44), { width: 44, height: 44 });
    assert.deepEqual(thumbFit(96, 1, 64, 44), { width: 64, height: 1 });
    assert.deepEqual(thumbFit(0, 0, 64, 44), { width: 64, height: 44 });
  });
  it('copyText writes to the clipboard, else selects the path for Ctrl+C, else fails', async () => {
    const withClipboard = async (clipboard, fn) => {
      const own = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
      try { return await fn(); } finally {
        if (own) Object.defineProperty(navigator, 'clipboard', own);
        else delete navigator.clipboard;
      }
    };
    const written = [];
    const said = [];
    const result = await withClipboard({ writeText: async (t) => { written.push(t); } },
      () => copyText('res://sprites/export/hero.tres', { status: (t) => said.push(t) }));
    assert.equal(result, 'copied');
    assert.deepEqual(written, ['res://sprites/export/hero.tres']);
    assert.deepEqual(said, ['Copied res://sprites/export/hero.tres']);

    const el = document.createElement('span');
    el.textContent = 'res://a.tres';
    document.body.append(el);
    const exec = document.execCommand;
    document.execCommand = () => false;
    const kinds = [];
    try {
      const refuse = { writeText: async () => { throw new Error('denied'); } };
      assert.equal(await withClipboard(refuse, () => copyText('res://a.tres', { fallback: el, status: (t, k) => kinds.push(k) })), 'selected');
      assert.equal(String(window.getSelection()), 'res://a.tres');
      assert.equal(await withClipboard(refuse, () => copyText('res://a.tres')), 'failed');
      assert.deepEqual(kinds, ['warn']);
    } finally {
      document.execCommand = exec;
      window.getSelection().removeAllRanges();
      el.remove();
    }
  });
});
