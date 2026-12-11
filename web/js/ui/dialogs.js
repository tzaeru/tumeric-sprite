// Dialogs and the file flow: starts file-flow.js (save, open, recovery) and the image drop, and
// handles the File / Sprite / Help actions (nothing happens while another dialog is open):
// file.open, file.new, file.save-aseprite, file.export-settings (Game export…), file.export-now,
// file.import-image, sprite.canvas-size, help.shortcuts. file.save and file.save-as are file-flow.js's own.

import * as shortcuts from '../shortcuts.js';
import * as fileFlow from './file-flow.js';
import { openOpenDialog } from './dialog-open.js';
import { openNewDialog } from './dialog-new.js';
import { openCanvasDialog } from './dialog-canvas.js';
import { openExportDialog } from './dialog-export.js';
import { openAsepriteDialog } from './dialog-aseprite.js';
import { openShortcutsDialog } from './dialog-shortcuts.js';
import { openImportDialog, initDrop } from './dialog-import.js';
import { dialogOpen } from './dialog-base.js';

export function init(ed) {
  fileFlow.init(ed);
  initDrop(ed);
  const on = (id, fn) => shortcuts.handle(id, () => {
    if (!dialogOpen()) fn();
    return true;
  });
  on('file.open', () => openOpenDialog(ed));
  on('file.new', () => openNewDialog(ed));
  on('file.save-aseprite', () => openAsepriteDialog(ed));
  on('file.export-settings', () => openExportDialog(ed));
  on('file.export-now', () => { fileFlow.exportNow(); });
  on('file.import-image', () => openImportDialog(ed));
  on('sprite.canvas-size', () => openCanvasDialog(ed));
  on('help.shortcuts', () => openShortcutsDialog());
}
