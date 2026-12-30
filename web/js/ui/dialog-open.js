// Open dialog: the project's sprites from /api/files grouped by folder, with a filter box,
// recent files and a preview of each (ui/file-list.js).
// Aseprite files and PNG images (placeholders, scans) open as a copy: saving writes a .tqsprite
// next to them. When that .tqsprite already exists the dialog offers to open it instead. Images
// get a group of their own at the end.

import { loadRecent, baseName } from '../docio.js';
import { openDialog, ask, formatTime } from './dialog-base.js';
import { openFile } from './file-flow.js';
import { openNewDialog } from './dialog-new.js';
import { fileFilter, fileRow, folderTag, folderTitle, groupByFolder, openPicked } from './file-list.js';
import { project } from '../project.js';
import { plural } from '../util.js';
import { h } from './dom.js';

export const IMAGES_GROUP = 'Images (opens as a new sprite)';

const KINDS = {
  aseprite: {
    what: 'Aseprite file',
    title: 'Opens as a copy; the .aseprite file is never changed',
    badge: (f) => (f.native ? `Aseprite · ${baseName(f.native)} exists` : 'Aseprite · opens as a copy'),
  },
  png: {
    what: 'image',
    title: 'Opens as a new sprite with its colors snapped to the palette; the .png file is never changed',
    badge: (f) => (f.native ? `Image · ${baseName(f.native)} exists` : 'Image · new sprite'),
  },
};

// The same in a project whose game reads strips (name@4.png).
const STRIP = {
  what: 'strip',
  title: 'Opens with its frames, and its glow as a layer; it is written again when the sprite is saved',
  badge: (f) => (f.native ? `Strip · ${baseName(f.native)} exists` : `Strip · ${plural(f.frames ?? 1, 'frame')}`),
};
const kindOf = (f) => (f.kind === 'png' && project.strips ? STRIP : KINDS[f.kind]);

// The Open dialog's groups [{title, files, images}]: sprites by folder, then all PNG images.
export function openGroups(files) {
  const groups = groupByFolder(files.filter((f) => f.kind !== 'png'))
    .map((g) => ({ title: folderTitle(g.folder), files: g.files, images: false }));
  const images = files.filter((f) => f.kind === 'png').sort((a, b) => a.path.localeCompare(b.path));
  if (images.length) groups.push({ title: project.strips ? 'Strips (the game’s pictures)' : IMAGES_GROUP, files: images, images: true });
  return groups;
}

// extra: shown under the name (the folder, in groups that mix folders).
function row(f, onPick, thumbs, extra = null) {
  const kind = kindOf(f);
  return fileRow(f, onPick, {
    thumb: thumbs.box(f, 'of-thumb', 64, 44, { describe: true }),
    extra,
    badge: kind?.badge(f),
    title: kind ? `${f.path}\n${kind.title}` : f.path,
  });
}

export function openOpenDialog(ed) {
  let ctrl = null;
  const { filter, list, thumbs, load } = fileFilter({
    none: 'No sprites in this project yet. Start with New sprite.',
    fill: (shown, files) => {
      if (!filter.value.trim()) {
        const byPath = new Map(files.map((f) => [f.path, f]));
        const recent = loadRecent().map((r) => [r, byPath.get(r.path)]).filter(([, f]) => f).slice(0, 5);
        if (recent.length) {
          list.append(h('div', { class: 'of-group caps' }, 'Recent'));
          for (const [r, f] of recent) {
            list.append(row(f, pick, thumbs, folderTag(f)));
            list.lastChild.title += `\nLast opened ${formatTime(r.time)}`;
          }
        }
      }
      for (const g of openGroups(shown)) {
        list.append(h('div', { class: `of-group caps${g.images ? ' images' : ''}` }, g.title));
        for (const f of g.files) list.append(row(f, pick, thumbs, g.images ? folderTag(f) : null));
      }
    },
  });

  const pick = async (f) => {
    let path = f.path;
    let picture = false; // a strip itself, whatever sprite was made from it
    if (f.kind !== 'tqsprite' && f.native) {
      const what = kindOf(f)?.what ?? 'file';
      const choice = await ask({
        title: 'Open the existing sprite?',
        message: h('span', {}, h('code', {}, f.native), ` was made from this ${what} earlier.`),
        detail: `Importing ${baseName(f.path)} again starts over from the ${what}; saving that would replace ${baseName(f.native)}.`,
        buttons: [
          { label: `Import ${baseName(f.path)} again`, value: 'import', left: true },
          { label: 'Cancel', value: null },
          { label: `Open ${baseName(f.native)}`, value: 'native', kind: 'primary', default: true },
        ],
        width: 500,
      });
      if (!choice) return;
      if (choice === 'native') path = f.native;
      else picture = true;
    }
    await openPicked(ctrl, list, path, async () => {
      if (await openFile(path, { picture })) ctrl.close(path);
    });
  };

  ctrl = openDialog({
    title: 'Open sprite',
    cls: 'dlg-open',
    width: 680,
    body: [
      h('div', { class: 'of-top' }, filter),
      list,
      h('p', { class: 'of-note muted' }, project.strips ? 'Strips and Aseprite files open as a new sprite: Save writes a .tqsprite next to them, with its layers. A strip is then written from it; an Aseprite file is never changed.' : 'Aseprite files and PNG images open as a copy: Save writes a .tqsprite next to them and never changes the original. Image colors are snapped to the palette.'),
    ],
    focus: filter,
    onClose: () => thumbs.close(),
    buttons: [
      { label: 'New sprite…', value: 'new', left: true, onClick: () => { setTimeout(() => openNewDialog(ed), 0); return true; } },
      { label: 'Cancel', value: null },
    ],
  });

  load(ctrl);
  return ctrl;
}
